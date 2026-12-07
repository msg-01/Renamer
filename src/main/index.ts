import { app, BrowserWindow, dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron';
import { promises as fs } from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
} from 'node:path';
import { fileURLToPath } from 'node:url';
import { Renamer, ScanCancelledError, resolveRenamedPath } from './renamer';
import { sanitizeRunRecipe } from './recipe';
import { createSettingsStore, type SettingsStore } from './settingsStore';
import { checkBatch } from '../shared/names';
import { isInsidePath } from '../shared/paths.ts';
import { Verifier, type ItemSnapshot } from './verifier';
import type {
  ApplyRequest,
  InferPreviewRequest,
  InferRequest,
  ItemScope,
  RenameItem,
  RenameResult,
  RevertRequest,
  RunInfo,
  RunRecipe,
  RunRecipeInput,
  ScanRequest,
  ScanResult,
  TargetCheckRequest,
  VerificationReport,
} from '../shared/types';

const isDev = !app.isPackaged;
const currentDir = fileURLToPath(new URL('.', import.meta.url));

/**
 * Folders the user has explicitly scanned this session.
 *
 * The renderer is treated as untrusted: it may only rename paths that live
 * inside a folder main has already inspected. Without this, an XSS in the UI
 * could ask main to rename anything the user can reach.
 */
const approvedRoots = new Set<string>();

/**
 * Cancel flags for in-flight scans, keyed by sender and the renderer's scan
 * id. Scoping by sender keeps one window's ids from colliding with another's
 * (or with a reloaded renderer that restarted its counter at zero).
 */
const activeScans = new Map<string, () => void>();

/**
 * The last FULLY completed scans per renderer window, for the inference
 * preview. Written only after traversal AND target checks both finish
 * uncancelled, and dropped after any apply/revert that could move the names.
 * Keyed by sender so one window can never preview another window's names;
 * per-root inside, so the multi-root queue previews over every root it
 * actually scanned — never a folder this window never opened.
 */
const scanSnapshots = new Map<number, Map<string, RenameItem[]>>();
const scanKey = (senderId: number, scanId: number) => `${senderId}:${scanId}`;

const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);



/** Absolute, no trailing separator (except a bare drive root like `C:\`). */
function normalizeDir(input: string): string {
  const abs = resolve(input);
  return abs === parse(abs).root ? abs : abs.replace(/[\\/]+$/, '');
}

function isInside(root: string, candidate: string): boolean {
  // The shared helper is the single containment rule; main and the renderer
  // batch selection with the same one so they cannot drift.
  return isInsidePath(root, candidate);
}

function isDriveRoot(target: string): boolean {
  return parse(target).root === target;
}

async function exists(target: string): Promise<boolean> {
  return fs.lstat(target).then(() => true).catch(() => false);
}

/** Every `_rename_logs` folder at or below root, without following junctions. */
async function findLogDirs(root: string): Promise<string[]> {
  const found: string[] = [];
  const stack = [root];

  while (stack.length > 0) {
    const dir = stack.pop()!;

    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === 'node_modules' || entry.name === '.git') continue;

      const fullPath = join(dir, entry.name);
      if (entry.name === '_rename_logs') {
        found.push(fullPath);
        continue;
      }
      stack.push(fullPath);
    }
  }

  return found;
}

async function listRuns(rootPath: string): Promise<RunInfo[]> {
  const logDirs = await findLogDirs(rootPath);
  const runs: RunInfo[] = [];

  for (const logDir of logDirs) {
    let files: string[];
    try {
      files = await fs.readdir(logDir);
    } catch {
      continue;
    }

    for (const file of files) {
      if (!/^renames-.*\.csv$/i.test(file)) continue;

      const logPath = join(logDir, file);
      const text = await fs.readFile(logPath, 'utf8').catch(() => '');

      const rows = text
        .split(/\r?\n/)
        .slice(1)
        .filter((line) => line.trim().length > 0);

      let renamedCount = 0;
      let failedCount = 0;
      let pendingCount = 0;
      let timestamp = '';

      for (const row of rows) {
        // Row shape: "Timestamp","Status","Type",...
        const match = /^"([^"]*)","([^"]*)"/.exec(row);
        if (!match) continue;
        if (!timestamp) timestamp = match[1];
        if (match[2] === 'OK') renamedCount++;
        if (match[2] === 'FAILED') failedCount++;
        if (match[2] === 'PENDING') pendingCount++;
      }

      const undoFile = file.replace(/^renames-/, 'undo-').replace(/\.csv$/i, '.ps1');
      const undoPath = join(logDir, undoFile);

      // Feature 62: the recipe sidecar records what the run was made under.
      // Older journals have none and simply cannot be re-applied.
      const recipeFile = file.replace(/^renames-/, 'recipe-').replace(/\.csv$/i, '.json');
      const recipePath = join(logDir, recipeFile);
      let recipe: RunRecipe | undefined;
      const recipeText = await fs.readFile(recipePath, 'utf8').catch(() => '');
      if (recipeText) {
        try {
          const parsed = sanitizeRunRecipe(JSON.parse(recipeText));
          if (parsed) recipe = parsed;
        } catch {
          // A corrupt sidecar is not a reason to hide the run.
        }
      }

      runs.push({
        logPath,
        undoPath: (await exists(undoPath)) ? undoPath : undefined,
        timestamp: timestamp || file.replace(/^renames-/, '').replace(/\.csv$/i, ''),
        renamedCount,
        failedCount,
        pendingCount,
        itemCount: rows.length,
        // The journal always lives in <root>\_rename_logs, so the run's own
        // scan root is the log folder's parent.
        rootPath: dirname(logDir),
        recipe,
      });
    }
  }

  return runs.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

/**
 * Streams rename progress to the invoking window, throttled so a 78k-item run
 * cannot flood IPC. The final event is always sent.
 */
function onApplyProgress(event: IpcMainInvokeEvent) {
  const target = event.sender;
  let last = 0;

  return (done: number, total: number, item: RenameItem) => {
    const now = Date.now();
    if (done !== total && now - last < 60) return;
    last = now;

    if (target.isDestroyed()) return;
    target.send('fs:applyProgress', { done, total, current: item.newName });
  };
}

/** A journal must live in a `_rename_logs` folder inside a scanned root. */
function journalProblem(logPath: string): string | null {
  const logDir = dirname(logPath);
  if (basename(logDir).toLowerCase() !== '_rename_logs') {
    return 'That file is not a Renamer journal.';
  }
  if (![...approvedRoots].some((root) => isInside(root, logDir))) {
    return 'That journal is outside the folders you have opened this session.';
  }
  return null;
}

async function runVerification(
  pending: RenameItem[],
  snapshots: Map<string, ItemSnapshot>,
  level: 'verification' | 'deep',
): Promise<VerificationReport> {
  const problems: string[] = [];
  let checked = 0;

  // Where every planned item should be now, accounting for renamed ancestors.
  const renamed = new Map<string, string>();
  for (const item of pending) {
    renamed.set(item.oldPath.toLowerCase(), item.newName);
  }

  for (const item of pending) {
    const snapshot = snapshots.get(item.oldPath);
    if (!snapshot) continue;

    const target = resolveRenamedPath(item.oldPath, renamed);

    // A skipped item is still sitting at its old path: nothing to verify, and
    // its planned target may be somebody else's file.
    if (
      item.oldPath.toLowerCase() !== target.toLowerCase() &&
      (await exists(item.oldPath))
    ) {
      continue;
    }

    if (!(await exists(target))) {
      problems.push(`missing after rename: ${item.newName}`);
      continue;
    }

    // Descendants that were renamed change their relative keys. They are
    // verified as their own items, so skip their subtrees here.
    const movedChildren = pending
      .filter((other) =>
        other.oldPath.toLowerCase().startsWith(`${item.oldPath.toLowerCase()}\\`),
      )
      .map((other) => relative(item.oldPath, other.oldPath).split('\\').join('/'));

    const itemProblems = await Verifier.verify(
      target,
      item.type,
      snapshot,
      level,
      movedChildren,
    );

    problems.push(...itemProblems.map((problem) => `${item.newName}: ${problem}`));
    checked++;
  }

  return Verifier.report(level, checked, problems);
}

function createWindow(): void {
  const mainWindow = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 860,
    minHeight: 600,
    show: false,
    autoHideMenuBar: true,
    title: 'Renamer',
    backgroundColor: '#020617',
    webPreferences: {
      preload: join(currentDir, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.on('ready-to-show', () => {
    mainWindow.show();
  });

  // Keep external links out of the app; hand them to the OS browser.
  mainWindow.webContents.setWindowOpenHandler((details) => {
    void shell.openExternal(details.url);
    return { action: 'deny' };
  });

  if (isDev && process.env['ELECTRON_RENDERER_URL']) {
    void mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL']);
  } else {
    void mainWindow.loadFile(join(currentDir, '../renderer/index.html'));
  }
}

function registerIpc(settingsStore: SettingsStore): void {
  ipcMain.handle('app:getVersion', () => app.getVersion());

  ipcMain.handle('settings:load', () => settingsStore.load());

  // The renderer is untrusted: save() sanitizes whatever it receives, so a
  // malformed payload can at worst reset a field, never corrupt the file.
  ipcMain.handle('settings:save', (_event, settings: unknown) =>
    settingsStore.save(settings),
  );

  ipcMain.handle('dialog:pickFolder', async (): Promise<string | null> => {
    const result = await dialog.showOpenDialog({
      title: 'Choose a folder to rename inside',
      properties: ['openDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  ipcMain.handle('fs:scan', async (event, request: ScanRequest): Promise<ScanResult> => {
    const empty = (error: string): ScanResult => ({
      rootPath: request?.rootPath ?? '',
      items: [],
      collisions: [],
      existing: [],
      error,
    });

    // The renderer cancels a scan by id: a newer scan stops the older one, and
    // the Stop button stops the current one. The flag is a plain closure over
    // a boolean; the traversal polls it between entries. The entry is scoped
    // to this sender and removed only if it is still ours - a finishing old
    // scan must not delete a newer scan's flag.
    const scanId = request?.scanId;
    const key =
      typeof scanId === 'number' && Number.isFinite(scanId)
        ? scanKey(event.sender.id, scanId)
        : null;
    let stopped = false;
    let cancel: (() => void) | null = null;
    if (key) {
      cancel = () => {
        stopped = true;
      };
      activeScans.set(key, cancel);
    }

    try {
      if (!request?.rootPath) return empty('No folder selected.');
      if (!isAbsolute(request.rootPath)) return empty('Folder path must be absolute.');

      const rootPath = normalizeDir(request.rootPath);
      if (isDriveRoot(rootPath)) {
        return empty(
          'Renamer will not scan an entire drive. Choose a folder inside it instead.',
        );
      }

      const stat = await fs.stat(rootPath).catch(() => null);
      if (!stat?.isDirectory()) return empty(`Not a folder: ${rootPath}`);

      const scope: ItemScope = request.scope ?? 'folders';
      // The user's protected list lives in settings; reading it here keeps a
      // single source and means the renderer cannot silently unprotect names.
      const settings = await settingsStore.load();
      const items = await Renamer.scan(rootPath, {
        pattern: request.pattern,
        rules: request.rules,
        scope,
        depthLevel: request.depthLevel,
        depthMode: request.depthMode,
        shouldStop: () => stopped,
        skipNames: settings.protectedNames,
      });

      const { collisions } = Renamer.checkCollisions(items);
      const existing = await Renamer.findExistingTargets(items, () => stopped);
      const ruleGaps = Renamer.missingRules(scope, request.rules);
      // Feature 17: presets are judged against the names this scan produced,
      // with the same engine, so a suggestion is evidence, not a guess.
      const presetSuggestions = Renamer.suggestPresets(settings.presets, items);

      approvedRoots.add(rootPath.toLowerCase());

      // Commit the preview snapshot only now: a response marked cancelled or
      // error must never replace the previous completed scan. Roots
      // accumulate so a queued scan previews over the whole queue.
      const snapshot = scanSnapshots.get(event.sender.id) ?? new Map<string, RenameItem[]>();
      snapshot.set(rootPath.toLowerCase(), items);
      scanSnapshots.set(event.sender.id, snapshot);
      event.sender.once('destroyed', () => scanSnapshots.delete(event.sender.id));

      return { rootPath, items, collisions, existing, ruleGaps, presetSuggestions };
    } catch (cause) {
      if (cause instanceof ScanCancelledError) {
        return { rootPath: request?.rootPath ?? '', items: [], collisions: [], existing: [], cancelled: true };
      }
      return empty(errorMessage(cause));
    } finally {
      if (key && activeScans.get(key) === cancel) activeScans.delete(key);
    }
  });

  // Fire-and-forget: the renderer never waits for the cancellation itself,
  // only for the cancelled scan's own response. A sender can only cancel its
  // own scans.
  ipcMain.on('scan:cancel', (event, scanId: number) => {
    if (typeof scanId !== 'number' || !Number.isFinite(scanId)) return;
    activeScans.get(scanKey(event.sender.id, scanId))?.();
  });

  /**
   * A name edited in the preview needs a fresh disk answer: the scan's
   * `existing` list describes the names it saw, not the one just typed. This is
   * a read-only check, confined to a folder the user opened this session.
   */
  ipcMain.handle(
    'fs:checkTargets',
    async (_event, request: TargetCheckRequest): Promise<string[]> => {
      const raw = request?.rootPath ?? '';
      if (!raw || !isAbsolute(raw)) return [];

      const rootPath = normalizeDir(raw);
      if (!approvedRoots.has(rootPath.toLowerCase())) return [];

      const hits: string[] = [];
      for (const item of request.items ?? []) {
        if (!item?.oldPath || !item.newName || !isAbsolute(item.oldPath)) continue;

        const sourcePath = normalizeDir(item.oldPath);
        if (!isInside(rootPath, sourcePath)) continue;
        if (basename(item.newName) !== item.newName || /[\\/]/.test(item.newName)) continue;

        const targetPath = join(dirname(sourcePath), item.newName);
        // The executor treats a case-only rename as legal and two-step.
        if (targetPath.toLowerCase() === sourcePath.toLowerCase()) continue;

        if (await exists(targetPath)) hits.push(item.oldPath);
      }
      return hits;
    },
  );

  ipcMain.handle('rule:generate', (_event, request: { current: string; desired: string }) =>
    Renamer.generateSmartRule(request),
  );

  ipcMain.handle('rule:generateFromExamples', (_event, examples: Array<{ current: string; desired: string }>) =>
    Renamer.generateSmartRuleFromExamples(examples ?? []),
  );

  ipcMain.handle('rule:infer', (_event, request: InferRequest) =>
    Renamer.inferRule(
      request?.examples ?? [],
      request?.mode === 'replace' ? 'replace' : 'pattern',
      request?.relaxed === true,
    ),
  );

  ipcMain.handle('rule:previewInference', (event, request: InferPreviewRequest) => {
    const empty = { total: 0, matched: 0, unchanged: 0, samples: [] };
    const snapshot = scanSnapshots.get(event.sender.id);
    const root = typeof request?.rootPath === 'string' ? normalizeDir(request.rootPath) : '';

    // The preview is only ever about THIS window's completed scans. The root
    // must be one this window actually scanned; the counts then describe the
    // whole queue the window is looking at, in scan order.
    if (!snapshot || !root || !snapshot.has(root.toLowerCase())) {
      return { ...empty, error: 'Scan this folder first; the preview uses its names.' };
    }

    try {
      const itemType =
        request?.itemType === 'file' || request?.itemType === 'directory'
          ? request.itemType
          : undefined;
      const items = [...snapshot.values()].flat();
      return Renamer.previewInference(request?.rule, items, itemType);
    } catch (cause) {
      return { ...empty, error: errorMessage(cause) };
    }
  });

  ipcMain.handle('fs:apply', async (event, request: ApplyRequest): Promise<RenameResult> => {
    const failed = (error: string): RenameResult => ({
      success: false,
      renamedCount: 0,
      failedCount: 0,
      skippedCount: 0,
      error,
    });

    try {
      if (!request?.rootPath) return failed('No folder selected.');

      const rootPath = normalizeDir(request.rootPath);
      if (!approvedRoots.has(rootPath.toLowerCase())) {
        return failed('Scan this folder before applying changes.');
      }

      const items = request.items ?? [];

      for (const item of items) {
        if (!isAbsolute(item.oldPath)) return failed(`Not an absolute path: ${item.oldPath}`);
        // The renderer may only touch paths below the folder this request
        // declares, even if another folder was scanned earlier in the session.
        if (!isInside(rootPath, normalizeDir(item.oldPath))) {
          return failed(`Refusing to touch a path outside the scanned folder: ${item.oldPath}`);
        }
        if (basename(item.newName) !== item.newName || /[\\/]/.test(item.newName)) {
          return failed(`Invalid new name: ${item.newName}`);
        }
      }

      // The never-rename list is enforced here as well as at scan time: a
      // preview scanned before a name was protected must not be able to
      // rename it anyway. The check keys on basename(oldPath) — the disk
      // identity main resolved itself — not on the renderer-supplied
      // oldName, which an IPC caller could set to anything. Protected rows
      // are skipped, not failed, so the rest of the batch still runs.
      const settings = await settingsStore.load();
      const protectedSet = new Set(settings.protectedNames.map((n) => n.toLowerCase()));
      const guarded =
        protectedSet.size === 0
          ? items
          : items.map((item) =>
              protectedSet.has(basename(item.oldPath).toLowerCase())
                ? { ...item, status: 'SKIPPED' as const, error: 'Name is protected' }
                : item,
            );

      const level = request.verificationLevel ?? 'standard';
      const dryRun = request.dryRun === true;
      const pending = guarded.filter((i) => i.status === 'PENDING' && i.matched);

      // Re-check the batch with the same rule the preview uses. The scan-time
      // report can be stale once names are edited, and an edited row must not
      // be able to overwrite a real file or another row's current name.
      const problems = checkBatch(guarded);
      if (problems.length > 0) return failed(problems[0].detail);

      for (const item of pending) {
        const sourcePath = normalizeDir(item.oldPath);
        const targetPath = join(dirname(sourcePath), item.newName);
        // Case-only renames are handled with a temp name by the executor.
        const caseOnly = targetPath.toLowerCase() === sourcePath.toLowerCase();
        if (!caseOnly && (await exists(targetPath))) {
          return failed(`"${item.newName}" already exists. Rename or remove it first.`);
        }
      }

      // Snapshot before touching anything, so verification has something to
      // compare against. Deep hashes every file; verification only stats them.
      // A dry run changes nothing, so there is nothing to verify afterwards.
      const snapshots = new Map<string, ItemSnapshot>();
      if (!dryRun && level !== 'standard') {
        for (const item of pending) {
          snapshots.set(item.oldPath, await Verifier.snapshot(item.oldPath, item.type, level));
        }
      }

      const result: RenameResult = await Renamer.applyRenames(
        guarded,
        rootPath,
        level,
        onApplyProgress(event),
        dryRun,
      );

      if (!dryRun && level !== 'standard') {
        result.verification = await runVerification(pending, snapshots, level);
        if (!result.verification.ok) result.success = false;
      }

      // Feature 62: store the scan recipe beside the journal so History can
      // rebuild this exact request later. Only a run that actually wrote a
      // journal gets one; a dry run moves nothing and records nothing.
      if (!dryRun && result.logPath && request.recipe) {
        const sanitized = sanitizeRunRecipe({
          rootPath,
          scope: request.recipe.scope,
          depthLevel: request.recipe.depthLevel,
          depthMode: request.recipe.depthMode,
          rule: request.recipe.rule,
        });
        if (sanitized) {
          // Anchor to the FILENAME, not the whole path: an unanchored
          // replace would let a scanned folder named "renames-…" corrupt
          // the sidecar location. Mirrors listRuns' derivation.
          const recipePath = join(
            dirname(result.logPath),
            basename(result.logPath).replace(/^renames-/, 'recipe-').replace(/\.csv$/i, '.json'),
          );
          await fs
            .writeFile(recipePath, JSON.stringify(sanitized, null, 2), 'utf8')
            .catch(() => {
              // A missing sidecar costs the re-apply button, never the run.
            });
        }
      }

      // Names on disk may have moved: the preview snapshot is stale until
      // the next completed scan. A dry run moves nothing and keeps it.
      if (!dryRun) scanSnapshots.delete(event.sender.id);

      return result;
    } catch (cause) {
      return failed(errorMessage(cause));
    }
  });

  ipcMain.handle('fs:listRuns', async (_event, rootPath: string): Promise<RunInfo[]> => {
    if (!rootPath || !isAbsolute(rootPath)) return [];
    // Deliberately does NOT grant apply rights: reading history is not a scan.
    return listRuns(normalizeDir(rootPath));
  });

  ipcMain.handle('fs:revert', async (event, request: RevertRequest): Promise<RenameResult> => {
    const failed = (error: string): RenameResult => ({
      success: false,
      renamedCount: 0,
      failedCount: 0,
      skippedCount: 0,
      error,
    });

    try {
      if (!request?.logPath) return failed('No run selected.');
      const logPath = normalizeDir(request.logPath);

      const problem = journalProblem(logPath);
      if (problem) return failed(problem);
      if (!(await exists(logPath))) return failed(`Journal not found: ${logPath}`);

      // A selection is only a filter over journal keys; anything that is not
      // a string in this journal simply matches nothing.
      const only = Array.isArray(request.only)
        ? request.only.filter((key): key is string => typeof key === 'string')
        : undefined;

      const result = await Renamer.revertJournal(logPath, only);
      // A revert moves names too: the preview snapshot is stale from here.
      scanSnapshots.delete(event.sender.id);
      return result;
    } catch (cause) {
      return failed(errorMessage(cause));
    }
  });

  ipcMain.handle('fs:previewRevert', async (_event, request: RevertRequest) => {
    const empty = (logPath: string) => ({ logPath, rows: [], missing: 0 });
    try {
      if (!request?.logPath) return empty('');
      const logPath = normalizeDir(request.logPath);

      if (journalProblem(logPath)) return empty(logPath);
      if (!(await exists(logPath))) return empty(logPath);

      return await Renamer.previewRevert(logPath);
    } catch {
      return empty(request?.logPath ?? '');
    }
  });

  ipcMain.handle('shell:reveal', (_event, targetPath: string) => {
    // Same trust gate as every other fs handler: only paths inside a root
    // this window actually scanned may be revealed. The renderer only ever
    // asks for the scan root itself or a journal under it, so the root
    // being revealed exactly is allowed too.
    const revealable =
      typeof targetPath === 'string' &&
      isAbsolute(targetPath) &&
      [...approvedRoots].some((root) => {
        const rel = relative(root, targetPath);
        return rel === '' || (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel));
      });
    if (revealable) {
      shell.showItemInFolder(targetPath);
    }
  });

  // Feature 66: a dropped path is only worth scanning when it is a folder.
  // Read-only: a stat, nothing more.
  ipcMain.handle('fs:isFolder', async (_event, targetPath: string): Promise<boolean> => {
    if (typeof targetPath !== 'string' || !isAbsolute(targetPath)) return false;
    const stat = await fs.stat(targetPath).catch(() => null);
    return stat?.isDirectory() ?? false;
  });
}

app.whenReady().then(() => {
  app.setName('Renamer');
  const settingsStore = createSettingsStore(join(app.getPath('userData'), 'settings.json'));
  registerIpc(settingsStore);
  createWindow();

  // Let a queued settings write land before the process exits. One guard flag
  // stops the re-entrant before-quit that app.quit() fires from blocking again.
  let flushed = false;
  app.on('before-quit', (event) => {
    if (flushed) return;
    event.preventDefault();
    flushed = true;
    void settingsStore.flush().finally(() => app.quit());
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
