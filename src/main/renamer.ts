import { promises as fs } from 'fs';
import path from 'path';
import type {
  RenameItem,
  RenameResult,
  SmartRuleRequest,
  ItemScope,
  DepthMode,
} from '../shared/types';

/** Characters Windows forbids in a file or folder name. */
const ILLEGAL_NAME = /[<>:"/\\|?*\u0000-\u001F]/;

/** Names Windows reserves and cannot create. */
const RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

/** Folders we never enter or rename. */
const SKIP_NAMES = new Set(['$RECYCLE.BIN', 'System Volume Information', '_rename_logs']);

/** The downloader's hash suffix: `Chapter 1_bb5ec6`. */
const HASH_SUFFIX = /^(?<base>.+)_[0-9a-f]{6}$/i;

interface PatternHit {
  base: string;
  /** True when the pattern matched the name without its extension. */
  viaStem: boolean;
}

interface Affix {
  prefix: string;
  suffix: string;
}

/** Splits `photo.jpg` into `{ stem: 'photo', ext: '.jpg' }`. */
function splitExt(name: string): { stem: string; ext: string } {
  const ext = path.extname(name);
  return ext ? { stem: name.slice(0, -ext.length), ext } : { stem: name, ext: '' };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function exists(target: string): Promise<boolean> {
  return fs.lstat(target).then(() => true).catch(() => false);
}

/**
 * Writes a file so a crash cannot leave it half-written: the bytes go to a
 * sibling temp file first, then replace the target in one rename.
 *
 * The journal is the only undo record that exists, so a truncated one is the
 * difference between a recoverable run and a lost one.
 */
async function writeFileAtomic(target: string, content: string): Promise<void> {
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(temp, content, 'utf8');
    await fs.rename(temp, target);
  } catch (err) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Everything Windows will reject, silently alter, or refuse to create.
 * Used by scan and again by apply, because the renderer can edit names.
 */
export function describeNameProblem(name: string): string | null {
  if (!name || !name.trim()) return 'Name is empty';
  if (name === '.' || name === '..') return 'Invalid name';
  if (ILLEGAL_NAME.test(name)) return 'Contains characters Windows forbids';
  if (/[. ]$/.test(name)) return 'Windows trims trailing dots and spaces';
  if (RESERVED_NAMES.has(splitExt(name).stem.toUpperCase())) return 'Reserved by Windows';
  return null;
}

/**
 * Given every successful rename (old path -> new name), returns where a path
 * lives now.
 *
 * It always walks to the drive root, even through folders that were *not*
 * renamed: `Series_aaaaaa/Extras/Chapter_1_bbbbbb` where only `Series_aaaaaa`
 * and `Chapter_1_bbbbbb` matched still moves the child, because its ancestor
 * moved. Stopping at the first unchanged segment leaves a stale path and makes
 * undo target a file that is not there.
 */
export function resolveRenamedPath(target: string, renamed: Map<string, string>): string {
  const parent = path.dirname(target);
  if (parent === target) return target;

  const newName = renamed.get(target.toLowerCase());
  return path.join(resolveRenamedPath(parent, renamed), newName ?? path.basename(target));
}

/**
 * Every way `desired` can be carved out of `current`: the text before it and
 * the text after it.
 *
 * Affixes must sit *outside* the desired name. Taking the plain common prefix
 * and suffix of the inputs is wrong: `[Alpha]` and `[Beta]` share the trailing
 * "a]" — that would cut a letter off the base name.
 */
function affixCandidates(current: string, desired: string): Affix[] {
  const out: Affix[] = [];
  for (let i = current.indexOf(desired); i !== -1; i = current.indexOf(desired, i + 1)) {
    out.push({
      prefix: current.slice(0, i),
      suffix: current.slice(i + desired.length),
    });
  }
  return out;
}

type ProgressFn = (done: number, total: number, item: RenameItem) => void;

export class Renamer {
  /**
   * Recursively scans a directory for files and/or folders.
   *
   * Scope controls which items are *candidates for renaming*; directories are
   * always traversed so files in subfolders are still reachable.
   *
   * Every in-scope item is returned. Items the pattern did not match come back
   * with `matched: false` and are left at their current name - the caller
   * decides whether to bucket or inline them. Dropping them here would make
   * "Needs Attention" impossible to build.
   *
   * Junctions / symlinks are never entered or renamed - this prevents infinite
   * loops (e.g. C:\Documents and Settings) and accidental cross-volume edits.
   */
  static async scan(
    root: string,
    options: {
      pattern?: string;
      scope: ItemScope;
      depthLevel?: number;
      depthMode?: DepthMode;
    },
  ): Promise<RenameItem[]> {
    const items: RenameItem[] = [];
    // Each frame carries the level of the entries inside that folder.
    const stack: Array<{ dir: string; level: number }> = [{ dir: root, level: 1 }];
    const regex = options.pattern ? new RegExp(options.pattern) : null;

    // A depth window bounds which levels may be renamed. Traversal is never
    // bounded: files deep inside a folder still need to be found when only a
    // shallow level is being renamed, and vice versa.
    const limit =
      Number.isFinite(options.depthLevel) && (options.depthLevel as number) >= 1
        ? Math.floor(options.depthLevel as number)
        : null;
    const mode: DepthMode = options.depthMode === 'only' ? 'only' : 'from';
    const inDepth = (level: number): boolean => {
      if (limit === null) return true;
      return mode === 'only' ? level === limit : level >= limit;
    };

    while (stack.length > 0) {
      const { dir: current, level } = stack.pop()!;

      let entries;
      try {
        entries = await fs.readdir(current, { withFileTypes: true });
      } catch (err) {
        // Access denied / path too long: skip this folder, keep going.
        console.warn(`Cannot read ${current}: ${(err as Error).message}`);
        continue;
      }

      for (const entry of entries) {
        const fullPath = path.join(current, entry.name);

        if (SKIP_NAMES.has(entry.name)) continue;
        if (entry.isSymbolicLink()) continue;

        const isDir = entry.isDirectory();

        // On Windows a junction looks like a plain directory to readdir; only
        // lstat reveals the reparse point. Files are trusted from the Dirent,
        // which keeps a 78k-file scan from costing 78k extra syscalls.
        if (isDir) {
          const stats = await fs.lstat(fullPath).catch(() => null);
          if (!stats || stats.isSymbolicLink()) continue;
          stack.push({ dir: fullPath, level: level + 1 });
        }

        const inScope = isDir ? options.scope !== 'files' : options.scope !== 'folders';
        if (!inScope || !inDepth(level)) continue;

        const type = isDir ? ('directory' as const) : ('file' as const);

        // No pattern: list everything at its current name for manual editing.
        if (!regex) {
          items.push({
            oldPath: fullPath,
            oldName: entry.name,
            newName: entry.name,
            type,
            status: 'PENDING',
            matched: true,
          });
          continue;
        }

        const hit = this.matchName(entry.name, !isDir, regex);

        // Outlier: keep it, mark it, never rename it unattended.
        if (!hit) {
          items.push({
            oldPath: fullPath,
            oldName: entry.name,
            newName: entry.name,
            type,
            status: 'SKIPPED',
            matched: false,
            error: 'Does not match the rule',
          });
          continue;
        }

        const ext = isDir ? '' : path.extname(entry.name);
        const newName = hit.viaStem ? hit.base + ext : hit.base;

        // Matched, but the rule produces no change: nothing to do.
        if (!newName || newName === entry.name) {
          items.push({
            oldPath: fullPath,
            oldName: entry.name,
            newName: entry.name,
            type,
            status: 'SKIPPED',
            matched: true,
            error: 'Rule produces no change',
          });
          continue;
        }

        const problem = describeNameProblem(newName);

        items.push({
          oldPath: fullPath,
          oldName: entry.name,
          newName,
          type,
          status: problem ? 'FAILED' : 'PENDING',
          matched: true,
          error: problem ?? undefined,
        });
      }
    }

    return items;
  }

  /**
   * Tests a name against the pattern.
   * Files are tried twice: once as-is, then without their extension, so a
   * pattern written for folder names also works on "photo_abc123.jpg".
   */
  private static matchName(name: string, isFile: boolean, regex: RegExp): PatternHit | null {
    // Never let a global/sticky regex keep state between calls.
    regex.lastIndex = 0;
    const full = regex.exec(name);
    if (full?.groups?.base) {
      return { base: full.groups.base.trim(), viaStem: false };
    }

    if (isFile) {
      const { stem, ext } = splitExt(name);
      if (ext) {
        const m = regex.exec(stem);
        if (m?.groups?.base) {
          return { base: m.groups.base.trim(), viaStem: true };
        }
      }
    }

    return null;
  }

  /**
   * Derives a regex pattern from a single "current -> desired" example.
   * Extensions are ignored during comparison so files behave like folders.
   *
   * Returns null when the example is ambiguous and the user must provide more.
   * Guessing here is worse than asking: a literal rule built from one example
   * matches that example and nothing else.
   */
  static generateSmartRule(request: SmartRuleRequest): string | null {
    const { current, desired } = request;
    if (!current || !desired) return null;

    const currentStem = splitExt(current).stem;
    const desiredStem = splitExt(desired).stem;

    if (!currentStem || !desiredStem) return null;
    if (currentStem === desiredStem) return null;

    // 1. Downloader hash suffix:  Chapter 1_bb5ec6  ->  Chapter 1
    const hash = HASH_SUFFIX.exec(currentStem);
    if (hash && hash.groups?.base === desiredStem) {
      return '^(?<base>.+)_[0-9a-f]{6}$';
    }

    // 2. Numeric prefix:  01 - Title  ->  Title
    const prefix = /^(\d+[_.\s-]+)(.*)$/.exec(currentStem);
    if (prefix && prefix[2] === desiredStem) {
      return '^(?:\\d+[_.\\s-]+)(?<base>.+)$';
    }

    return null;
  }

  /**
   * Derives a rule that satisfies *every* example at once.
   *
   * This is what backs the "that's ambiguous - give me 3 examples" flow: one
   * example may be explainable in several ways, but three rarely are.
   * Returns null if no single pattern explains all of them.
   */
  static generateSmartRuleFromExamples(examples: SmartRuleRequest[]): string | null {
    const valid = examples.filter((e) => e?.current && e?.desired);
    if (valid.length === 0) return null;
    if (valid.length === 1) return this.generateSmartRule(valid[0]);

    const pairs = valid.map((e) => ({
      current: splitExt(e.current).stem,
      desired: splitExt(e.desired).stem,
    }));

    if (pairs.some((p) => !p.current || !p.desired)) return null;

    // Try the named strategies first: they produce readable, stable rules.
    const candidates: Array<{ pattern: string; test: (s: string, d: string) => boolean }> = [
      {
        pattern: '^(?<base>.+)_[0-9a-f]{6}$',
        test: (s, d) => {
          const m = HASH_SUFFIX.exec(s);
          return !!m && m.groups?.base === d;
        },
      },
      {
        pattern: '^(?:\\d+[_.\\s-]+)(?<base>.+)$',
        test: (s, d) => {
          const m = /^(\d+[_.\s-]+)(.*)$/.exec(s);
          return !!m && m[2] === d;
        },
      },
    ];

    for (const candidate of candidates) {
      if (pairs.every((p) => candidate.test(p.current, p.desired))) {
        return candidate.pattern;
      }
    }

    // General fallback: a literal prefix and suffix around the desired name.
    // Keep only affixes that hold for every example, then take the most
    // specific one (longest literal text).
    let shared = affixCandidates(pairs[0].current, pairs[0].desired);

    for (let k = 1; k < pairs.length && shared.length > 0; k++) {
      const next = affixCandidates(pairs[k].current, pairs[k].desired);
      shared = shared.filter((a) =>
        next.some((b) => b.prefix === a.prefix && b.suffix === a.suffix),
      );
    }

    if (shared.length === 0) return null;

    const best = shared.reduce((a, b) =>
      b.prefix.length + b.suffix.length > a.prefix.length + a.suffix.length ? b : a,
    );

    // Nothing literal to anchor on: the rule would just be "anything".
    if (!best.prefix && !best.suffix) return null;

    const suffixPart = best.suffix ? escapeRegex(best.suffix) : '';
    return `^${escapeRegex(best.prefix)}(?<base>.+?)${suffixPart}$`;
  }

  /**
   * Detects duplicate target names within the same parent.
   * Case-insensitive, because NTFS is.
   */
  static checkCollisions(items: RenameItem[]): { collisions: RenameItem[] } {
    const seen = new Map<string, string>();
    const collisions: RenameItem[] = [];

    for (const item of items) {
      if (item.status !== 'PENDING' || !item.matched) continue;

      const parent = path.dirname(item.oldPath);
      const key = `${parent.toLowerCase()}|${item.newName.toLowerCase()}`;

      if (seen.has(key)) {
        collisions.push(item);
      } else {
        seen.set(key, item.oldPath);
      }
    }

    return { collisions };
  }

  /**
   * Finds items whose target path already exists on disk.
   *
   * A target that is another item's current path counts as a conflict too:
   * renaming A -> B while B -> C is a chain the executor cannot honour, since
   * B is still occupied when A runs. Flagging it is conservative, and the
   * checker must agree with what the executor will actually do.
   */
  static async findExistingTargets(items: RenameItem[]): Promise<RenameItem[]> {
    const hits: RenameItem[] = [];

    for (const item of items) {
      if (item.status !== 'PENDING' || !item.matched) continue;

      const parent = path.dirname(item.oldPath);
      const target = path.join(parent, item.newName);
      if (target.toLowerCase() === item.oldPath.toLowerCase()) continue;

      if (await exists(target)) hits.push(item);
    }

    return hits;
  }

  /** The items a run would actually touch, in execution order. */
  private static selectPending(items: RenameItem[]): RenameItem[] {
    return [...items]
      .filter((i) => i.status === 'PENDING' && i.matched && i.newName !== i.oldName)
      .sort((a, b) => b.oldPath.length - a.oldPath.length);
  }

  /**
   * Applies renames deepest-first so that renaming a parent folder never
   * invalidates a child's recorded path.
   *
   * An *intent* journal is written before the first rename and rewritten with
   * final statuses afterwards. If the process dies mid-run, the trail still
   * exists and undo can recover the rows that actually landed.
   */
  static async applyRenames(
    items: RenameItem[],
    rootPath: string,
    verification: string,
    onProgress?: ProgressFn,
  ): Promise<Omit<RenameResult, 'verification'>> {
    void verification;
    const plan = this.selectPending(items);
    const { logPath, undoPath } = this.journalLocation(rootPath, 'renames');

    await this.writeJournalFiles(logPath, undoPath, plan);

    const outcome = await this.performRenames(items, onProgress);
    await this.writeJournalFiles(logPath, undoPath, outcome.results);

    return {
      success: outcome.failed === 0,
      renamedCount: outcome.ok,
      failedCount: outcome.failed,
      skippedCount: outcome.skipped,
      logPath,
      undoPath,
    };
  }

  /**
   * Reverts one journal: every row that succeeded is renamed back.
   * Runs deepest-first for the same reason apply does.
   *
   * Rows left as PENDING are crash leftovers - the process died between the
   * intent write and the final write. They are reverted only if the item is
   * demonstrably sitting at its planned new path.
   */
  static async revertJournal(logPath: string): Promise<RenameResult> {
    const rows = await this.readJournal(logPath);

    // Where each renamed path lives now, after ancestors moved too.
    const renamed = new Map<string, string>();
    for (const row of rows) {
      if (row.status === 'OK' || row.status === 'PENDING') {
        renamed.set(row.oldPath.toLowerCase(), row.newName);
      }
    }

    const reversed: RenameItem[] = [];

    for (const row of rows) {
      if (row.status !== 'OK' && row.status !== 'PENDING') continue;

      const currentPath = resolveRenamedPath(row.oldPath, renamed);

      if (row.status === 'PENDING') {
        // Planned but unconfirmed: only touch it if it is demonstrably there.
        if (!(await exists(currentPath))) continue;
      }

      reversed.push({
        oldPath: currentPath,
        oldName: row.newName,
        newName: row.oldName,
        type: row.type,
        status: 'PENDING',
        matched: true,
      });
    }

    const outcome = await this.performRenames(reversed);
    const logDir = path.dirname(logPath);
    const { logPath: revertLog } = await this.writeJournal(
      outcome.results,
      path.dirname(logDir),
      'reverts',
    );

    return {
      success: outcome.failed === 0,
      renamedCount: outcome.ok,
      failedCount: outcome.failed,
      skippedCount: outcome.skipped,
      logPath: revertLog,
    };
  }

  /** The rename loop itself: no journalling, so apply and revert can share it. */
  private static async performRenames(
    items: RenameItem[],
    onProgress?: ProgressFn,
  ): Promise<{
    results: RenameItem[];
    ok: number;
    failed: number;
    skipped: number;
  }> {
    const sorted = this.selectPending(items);
    const total = sorted.length;

    const results: RenameItem[] = [];
    let ok = 0;
    let fail = 0;
    let skipped = items.length - sorted.length;
    let done = 0;

    const emit = (item: RenameItem) => {
      done++;
      onProgress?.(done, total, item);
    };

    for (const item of sorted) {
      const parent = path.dirname(item.oldPath);
      const targetPath = path.join(parent, item.newName);

      try {
        const problem = describeNameProblem(item.newName);
        if (problem) {
          results.push({ ...item, status: 'FAILED', error: problem });
          fail++;
          emit(item);
          continue;
        }

        // Re-check immediately before renaming: nothing changed underneath us?
        const current = await fs.lstat(item.oldPath);
        if (current.isSymbolicLink()) {
          results.push({ ...item, status: 'SKIPPED', error: 'Became a symlink' });
          skipped++;
          emit(item);
          continue;
        }

        // Only case changes are allowed to match an existing entry (NTFS).
        const caseOnly = targetPath.toLowerCase() === item.oldPath.toLowerCase();
        if (!caseOnly && (await exists(targetPath))) {
          results.push({ ...item, status: 'SKIPPED', error: 'Target already exists' });
          skipped++;
          emit(item);
          continue;
        }

        // Two-step case-only rename: Windows won't rename `Foo` -> `FOO` in
        // one hop on some filesystems.
        if (caseOnly) {
          const temp = path.join(parent, `~renamer-${Date.now()}-${ok}`);
          await fs.rename(item.oldPath, temp);
          try {
            await fs.rename(temp, targetPath);
          } catch (err) {
            // Never strand the item under a temp name.
            await fs.rename(temp, item.oldPath).catch(() => undefined);
            throw err;
          }
        } else {
          await fs.rename(item.oldPath, targetPath);
        }

        results.push({ ...item, status: 'OK' });
        ok++;
      } catch (err) {
        results.push({ ...item, status: 'FAILED', error: (err as Error).message });
        fail++;
      }

      emit(item);
    }

    return { results, ok, failed: fail, skipped };
  }

  private static journalLocation(
    rootPath: string,
    prefix: string,
  ): { logPath: string; undoPath: string } {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const logDir = path.join(rootPath, '_rename_logs');
    return {
      logPath: path.join(logDir, `${prefix}-${stamp}.csv`),
      undoPath: path.join(logDir, `undo-${stamp}.ps1`),
    };
  }

  private static async writeJournal(
    results: RenameItem[],
    rootPath: string,
    prefix = 'renames',
  ): Promise<{ logPath: string; undoPath: string }> {
    const { logPath, undoPath } = this.journalLocation(rootPath, prefix);
    await this.writeJournalFiles(logPath, undoPath, results);
    return { logPath, undoPath };
  }

  private static async writeJournalFiles(
    logPath: string,
    undoPath: string,
    rows: RenameItem[],
  ): Promise<void> {
    await fs.mkdir(path.dirname(logPath), { recursive: true });

    const header =
      'Timestamp,Status,Type,Parent,OldName,NewName,OldFullPath,NewFullPath,Error\n';

    // Where each row ends up, accounting for renamed ancestors. PENDING rows
    // are the intent journal written before anything moved, so they count.
    const moved = new Map<string, string>();
    for (const row of rows) {
      if (row.status === 'OK' || row.status === 'PENDING') {
        moved.set(row.oldPath.toLowerCase(), row.newName);
      }
    }

    const body = rows
      .map((row) =>
        [
          new Date().toISOString(),
          row.status,
          row.type,
          path.dirname(row.oldPath),
          row.oldName,
          row.newName,
          row.oldPath,
          resolveRenamedPath(row.oldPath, moved),
          row.error ?? '',
        ]
          .map((value) => `"${String(value).replace(/"/g, '""')}"`)
          .join(','),
      )
      .join('\n');

    await writeFileAtomic(logPath, `${header}${body}\n`);

    const psCsv = logPath.replace(/\\/g, '\\\\').replace(/'/g, "''");
    const undoContent = `# Auto-generated undo script - reverts one Renamer run.
# Deepest paths are restored first so parents still exist.
$csv = '${psCsv}'
if (-not (Test-Path -LiteralPath $csv)) { throw "Log not found: $csv" }
# PENDING rows are crash leftovers: revert them only if they actually landed.
$rows = Import-Csv -LiteralPath $csv | Where-Object { $_.Status -eq 'OK' -or $_.Status -eq 'PENDING' }
Write-Host "Rows to consider: $($rows.Count)"
$rows = $rows | Sort-Object { $_.NewFullPath.Length } -Descending
$done = 0
$failed = 0
foreach ($r in $rows) {
    if (-not (Test-Path -LiteralPath $r.NewFullPath)) {
        Write-Host "  SKIP     $($r.NewFullPath) not present"; continue
    }
    if (Test-Path -LiteralPath $r.OldFullPath) {
        Write-Host "  CONFLICT $($r.OldFullPath) already exists"; $failed++; continue
    }
    try {
        Rename-Item -LiteralPath $r.NewFullPath -NewName $r.OldName -ErrorAction Stop
        Write-Host "  reverted $($r.NewName) -> $($r.OldName)"
        $done++
    } catch {
        Write-Host "  FAILED   $($r.NewFullPath): $($_.Exception.Message)"
        $failed++
    }
}
Write-Host "Reverted $done, failed $failed."`;
    await writeFileAtomic(undoPath, undoContent);
  }

  /** Parses a Renamer CSV journal back into items (used by the Undo browser). */
  static async readJournal(csvPath: string): Promise<RenameItem[]> {
    const text = await fs.readFile(csvPath, 'utf8');
    const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
    if (lines.length < 2) return [];

    const parseLine = (line: string): string[] => {
      const out: string[] = [];
      let field = '';
      let inQuotes = false;

      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (inQuotes) {
          if (ch === '"' && line[i + 1] === '"') {
            field += '"';
            i++;
          } else if (ch === '"') {
            inQuotes = false;
          } else {
            field += ch;
          }
        } else if (ch === '"') {
          inQuotes = true;
        } else if (ch === ',') {
          out.push(field);
          field = '';
        } else {
          field += ch;
        }
      }

      out.push(field);
      return out;
    };

    return lines
      .slice(1)
      .map(parseLine)
      .filter((row) => row.length >= 8)
      .map((row) => ({
        oldPath: row[6],
        oldName: row[4],
        newName: row[5],
        type: row[2] === 'directory' ? ('directory' as const) : ('file' as const),
        status: (row[1] as RenameItem['status']) ?? 'PENDING',
        matched: true,
        error: row[8] || undefined,
      }));
  }
}
