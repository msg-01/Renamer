import { promises as fs } from 'fs';
import path from 'path';
import { withinDepth } from '../shared/depth.ts';
import type {
  RenameItem,
  RenameResult,
  RevertPlan,
  RevertPlanRow,
  SmartRuleRequest,
  ItemScope,
  ItemType,
  DepthMode,
  InferConfidence,
  InferConflict,
  InferPreviewResult,
  InferResult,
  ReplaceStep,
  RuleSpec,
  RuleType,
  TypeRules,
} from '../shared/types';
import { checkBatch, describeTargetProblem } from '../shared/names.ts';
import {
  applyReplaceSteps,
  cleanSteps,
  firstStepProblem,
  runStemSteps,
  splitExtension,
} from '../shared/replace.ts';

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

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Escapes `$` for a regex replacement, where `$1` means a capture. */
function escapeReplacement(s: string): string {
  return s.replace(/\$/g, '$$$$');
}

function commonPrefix(values: readonly string[]): string {
  if (values.length === 0) return '';
  let end = values[0].length;
  for (const value of values) {
    let i = 0;
    while (i < end && i < value.length && value[i] === values[0][i]) i++;
    end = i;
  }
  return values[0].slice(0, end);
}

function commonSuffix(values: readonly string[]): string {
  if (values.length === 0) return '';
  let start = values[0].length;
  for (const value of values) {
    let i = 0;
    while (
      i < start &&
      i < value.length &&
      value[value.length - 1 - i] === values[0][values[0].length - 1 - i]
    ) {
      i++;
    }
    start = i;
  }
  return values[0].slice(values[0].length - start);
}

/** The first alphanumeric run, used to anchor a prefix removal. */
function firstWord(value: string): string {
  return /[A-Za-z0-9]+/.exec(value)?.[0] ?? '';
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

/**
 * Learns steps for the part of the name that changes, given the constant
 * prefix/suffix already handled.
 *
 * Only two shapes are supported, and both are verified against every example
 * before they are returned:
 * - the whole middle is identical across examples -> one literal rewrite;
 * - the middle ends in digits -> a literal rewrite plus one-digit zero padding.
 *
 * Anything else returns null. A guessed step that only fits the examples is
 * worse than no suggestion, because it looks like a general rule.
 */
function learnMiddle(work: string[], desired: string[]): ReplaceStep[] | null {
  if (work.length !== desired.length || work.length === 0) return null;

  // Text both sides keep at the end is context, not something to rewrite.
  const workSuffix = commonSuffix(work);
  const desiredSuffix = commonSuffix(desired);
  let anchor = 0;
  while (
    anchor < workSuffix.length &&
    anchor < desiredSuffix.length &&
    workSuffix[workSuffix.length - 1 - anchor] === desiredSuffix[desiredSuffix.length - 1 - anchor]
  ) {
    anchor++;
  }

  const shortest = Math.min(
    ...work.map((value, i) => Math.min(value.length, desired[i].length)),
  );
  anchor = Math.min(anchor, Math.max(0, shortest - 1));

  return learnSegment(
    work.map((value) => value.slice(0, value.length - anchor)),
    desired.map((value) => value.slice(0, value.length - anchor)),
  );
}

function learnSegment(work: string[], desired: string[]): ReplaceStep[] | null {
  if (work.length !== desired.length || work.length === 0) return null;
  if (work.every((value, i) => value === desired[i])) return [];

  // 1. The middle is constant across every example.
  const workFirst = work[0];
  const desiredFirst = desired[0];
  if (work.every((value) => value === workFirst) && desired.every((value) => value === desiredFirst)) {
    if (!workFirst) return null;
    return [{ find: workFirst, replace: desiredFirst, regex: false }];
  }

  // 2. A literal followed by digits: Ep8 -> Ep 08, Episode 8 -> Episode 08.
  const workParts = work.map((value) => /^(.*?)(\d+)$/.exec(value));
  const desiredParts = desired.map((value) => /^(.*?)(\d+)$/.exec(value));
  if (workParts.some((part) => !part) || desiredParts.some((part) => !part)) return null;

  const workLiterals = workParts.map((part) => part![1]);
  const desiredLiterals = desiredParts.map((part) => part![1]);
  const workNumbers = workParts.map((part) => part![2]);
  const desiredNumbers = desiredParts.map((part) => part![2]);

  if (!workLiterals.every((value) => value === workLiterals[0])) return null;
  if (!desiredLiterals.every((value) => value === desiredLiterals[0])) return null;

  const workLiteral = workLiterals[0];
  const desiredLiteral = desiredLiterals[0];
  const steps: ReplaceStep[] = [];

  if (workLiteral !== desiredLiteral) {
    // An insertion at the very start has no literal to anchor on.
    if (!workLiteral) return null;
    steps.push({ find: workLiteral, replace: desiredLiteral, regex: false });
  }

  if (!workNumbers.every((value, i) => value === desiredNumbers[i])) {
    // Only 1 -> 2 digit zero padding is supported. Two digits are already
    // correct, and wider padding would need a formatting language.
    const padded = workNumbers.every((value, i) => desiredNumbers[i] === value.padStart(2, '0'));
    if (!padded || !desiredLiteral) return null;
    if (!workNumbers.some((value) => value.length === 1)) return null;

    steps.push({
      find: `${escapeRegex(desiredLiteral)}(\\d)\\b`,
      replace: `${escapeReplacement(desiredLiteral)}0$1`,
      regex: true,
    });
  }

  return steps;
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

/** A stem parsed as literal prefix + digit run + literal suffix. */
interface SequencePart {
  literal: string;
  digits: string;
  suffix: string;
}

function sequencePart(value: string): SequencePart | null {
  const m = /^(.*?)(\d+)(.*)$/.exec(value);
  return m ? { literal: m[1], digits: m[2], suffix: m[3] } : null;
}

/**
 * Feature 34: the names are one literal with a varying number in the middle
 * (`Ep1…Ep12`). Offer a step that rewrites the literal and keeps the number.
 *
 * Returns null unless every example fits AND at least two numbers differ:
 * a sequence of one shape with identical numbers is not a sequence. Padding
 * is only proposed for the 1 -> 2 digit zero-pad the step language can prove.
 */
function detectSequenceRule(examples: SmartRuleRequest[]): ReplaceStep[] | null {
  const parts = examples.map((e) => ({
    work: sequencePart(splitExtension(e.current.trim()).stem),
    want: sequencePart(splitExtension(e.desired.trim()).stem),
  }));
  if (parts.length < 2 || parts.some((p) => !p.work || !p.want)) return null;
  const pairs = parts as Array<{ work: SequencePart; want: SequencePart }>;

  const first = pairs[0].work;
  if (!pairs.every((p) => p.work.literal === first.literal && p.work.suffix === first.suffix)) {
    return null;
  }
  if (new Set(pairs.map((p) => p.work.digits)).size < 2) return null;

  const wantFirst = pairs[0].want;
  if (!pairs.every((p) => p.want.literal === wantFirst.literal && p.want.suffix === wantFirst.suffix)) {
    return null;
  }

  const literalChanged =
    first.literal !== wantFirst.literal || first.suffix !== wantFirst.suffix;
  const sameNumbers = pairs.every((p) => p.work.digits === p.want.digits);

  const steps: ReplaceStep[] = [];
  if (literalChanged) {
    if (!first.literal && !first.suffix) return null; // pure digits: no anchor.
    steps.push({
      find: `^${escapeRegex(first.literal)}(\\d+)${escapeRegex(first.suffix)}$`,
      replace: `${escapeReplacement(wantFirst.literal)}$1${escapeReplacement(wantFirst.suffix)}`,
      regex: true,
    });
  }

  if (!sameNumbers) {
    // Only the 1 -> 2 digit zero-pad is provable with the step language.
    const padded = pairs.every(
      (p) => p.work.digits.length < 2 && p.want.digits === p.work.digits.padStart(2, '0'),
    );
    if (!padded) return null;
    if (!wantFirst.literal || wantFirst.suffix) return null;
    if (literalChanged) {
      // The rewrite above already runs; padding anchors on the NEW literal.
      steps.push({
        find: `${escapeRegex(wantFirst.literal)}(\\d)\\b`,
        replace: `${escapeReplacement(wantFirst.literal)}0$1`,
        regex: true,
      });
    } else {
      steps.push({
        find: `${escapeRegex(first.literal)}(\\d)\\b`,
        replace: `${escapeReplacement(first.literal)}0$1`,
        regex: true,
      });
    }
  }

  if (steps.length === 0) return null;
  return steps;
}

/**
 * Feature 35: a packed date (`20250101`) that should become ISO (`2025-01-01`).
 * One shape only — the examples must show exactly this, digit group by digit
 * group, so the proposed step is a fact about the examples, not a guess.
 */
function detectDateRule(examples: SmartRuleRequest[]): ReplaceStep[] | null {
  const parsed = examples.map((e) => ({
    work: /^(.*?)(\d{4})(\d{2})(\d{2})(.*?)$/.exec(splitExtension(e.current.trim()).stem),
    want: splitExtension(e.desired.trim()).stem,
  }));
  if (parsed.length < 1 || parsed.some((p) => !p.work)) return null;

  const first = parsed[0].work!;
  const literal = first[1];
  const suffix = first[5];
  const steps: ReplaceStep[] = [];
  const proposed: string[] = [];

  for (const p of parsed) {
    const m = p.work!;
    if (m[1] !== literal || m[5] !== suffix) return null;
    const iso = `${m[2]}-${m[3]}-${m[4]}`;
    // Desired = same prefix + ISO date + same suffix, else it is not this shape.
    if (p.want !== `${m[1]}${iso}${m[5]}`) return null;
    proposed.push(`${m[1]}${iso}${m[5]}`);
  }

  // Nothing changes? Not a rule.
  if (parsed.every((p, i) => splitExtension(examples[i].current.trim()).stem === proposed[i])) {
    return null;
  }

  steps.push({
    find: `^${escapeRegex(literal)}(\\d{4})(\\d{2})(\\d{2})${escapeRegex(suffix)}$`,
    replace: `${escapeReplacement(literal)}$1-$2-$3${escapeReplacement(suffix)}`,
    regex: true,
  });
  return steps;
}

/**
 * Checks candidate steps against every example on stems only — exactly how
 * `suggestReplaceSteps` verifies, so both inference paths agree on file and
 * folder semantics. Returns the index of the first failing example.
 */
function verifyStemSteps(examples: SmartRuleRequest[], steps: ReplaceStep[]): number {
  for (let i = 0; i < examples.length; i++) {
    const current = splitExtension(examples[i].current.trim()).stem;
    const desired = splitExtension(examples[i].desired.trim()).stem;
    if (runStemSteps(current, steps) !== desired) return i;
  }
  return -1;
}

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

        let newName: string;

        if (rule.regex) {
          const hit = this.matchName(entry.name, !isDir, rule.regex);

          // Outlier: keep it, mark it, never rename it unattended.
          if (!hit) {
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

          const ext = isDir ? '' : path.extname(entry.name);
          newName = hit.viaStem ? hit.base + ext : hit.base;
        } else {
          // Steps see the full name and split it themselves: text, case and
          // numbering work on the stem, extension steps on the extension.
          const counter = byType ? (isDir ? 'folders' : 'files') : 'single';
          newName = applyReplaceSteps(entry.name, rule.steps ?? [], {
            index: counters[counter],
            directory: isDir,
          });
          counters[counter] += 1;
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

    // Remember the names for the inference preview (feature 38). A cancelled
    // scan never reaches here, so the cache always holds a COMPLETED scan.
    this.lastScanItems = items;
    return items;
  }

  /** Names from the last completed scan, for the inference preview. */
  private static lastScanItems: RenameItem[] = [];

  /**
   * Feature 38: dry-runs a candidate rule over the last scan's names so the
   * user sees match/no-match counts before accepting an inferred rule.
   *
   * Read only: no disk access, no journal. Numbering steps use per-type
   * counters, the same convention the scan uses for per-type rules.
   */
  static previewInference(spec: RuleSpec | undefined): InferPreviewResult {
    const empty = { total: 0, matched: 0, unchanged: 0, samples: [] };

    let compiled: CompiledRule | null;
    try {
      compiled = this.compileRule(spec, 'Rule');
    } catch (err) {
      return { ...empty, error: (err as Error).message };
    }
    if (!compiled) return { ...empty, error: 'The rule is empty.' };

    const items = this.lastScanItems;
    const counters = { file: 0, directory: 0 };
    let matched = 0;
    let unchanged = 0;
    const samples: Array<{ oldName: string; newName: string }> = [];

    for (const item of items) {
      let newName: string | null = null;

      if (compiled.regex) {
        const hit = this.matchName(item.oldName, item.type === 'file', compiled.regex);
        if (hit) {
          const ext = item.type === 'file' ? path.extname(item.oldName) : '';
          newName = hit.viaStem ? hit.base + ext : hit.base;
        }
      } else {
        const index = counters[item.type];
        counters[item.type] += 1;
        newName = applyReplaceSteps(item.oldName, compiled.steps ?? [], {
          index,
          directory: item.type === 'directory',
        });
      }

      if (newName && newName !== item.oldName) {
        matched += 1;
        if (samples.length < 8) samples.push({ oldName: item.oldName, newName });
      } else if (newName) {
        unchanged += 1;
      }
    }

    return { total: items.length, matched, unchanged, samples };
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

    const currentStem = splitExtension(current).stem;
    const desiredStem = splitExtension(desired).stem;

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
      current: splitExtension(e.current).stem,
      desired: splitExtension(e.desired).stem,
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
   * Works out a rule from examples, and says why when it cannot.
   *
   * The distinction matters: "add more examples" is useless advice when the
   * examples already show a rewrite that a single `base` group cannot express.
   */
  static inferRule(
    examples: SmartRuleRequest[],
    mode: 'pattern' | 'replace',
    relaxed = false,
  ): InferResult {
    const valid = (examples ?? []).filter(
      (example) => example?.current?.trim() && example?.desired?.trim(),
    );

    if (valid.length === 0) {
      return { ok: false, reason: 'need-more', message: 'Type at least one example first.' };
    }

    if (mode === 'replace') {
      if (valid.length < 2) {
        return {
          ok: false,
          reason: 'need-more',
          message: 'Add a second example so the app can tell constant text from per-file text.',
        };
      }

      const steps = this.suggestReplaceSteps(valid);
      if (steps) {
        return {
          ok: true,
          rule: { kind: 'replace', steps },
          note: 'Generated from your examples. Check the steps and the preview before applying.',
          confidence: this.inferConfidence(valid.length, false),
        };
      }

      // Relaxed retry: sequence and date shapes join the search.
      if (relaxed) {
        const loose = this.inferLooseSteps(valid);
        if (loose) {
          return {
            ok: true,
            rule: { kind: 'replace', steps: loose },
            note: 'Found with relaxed matching (sequence/date detection). Check the steps and the preview before applying.',
            confidence: this.inferConfidence(valid.length, true),
          };
        }
      }

      return {
        ok: false,
        reason: 'cannot-express',
        message:
          'These examples do not share one sequence of find → replace steps. Add the steps by hand — the preview shows every name before anything moves.',
        conflict: this.findReplaceConflict(valid),
      };
    }

    const pattern =
      valid.length === 1
        ? this.generateSmartRule(valid[0])
        : this.generateSmartRuleFromExamples(valid);

    if (pattern) {
      return {
        ok: true,
        rule: { kind: 'pattern', pattern },
        confidence: this.inferConfidence(valid.length, false),
      };
    }

    // Relaxed retry: the names may be a numbered sequence or a packed date,
    // which one keep-a-part pattern can never express. The answer is then a
    // Replace rule; the caller switches the editor to Replace to show it.
    if (relaxed && valid.length >= 2) {
      const loose = this.inferLooseSteps(valid);
      if (loose) {
        return {
          ok: true,
          rule: { kind: 'replace', steps: loose },
          note: 'This is a sequence/date shape, so it became a Replace rule. Check the steps and the preview before applying.',
          confidence: this.inferConfidence(valid.length, true),
        };
      }
    }

    if (valid.some((example) => !this.isAffixOnly(example))) {
      return {
        ok: false,
        reason: 'cannot-express',
        message:
          'These examples rewrite text inside the name, not just a prefix or suffix. One keep-a-part pattern cannot express that — switch to Replace and list the changes.',
        conflict: this.findPatternConflict(valid),
      };
    }

    if (valid.length === 1) {
      return {
        ok: false,
        reason: 'need-more',
        message:
          'That example can be explained more than one way. Add a second and third so the app can pin the rule down.',
      };
    }

    return {
      ok: false,
      reason: 'cannot-express',
      message:
        'No single prefix/suffix rule fits all these examples. Use Replace to describe the changes step by step.',
      conflict: this.findPatternConflict(valid),
    };
  }

  /**
   * Relaxed inference: sequence detection, then date detection. Both verify
   * every example on stems before they are returned, so "relaxed" widens the
   * search space, never the correctness bar.
   */
  private static inferLooseSteps(examples: SmartRuleRequest[]): ReplaceStep[] | null {
    for (const detect of [detectSequenceRule, detectDateRule]) {
      const steps = detect(examples);
      if (steps && verifyStemSteps(examples, steps) === -1) return steps;
    }
    return null;
  }

  /**
   * Feature 37: evidence strength. The rule already reproduces every example
   * (that is a hard requirement, not part of the score), so confidence says
   * how much evidence backs the shape: one example underdetermines any rule,
   * three or more rarely do. A relaxed success drops one level because the
   * shape needed a looser search to be found.
   */
  private static inferConfidence(examples: number, relaxed: boolean): InferConfidence {
    const base = examples <= 1 ? 0.4 : examples === 2 ? 0.7 : 0.9;
    const score = relaxed ? Math.round(base * 0.8 * 100) / 100 : base;
    const level: InferConfidence['level'] =
      score >= 0.9 ? 'high' : score >= 0.6 ? 'medium' : 'low';
    return { score, examples, level };
  }

  /**
   * Feature 33: the first example that breaks the pattern, found by growing
   * the example set until the rule disappears. Pinpoints the typo'd example
   * instead of leaving the user to guess which one is off.
   */
  private static findPatternConflict(valid: SmartRuleRequest[]): InferConflict | undefined {
    if (valid.length < 2) return undefined;
    for (let k = 2; k <= valid.length; k++) {
      if (!this.generateSmartRuleFromExamples(valid.slice(0, k))) {
        const previous = valid.slice(0, k - 1);
        if (!this.generateSmartRuleFromExamples(previous) && k > 2) continue;
        const a = valid[k - 1];
        const b = valid[k - 2];
        return {
          current: a.current,
          desired: a.desired,
          otherCurrent: b.current,
          otherDesired: b.desired,
          why: `Example ${k} cannot share one prefix/suffix rule with the earlier examples. Check it for a typo.`,
        };
      }
    }
    return undefined;
  }

  /** Feature 33, Replace flavour: same growing-set idea with step inference. */
  private static findReplaceConflict(valid: SmartRuleRequest[]): InferConflict | undefined {
    if (valid.length < 3) return undefined;
    for (let k = 3; k <= valid.length; k++) {
      if (!this.suggestReplaceSteps(valid.slice(0, k))) {
        const a = valid[k - 1];
        const b = valid[k - 2];
        return {
          current: a.current,
          desired: a.desired,
          otherCurrent: b.current,
          otherDesired: b.desired,
          why: `Example ${k} cannot share the steps the earlier examples agree on. Check it for a typo.`,
        };
      }
    }
    return undefined;
  }

  /** True when the desired name is a contiguous piece of the current name. */
  private static isAffixOnly(example: SmartRuleRequest): boolean {
    const current = splitExtension(example.current.trim()).stem;
    const desired = splitExtension(example.desired.trim()).stem;
    return !!current && !!desired && current.includes(desired);
  }

  /**
   * Best-effort Replace rule from examples.
   *
   * Returns null unless the steps reproduce every example exactly. It also
   * refuses a single example: with one name, constant text and per-file text
   * are indistinguishable, and a literal step would look like a rule while
   * matching only that file.
   */
  private static suggestReplaceSteps(examples: SmartRuleRequest[]): ReplaceStep[] | null {
    const pairs = examples
      .filter((example) => example?.current?.trim() && example?.desired?.trim())
      .map((example) => ({
        current: splitExtension(example.current.trim()).stem,
        desired: splitExtension(example.desired.trim()).stem,
      }));

    if (pairs.length < 2) return null;
    if (pairs.some((pair) => !pair.current || !pair.desired)) return null;
    if (pairs.every((pair) => pair.current === pair.desired)) return null;

    // A prefix is only safe to remove when what remains starts like the
    // desired name. This is what stops the shared "…Ep" prefix from being
    // eaten along with the downloader tag.
    const anchor = firstWord(pairs[0].desired);
    if (!anchor) return null;
    if (!pairs.every((pair) => pair.desired.startsWith(anchor))) return null;

    const shared = commonPrefix(pairs.map((pair) => pair.current));
    const prefixLengths = Array.from({ length: shared.length }, (_, i) => i + 1)
      .filter((length) =>
        pairs.every((pair) => {
          const rest = pair.current.slice(length);
          return rest.startsWith(anchor) && !pair.desired.includes(pair.current.slice(0, length));
        }),
      )
      .sort((a, b) => b - a);

    for (const prefixLength of [...prefixLengths, 0]) {
      const afterPrefix = pairs.map((pair) => pair.current.slice(prefixLength));
      const sharedEnd = commonSuffix(afterPrefix);

      const suffixLengths = Array.from({ length: sharedEnd.length }, (_, i) => i + 1)
        .filter((length) =>
          pairs.every((pair, i) => !pair.desired.includes(afterPrefix[i].slice(-length))),
        )
        .sort((a, b) => b - a);

      for (const suffixLength of [...suffixLengths, 0]) {
        const work = afterPrefix.map((value) => value.slice(0, value.length - suffixLength));
        const desired = pairs.map((pair) => pair.desired);
        if (work.some((value, i) => !value || !desired[i])) continue;

        const middle = learnMiddle(work, desired);
        if (!middle) continue;

        const steps: ReplaceStep[] = [];
        if (prefixLength > 0) {
          steps.push({
            find: `^${escapeRegex(pairs[0].current.slice(0, prefixLength))}`,
            replace: '',
            regex: true,
          });
        }
        if (suffixLength > 0) {
          steps.push({
            find: `${escapeRegex(afterPrefix[0].slice(-suffixLength))}$`,
            replace: '',
            regex: true,
          });
        }
        steps.push(...middle);
        if (steps.length === 0) continue;

        if (pairs.every((pair) => runStemSteps(pair.current, steps) === pair.desired)) {
          return steps;
        }
      }
    }

    return null;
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
