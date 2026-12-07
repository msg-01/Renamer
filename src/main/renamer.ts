import { promises as fs } from 'fs';
import path from 'path';
import * as Inference from './inference.ts';
import { withinDepth } from '../shared/depth.ts';
import type {
  PresetSuggestion,
  RenameItem,
  RenameResult,
  RevertPlan,
  RevertPlanRow,
  SmartRuleRequest,
  ItemScope,
  ItemType,
  DepthMode,
  InferPreviewResult,
  InferResult,
  ReplaceStep,
  RuleSpec,
  RuleType,
  TypeRules,
} from '../shared/types';
import type { Preset } from '../shared/settings.ts';
import { savedRuleSpecs } from '../shared/settings.ts';
import { checkBatch, describeTargetProblem } from '../shared/names.ts';
import {
  applyReplaceSteps,
  cleanSteps,
  firstStepProblem,
  splitExtension,
} from '../shared/replace.ts';

/** Folders we never enter or rename. */
const SKIP_NAMES = new Set(['$RECYCLE.BIN', 'System Volume Information', '_rename_logs']);

/** Longest pattern main will compile; anything longer is refused outright. */
const MAX_PATTERN_LENGTH = 1000;

interface PatternHit {
  base: string;
  /** True when the pattern matched the name without its extension. */
  viaStem: boolean;
}

interface CompiledRule {
  regex: RegExp | null;
  steps: ReplaceStep[] | null;
}

/** Thrown when a scan is stopped mid-tree; the IPC layer turns it into a result. */
export class ScanCancelledError extends Error {
  constructor() {
    super('Scan cancelled');
    this.name = 'ScanCancelledError';
  }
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
      /** Per-type rules. When present, `pattern` is ignored. */
      rules?: TypeRules;
      scope: ItemScope;
      depthLevel?: number;
      depthMode?: DepthMode;
      /**
       * Checked between entries; true stops the scan mid-tree by throwing
       * `ScanCancelledError`. Traversal awaits the filesystem often, so the
       * flag is polled many times a second on a large tree.
       */
      shouldStop?: () => boolean;
      /** Extra names the user never wants renamed, on top of the built-ins. */
      skipNames?: readonly string[];
    },
  ): Promise<RenameItem[]> {
    const items: RenameItem[] = [];
    // Each frame carries the level of the entries inside that folder.
    const stack: Array<{ dir: string; level: number }> = [{ dir: root, level: 1 }];
    const extraSkip = new Set(
      (options.skipNames ?? []).map((name) => name.trim().toLowerCase()).filter(Boolean),
    );

    // Compile once, not per item. An invalid rule fails the whole scan with a
    // clear message instead of turning every row into a mystery.
    const byType = options.rules !== undefined;
    const fileRule = byType ? this.compileRule(options.rules?.files, 'File rule') : null;
    const folderRule = byType ? this.compileRule(options.rules?.folders, 'Folder rule') : null;
    const singleRule = byType
      ? null
      : this.compileRule(
          options.pattern ? { kind: 'pattern', pattern: options.pattern } : undefined,
          'Rule',
        );

    // Numbering steps need a per-rule cursor: the item's 0-based position
    // among the items that rule has run on. Per-type rules count their own
    // type only; a single rule shares one sequence across both types.
    const counters = { files: 0, folders: 0, single: 0 };

    // A depth window bounds which levels may be renamed. Traversal is never
    // bounded: files deep inside a folder still need to be found when only a
    // shallow level is being renamed, and vice versa. The rule itself lives in
    // shared/depth so the interface cannot disagree with the engine.
    const inDepth = (level: number): boolean =>
      withinDepth(level, options.depthLevel, options.depthMode);

    while (stack.length > 0) {
      const { dir: current, level } = stack.pop()!;

      if (options.shouldStop?.()) throw new ScanCancelledError();

      let entries;
      try {
        entries = await fs.readdir(current, { withFileTypes: true });
      } catch (err) {
        // Access denied / path too long: skip this folder, keep going.
        console.warn(`Cannot read ${current}: ${(err as Error).message}`);
        continue;
      }

      for (const entry of entries) {
        if (options.shouldStop?.()) throw new ScanCancelledError();

        const fullPath = path.join(current, entry.name);

        if (SKIP_NAMES.has(entry.name)) continue;
        if (extraSkip.has(entry.name.toLowerCase())) continue;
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
        const rule = byType ? (isDir ? folderRule : fileRule) : singleRule;

        // Per-type mode: a type with no rule is left alone entirely. Main
        // reports the gap so the rail can say so; it is never silently gone.
        if (!rule) {
          if (byType) continue;

          // Single-rule mode with no pattern: list everything at its current
          // name so the user can type a new one. These are outliers, not
          // targets: `apply` skips a row whose new name equals its old one, so
          // marking them ready would promise work the run will not do.
          items.push({
            oldPath: fullPath,
            oldName: entry.name,
            depth: level,
            newName: entry.name,
            type,
            status: 'SKIPPED',
            matched: false,
            error: 'No rule: edit the name to rename it',
          });
          continue;
        }

        const counter = byType ? (isDir ? 'folders' : 'files') : 'single';
        const newName = this.evaluateName(rule, entry.name, isDir, counters[counter]);
        if (!rule.regex) counters[counter] += 1;

        if (newName === null) {
          // Outlier: keep it, mark it, never rename it unattended.
          items.push({
            oldPath: fullPath,
            oldName: entry.name,
            depth: level,
            newName: entry.name,
            type,
            status: 'SKIPPED',
            matched: false,
            error: 'Does not match the rule',
          });
          continue;
        }

        // Matched, but the rule produces no change: nothing to do.
        if (!newName || newName === entry.name) {
          items.push({
            oldPath: fullPath,
            oldName: entry.name,
            depth: level,
            newName: entry.name,
            type,
            status: 'SKIPPED',
            matched: true,
            error: 'Rule produces no change',
          });
          continue;
        }

        const problem = describeTargetProblem(fullPath, newName);

        items.push({
          oldPath: fullPath,
          oldName: entry.name,
          depth: level,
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
   * The ONE per-item rule evaluator. Scan and the inference preview both go
   * through it, so their match/no-match answers can never drift apart.
   *
   * Returns null when the rule does not match the name at all. An empty
   * string is a MATCH whose rewrite produced nothing — the scan classifies
   * that as "no change", and the preview must too.
   */
  private static evaluateName(
    rule: CompiledRule,
    name: string,
    isDir: boolean,
    index: number,
  ): string | null {
    if (rule.regex) {
      const hit = this.matchName(name, !isDir, rule.regex);
      if (!hit) return null;
      const ext = isDir ? '' : path.extname(name);
      return hit.viaStem ? hit.base + ext : hit.base;
    }

    // Steps see the full name and split it themselves: text, case and
    // numbering work on the stem, extension steps on the extension.
    return applyReplaceSteps(name, rule.steps ?? [], { index, directory: isDir });
  }

  /**
   * Feature 38: dry-runs a candidate rule over a supplied name set so the
   * user sees match/no-match counts before accepting an inferred rule.
   *
   * Pure: the caller (the IPC session store) supplies which items to preview,
   * so no process-global cache can leak another window's or root's names.
   * Read only: no disk access, no journal. Malformed rules and malformed
   * steps come back as an error result, never a throw across IPC.
   */
  static previewInference(
    spec: RuleSpec | undefined,
    items: readonly RenameItem[],
    itemType?: ItemType,
  ): InferPreviewResult {
    const empty = { total: 0, matched: 0, unchanged: 0, samples: [] };

    try {
      const compiled = this.compileRule(spec, 'Rule');
      if (!compiled) return { ...empty, error: 'The rule is empty.' };

      const scope = itemType ? items.filter((item) => item.type === itemType) : [...items];
      const counters = { file: 0, directory: 0 };
      let matched = 0;
      let unchanged = 0;
      const samples: Array<{ oldName: string; newName: string }> = [];

      for (const item of scope) {
        const isDir = item.type === 'directory';
        const newName = this.evaluateName(compiled, item.oldName, isDir, counters[item.type]);
        if (!compiled.regex) counters[item.type] += 1;

        if (newName === null) continue; // not matched: no rename, no change.
        if (!newName || newName === item.oldName) {
          unchanged += 1;
          continue;
        }
        matched += 1;
        if (samples.length < 8) samples.push({ oldName: item.oldName, newName });
      }

      return { total: scope.length, matched, unchanged, samples };
    } catch (err) {
      return { ...empty, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Feature 17: how well each saved preset fits a scanned name set.
   *
   * The preset's own per-type rules are compiled with the SAME compiler and
   * run through the SAME evaluator as a scan, so a suggestion counts exactly
   * the names that rule would actually match. A preset whose rule cannot
   * compile is skipped, never thrown: a broken saved rule must not break a
   * scan. Numbering counters restart per type, mirroring a fresh scan.
   */
  static suggestPresets(presets: readonly Preset[], items: readonly RenameItem[]): PresetSuggestion[] {
    const suggestions: PresetSuggestion[] = [];

    for (const preset of presets) {
      const specs = savedRuleSpecs(preset.rule);
      const compiled: Partial<Record<RuleType, CompiledRule | null>> = {};
      try {
        compiled.files = this.compileRule(specs.files, 'File rule');
        compiled.folders = this.compileRule(specs.folders, 'Folder rule');
      } catch {
        continue; // An unusable preset is never suggested.
      }

      const counters = { files: 0, folders: 0 };
      let matched = 0;
      let total = 0;

      for (const item of items) {
        const type = item.type === 'directory' ? 'folders' : 'files';
        const rule = compiled[type];
        if (!rule) continue; // This preset does not speak for this type.
        total += 1;

        const isDir = item.type === 'directory';
        const newName = this.evaluateName(rule, item.oldName, isDir, counters[type]);
        if (!rule.regex) counters[type] += 1;
        if (newName !== null) matched += 1;
      }

      if (total > 0) suggestions.push({ presetId: preset.id, matched, total });
    }

    return suggestions;
  }

  /**
   * Turns a RuleSpec into something the scan loop can run.
   *
   * Throws on an unusable rule: a broken rule must stop the scan with a clear
   * message, not turn every row into a mystery.
   */
  private static compileRule(spec: RuleSpec | undefined, label: string): CompiledRule | null {
    if (!spec) return null;

    if (spec.kind === 'pattern') {
      const pattern = spec.pattern.trim();
      if (!pattern) return null;
      // Renderer input is untrusted and this regex runs against every name
      // in the main process. A bound on the pattern keeps a hand-crafted
      // catastrophic-backtracking expression from being accepted at all;
      // real rename patterns are far below it.
      if (pattern.length > MAX_PATTERN_LENGTH) {
        throw new Error(`${label}: regular expression is too long (max ${MAX_PATTERN_LENGTH})`);
      }
      try {
        return { regex: new RegExp(pattern), steps: null };
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        throw new Error(`${label}: invalid regular expression — ${detail}`);
      }
    }

    const steps = cleanSteps(spec.steps ?? []);
    if (steps.length === 0) return null;

    const problem = firstStepProblem(steps);
    if (problem) throw new Error(`${label}, step ${problem.index}: ${problem.message}`);

    return { regex: null, steps };
  }

  /**
   * In-scope types that will not be touched because they have no rule.
   *
   * Only meaningful in per-type mode. Single-rule mode has no gap: an empty
   * pattern lists items for manual edit, which is a deliberate behaviour.
   */
  static missingRules(scope: ItemScope, rules?: TypeRules): RuleType[] {
    if (!rules) return [];

    const types: RuleType[] =
      scope === 'both' ? ['files', 'folders'] : scope === 'files' ? ['files'] : ['folders'];

    return types.filter((type) => {
      const spec = type === 'files' ? rules.files : rules.folders;
      if (!spec) return true;
      if (spec.kind === 'pattern') return spec.pattern.trim() === '';
      return cleanSteps(spec.steps ?? []).length === 0;
    });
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
      const { stem, ext } = splitExtension(name);
      if (ext) {
        const m = regex.exec(stem);
        if (m?.groups?.base) {
          return { base: m.groups.base.trim(), viaStem: true };
        }
      }
    }

    return null;
  }

  /** Derives a regex pattern from one example. Pure inference lives in inference.ts. */
  static generateSmartRule(request: SmartRuleRequest): string | null {
    return Inference.generateSmartRule(request);
  }

  /** Derives one pattern that satisfies every example. */
  static generateSmartRuleFromExamples(examples: SmartRuleRequest[]): string | null {
    return Inference.generateSmartRuleFromExamples(examples);
  }

  /**
   * Works out a rule from examples, and says why when it cannot. Delegates to
   * the pure inference module; the relaxed retry adds sequence/date shapes.
   */
  static inferRule(examples: SmartRuleRequest[], mode: 'pattern' | 'replace', relaxed = false): InferResult {
    return Inference.inferRule(examples, mode, relaxed);
  }

  /**
   * Rows the shared batch rule flags as collisions: two rows landing on one
   * name, or a target that is another row's current path.
   *
   * This delegates to `checkBatch` so the scan report cannot disagree with the
   * preview or the executor. It reports *both* rows of a duplicate pair: either
   * one left ticked is unsafe while the other is present.
   */
  static checkCollisions(items: RenameItem[]): { collisions: RenameItem[] } {
    const byPath = new Map(items.map((item) => [item.oldPath, item]));
    const collisions: RenameItem[] = [];

    for (const problem of checkBatch(items)) {
      if (problem.kind === 'invalid-name') continue;
      const item = byPath.get(problem.oldPath);
      if (item && !collisions.includes(item)) collisions.push(item);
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
  static async findExistingTargets(
    items: RenameItem[],
    shouldStop?: () => boolean,
  ): Promise<RenameItem[]> {
    const hits: RenameItem[] = [];

    for (const item of items) {
      if (shouldStop?.()) throw new ScanCancelledError();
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
    dryRun = false,
  ): Promise<Omit<RenameResult, 'verification'>> {
    void verification;

    if (dryRun) {
      // Every check still runs per item; only the rename and the journals are
      // skipped. Nothing on disk changes, so there is no trail to write.
      const outcome = await this.performRenames(items, onProgress, true);
      return {
        success: outcome.failed === 0,
        renamedCount: outcome.ok,
        failedCount: outcome.failed,
        skippedCount: outcome.skipped,
        simulated: true,
      };
    }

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
   * What a revert would do, resolved against the disk as it is now.
   *
   * The journal stores each row's original path; ancestors may have moved
   * since, so the preview resolves the current path exactly like the revert
   * itself. Rows that are gone or whose old name is occupied are reported as
   * blocked rather than silently omitted.
   */
  static async previewRevert(logPath: string): Promise<RevertPlan> {
    const rows = await this.readJournal(logPath);

    // Where each renamed path lives now, after ancestors moved too.
    const renamed = new Map<string, string>();
    for (const row of rows) {
      if (row.status === 'OK' || row.status === 'PENDING') {
        renamed.set(row.oldPath.toLowerCase(), row.newName);
      }
    }

    const plan: RevertPlanRow[] = [];
    let missing = 0;

    for (const row of rows) {
      if (row.status !== 'OK' && row.status !== 'PENDING') continue;

      const currentPath = resolveRenamedPath(row.oldPath, renamed);

      // A PENDING row is a crash leftover: if it never landed, there is
      // nothing to recover and it should not appear as work.
      if (row.status === 'PENDING' && !(await exists(currentPath))) {
        missing++;
        continue;
      }

      let blocked: string | undefined;
      if (!(await exists(currentPath))) {
        blocked = 'No longer on disk';
      } else {
        const restorePath = path.join(path.dirname(currentPath), row.oldName);
        const caseOnly = restorePath.toLowerCase() === currentPath.toLowerCase();
        if (!caseOnly && (await exists(restorePath))) {
          blocked = `"${row.oldName}" already exists`;
        }
      }

      plan.push({
        key: row.oldPath,
        currentPath,
        restoreName: row.oldName,
        type: row.type,
        status: row.status,
        ...(blocked ? { blocked } : {}),
      });
    }

    return { logPath, rows: plan, missing };
  }

  /**
   * Reverts one journal: every row that succeeded is renamed back.
   * Runs deepest-first for the same reason apply does.
   *
   * Rows left as PENDING are crash leftovers - the process died between the
   * intent write and the final write. They are reverted only if the item is
   * demonstrably sitting at its planned new path.
   *
   * `only` limits the revert to those journal keys, so a user can undo part
   * of a run. Resolution still uses every row: an ancestor may have moved
   * even when only a child is selected.
   */
  static async revertJournal(
    logPath: string,
    only?: readonly string[],
  ): Promise<RenameResult> {
    const rows = await this.readJournal(logPath);
    const wanted = only ? new Set(only) : null;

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
      if (wanted && !wanted.has(row.oldPath)) continue;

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
        depth: 0,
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
    dryRun = false,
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
        const problem = describeTargetProblem(item.oldPath, item.newName);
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

        if (dryRun) {
          // Every check above passed, so this row would have been renamed.
          results.push({ ...item, status: 'OK' });
          ok++;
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
        depth: 0,
        error: row[8] || undefined,
      }));
  }
}
