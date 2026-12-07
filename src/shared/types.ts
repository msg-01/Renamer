import type { AppSettings, SavedRule } from './settings';

export type RenameStatus = 'PENDING' | 'OK' | 'SKIPPED' | 'FAILED';
export type ItemType = 'file' | 'directory';

/**
 * What kinds of items a scan should consider for renaming.
 * - 'files'   : files only (directories are still traversed, but never renamed)
 * - 'folders' : directories only (files are ignored entirely)
 * - 'both'    : files and directories
 */
export type ItemScope = 'files' | 'folders' | 'both';

/**
 * How hard the app works to prove a run did no harm.
 * - 'standard'     : rename, write the journal. Fast.
 * - 'verification' : also confirm every target exists with the same size.
 * - 'deep'         : also MD5 every file before and after. Slow, highest trust.
 */
export type VerificationLevel = 'standard' | 'verification' | 'deep';

export interface RenameItem {
  oldPath: string;
  oldName: string;
  newName: string;
  type: ItemType;
  status: RenameStatus;
  /**
   * 1-based level below the scan root. The root itself is level 0 and is never
   * a candidate. Items read back from a journal carry 0 because the journal
   * does not record the scan root.
   */
  depth: number;
  /**
   * False when the pattern did not match this item.
   *
   * Outliers are deliberately kept in the result (never silently dropped) so
   * the UI can surface them: Bucket mode lists them under "Needs Attention",
   * Inline mode highlights them red in the main table. They are never renamed
   * unless the user edits them.
   */
  matched: boolean;
  error?: string;
}

export interface VerificationReport {
  level: VerificationLevel;
  checked: number;
  problems: string[];
  ok: boolean;
}

export interface RenameResult {
  success: boolean;
  renamedCount: number;
  failedCount: number;
  skippedCount: number;
  logPath?: string;
  undoPath?: string;
  verification?: VerificationReport;
  /** True when nothing was written: the counts describe what would happen. */
  simulated?: boolean;
  error?: string;
}

export interface SmartRuleRequest {
  current: string;
  desired: string;
}

/** One find → replace step. `kind` is absent on rules saved before kinds existed. */
export interface ReplaceTextStep {
  kind?: 'replace';
  find: string;
  /** Empty means "remove the match". `$1`… are honoured when `regex` is true. */
  replace: string;
  /** When true, `find` is a regular expression; otherwise it is literal text. */
  regex: boolean;
  /** A disabled step stays in the editor but does not run. */
  disabled?: boolean;
}

/**
 * Inserts the item's position in scan order as a zero-padded counter.
 *
 * Numbering is the one step that needs more than the name: the engine passes
 * the item's 0-based position among the items the rule runs on.
 */
export interface NumberingStep {
  kind: 'number';
  /** Put the counter before or after the name. */
  at: 'start' | 'end';
  /** Digits; numbers are zero-padded to this width. */
  padding: number;
  /** The number given to the first item in scan order. */
  start: number;
  /** Text between the counter and the name. */
  separator: string;
  /** A disabled step stays in the editor but does not run. */
  disabled?: boolean;
}

/** How a case step rewrites the text it matches. */
export type CaseMode = 'upper' | 'lower' | 'title';

/**
 * Rewrites the case of every match instead of replacing it.
 *
 * A blank `find` (with `regex` off) transforms the whole name, which is the
 * common "normalize these messy names" case.
 */
export interface CaseStep {
  kind: 'case';
  find: string;
  regex: boolean;
  mode: CaseMode;
  /** A disabled step stays in the editor but does not run. */
  disabled?: boolean;
}

/**
 * Rewrites the file's extension and nothing else.
 *
 * `from` and `to` are typed with or without the leading dot. A blank `from`
 * matches every file; a blank `to` removes the extension. Folders are never
 * touched by this step.
 */
export interface ExtensionStep {
  kind: 'extension';
  from: string;
  to: string;
  /** A disabled step stays in the editor but does not run. */
  disabled?: boolean;
}

/**
 * Trims the ends of a name and collapses every run of whitespace to one
 * space. Names copied from a web page often carry both.
 */
export interface WhitespaceStep {
  kind: 'whitespace';
  /** A disabled step stays in the editor but does not run. */
  disabled?: boolean;
}

/**
 * Removes a set of characters from the name. Every character listed in
 * `characters` is removed wherever it appears; `replace` says what to put in
 * its place (empty means nothing). The set is literal: `.*` removes dots and
 * stars, it is not a regex.
 */
export interface StripStep {
  kind: 'strip';
  characters: string;
  replace: string;
  /** A disabled step stays in the editor but does not run. */
  disabled?: boolean;
}

/**
 * Inserts text into the name: before it, after it, or after a character
 * count. Positions beyond the name append, so the step never drops text.
 */
export interface InsertStep {
  kind: 'insert';
  text: string;
  at: 'start' | 'end' | 'after';
  /** Characters to keep before the text; only used when `at` is 'after'. */
  position: number;
  /** A disabled step stays in the editor but does not run. */
  disabled?: boolean;
}

export type ReplaceStep =
  | ReplaceTextStep
  | NumberingStep
  | CaseStep
  | ExtensionStep
  | WhitespaceStep
  | StripStep
  | InsertStep;

/**
 * A rule the engine can run.
 *
 * - `pattern` : one regex with a named `base` group; that group becomes the
 *   new name (files keep their extension).
 * - `replace` : ordered find → replace steps. For files they run on the name
 *   without its extension, and the extension is kept.
 */
export type RuleSpec =
  | { kind: 'pattern'; pattern: string }
  | { kind: 'replace'; steps: ReplaceStep[] };

/** Per-type rules, used when files and folders follow different conventions. */
export interface TypeRules {
  files?: RuleSpec;
  folders?: RuleSpec;
}

/** Which rule slot a rule belongs to (not the same as `ItemType`). */
export type RuleType = 'files' | 'folders';

export interface InferRequest {
  examples: SmartRuleRequest[];
  /** Which rule language to try. */
  mode: 'pattern' | 'replace';
  /**
   * Retry with looser constraints: sequence and date shapes join the search.
   * The plain pass stays strict; relaxation is an explicit second try.
   */
  relaxed?: boolean;
}

/**
 * When inference fails, the first pair of examples that cannot be reconciled.
 * Showing the disagreement beats making the user guess which example is off.
 */
export interface InferConflict {
  /** The example inference was processing when the rule stopped fitting. */
  current: string;
  desired: string;
  /**
   * An earlier example this one PROVENLY cannot share a rule with. Omitted
   * when no pair is demonstrably incompatible — the report then says only
   * where inference first failed, without blaming a pair it has not proven.
   */
  otherCurrent?: string;
  otherDesired?: string;
  /** Plain-language reason, matching which fields are present. */
  why: string;
}

/**
 * How strongly the examples support the inferred rule.
 *
 * `score` is 1 only when every example is reproduced AND the shape is not
 * underdetermined; a rule built from one example can never be `high`.
 */
export interface InferConfidence {
  /** 0–1. */
  score: number;
  /** Examples that back the rule. */
  examples: number;
  level: 'high' | 'medium' | 'low';
}

/**
 * What the engine could make of a set of examples.
 *
 * `reason` distinguishes "I need more evidence" from "this rule language
 * cannot express what you asked for". The two need different advice, and the
 * old single `ambiguous` flag could not tell them apart.
 */
export type InferResult =
  | { ok: true; rule: RuleSpec; note?: string; confidence?: InferConfidence }
  | {
      ok: false;
      reason: 'need-more' | 'cannot-express';
      message: string;
      conflict?: InferConflict;
    };

/** Feature 38: dry-run a candidate rule over the last scan's names. */
export interface InferPreviewRequest {
  rule: RuleSpec;
  /**
   * The root the preview is about. Main previews only when its snapshot for
   * this sender was completed against the same root — never another window's
   * or another folder's names.
   */
  rootPath: string;
  /**
   * Which type the candidate belongs to. Per-type inference edits one slot,
   * so the preview must not "rename" the other type's items.
   */
  itemType?: ItemType;
}

export interface InferPreviewSample {
  oldName: string;
  newName: string;
}

export interface InferPreviewResult {
  /** In-scope items the last scan returned. */
  total: number;
  /** Items the rule would rename. */
  matched: number;
  /** Items the rule matches but leaves unchanged. */
  unchanged: number;
  /** Up to 8 example renames, for a quick eyeball check. */
  samples: InferPreviewSample[];
  /** Set when the rule itself is unusable; counts are then all zero. */
  error?: string;
}

/**
 * How a scan's depth window is interpreted.
 * - 'from' : rename at level N and every level below it
 * - 'only' : rename exactly level N, leaving deeper items alone
 *
 * Levels are 1-based below the scan root: level 1 is the root's direct
 * children. The root itself is never a rename candidate.
 */
export type DepthMode = 'from' | 'only';

/**
 * Where the interface's current level came from.
 *
 * `unclear` means the scan had matches but no dominant level (a tie), so the
 * window failed open at level 1 and the user must choose. It is deliberately
 * distinct from `manual`: nobody set it by hand.
 */
export type DepthSource = 'auto' | 'scan' | 'example' | 'manual' | 'unclear';

export interface ScanRequest {
  rootPath: string;
  /** One Pattern rule for every in-scope item. Ignored when `rules` is given. */
  pattern?: string;
  /**
   * Per-type rules. When present, a type with no usable rule is left alone
   * entirely (and reported in `ScanResult.ruleGaps`) instead of being listed
   * as an outlier. That is what makes "Both" usable with one type unruled.
   */
  rules?: TypeRules;
  scope: ItemScope;
  /**
   * 1-based level below the root at which renaming starts (or is confined to,
   * with `depthMode: 'only'`). Omit to consider every level.
   */
  depthLevel?: number;
  /** Defaults to 'from'. */
  depthMode?: DepthMode;
  /**
   * Caller-chosen id for cancellation. A scan replaces the previous one with
   * the same id space: `cancelScan(id)` stops the traversal mid-tree.
   */
  scanId?: number;
}

export interface ScanResult {
  rootPath: string;
  /**
   * Every root the preview covers, in queue order. A single-root scan has
   * exactly one entry; the multi-root queue merges one scan per root.
   */
  roots?: string[];
  items: RenameItem[];
  /** Rows the shared batch rule flags as collisions (duplicates or another row's current name). */
  collisions: RenameItem[];
  /** Targets that already exist on disk and are not being renamed away. */
  existing: RenameItem[];
  /**
   * In-scope types that had no rule, so the scan offered none of them. The
   * interface says so; it must never look like those items vanished.
   */
  ruleGaps?: RuleType[];
  /**
   * Feature 17: how well each saved preset fits the names just scanned.
   * Main evaluates the presets with the same engine the scan used, so a
   * suggestion can never claim a match the rule would not make.
   */
  presetSuggestions?: PresetSuggestion[];
  error?: string;
  /**
   * True when the scan was stopped before it finished. The preview keeps
   * whatever it showed before; a cancelled scan never paints a half-tree.
   */
  cancelled?: boolean;
}

/** Feature 17: one preset's fit against the scanned names. */
export interface PresetSuggestion {
  presetId: string;
  /** In-scope names the preset's rule matches. */
  matched: number;
  /** In-scope names the preset's rule was tried on. */
  total: number;
}

export interface ApplyRequest {
  rootPath: string;
  items: RenameItem[];
  verificationLevel: VerificationLevel;
  /**
   * Run every check and every per-item step of apply, but skip the actual
   * rename and all journal writes. The result reports what would happen.
   */
  dryRun?: boolean;
  /**
   * Feature 62: the scan recipe behind this run. When present and the run
   * writes a journal, main stores it beside the journal so History can
   * re-apply the same rule to the same folder later.
   */
  recipe?: RunRecipeInput;
}

/**
 * The scan parameters a run was made under, persisted with its journal.
 * `rootPath` is the folder the scan covered — the journal's own folder may be
 * a subfolder of it, so it is recorded rather than derived.
 */
export interface RunRecipe {
  version: 1;
  rootPath: string;
  scope: ItemScope;
  depthLevel: number;
  depthMode: DepthMode;
  rule: SavedRule;
}

/** What the renderer sends with an apply; main sanitizes before storing. */
export type RunRecipeInput = Omit<RunRecipe, 'version' | 'rootPath'>;

/**
 * Re-checks target existence after a name is edited in the preview.
 *
 * The scan's `existing` list is a disk snapshot; once a row's target name
 * changes, only main can say whether the new target is free. This is a read,
 * but the paths are still confined to a folder the user opened this session.
 */
export interface TargetCheckRequest {
  rootPath: string;
  items: Array<{ oldPath: string; newName: string }>;
}

/** One past run, read back from the CSV journals. */
export interface RunInfo {
  logPath: string;
  undoPath?: string;
  /** ISO timestamp taken from the journal rows. */
  timestamp: string;
  renamedCount: number;
  failedCount: number;
  /**
   * Rows the run planned but never confirmed - a crash between the intent
   * journal and the final one. They are still recoverable, so the UI must not
   * hide the run just because nothing was confirmed.
   */
  pendingCount: number;
  itemCount: number;
  /** The scan root the run happened in (the journal's grandparent folder). */
  rootPath: string;
  /**
   * Feature 62: the rule and scope the run was made under, when the run was
   * written by a version that stores it. Absent on older journals, which
   * cannot be re-applied — the rule is simply not known.
   */
  recipe?: RunRecipe;
}

export interface RevertRequest {
  logPath: string;
  /**
   * Journal keys (the original `oldPath` of each row) to revert. Omitted means
   * the whole run. A key that is not in this journal is ignored.
   */
  only?: string[];
}

/** One row of a revert preview: where the item is now and where it would go. */
export interface RevertPlanRow {
  /** The journal's original `oldPath`; stable across ancestor moves. */
  key: string;
  /** The path the item occupies now, after ancestors were renamed too. */
  currentPath: string;
  /** The name the item would be restored to. */
  restoreName: string;
  type: ItemType;
  /** OK was confirmed by the run; PENDING was interrupted mid-run. */
  status: 'OK' | 'PENDING';
  /** Why this row cannot be reverted, when it cannot. */
  blocked?: string;
}

export interface RevertPlan {
  logPath: string;
  rows: RevertPlanRow[];
  /** PENDING rows that are no longer on disk, so they cannot be recovered. */
  missing: number;
}

/** Live progress for a running apply, streamed over the bridge. */
export interface ApplyProgress {
  /** Items finished so far. */
  done: number;
  /** Items this run will touch. */
  total: number;
  /** The item just processed, so the UI can say what it is doing. */
  current: string;
}

/**
 * The complete surface the renderer is allowed to touch. Everything else -
 * Node, Electron, the filesystem - stays in the main process.
 */
export interface RenamerApi {
  getAppVersion(): Promise<string>;
  pickFolder(): Promise<string | null>;
  scan(request: ScanRequest): Promise<ScanResult>;
  /** Stops the scan with this id mid-tree. Fire-and-forget. */
  cancelScan(scanId: number): void;
  generateRule(request: SmartRuleRequest): Promise<string | null>;
  generateRuleFromExamples(examples: SmartRuleRequest[]): Promise<string | null>;
  /**
   * Works out a rule (Pattern or Replace) from examples, and explains why it
   * cannot when it cannot. Never returns a rule that fails its own examples.
   */
  inferRule(request: InferRequest): Promise<InferResult>;
  /**
   * Dry-runs a candidate rule over the names the last scan returned: how many
   * it would rename, how many it would leave alone, and a few samples. Read
   * only — nothing touches the disk and no journal is written.
   */
  previewInference(request: InferPreviewRequest): Promise<InferPreviewResult>;
  apply(request: ApplyRequest): Promise<RenameResult>;
  /** Old paths whose edited target already exists on disk. */
  checkTargets(request: TargetCheckRequest): Promise<string[]>;
  /**
   * Subscribes to apply progress. Returns an unsubscribe function.
   * Progress is throttled in main; the final event always arrives.
   */
  onApplyProgress(handler: (progress: ApplyProgress) => void): () => void;
  listRuns(rootPath: string): Promise<RunInfo[]>;
  /**
   * What a revert would do, resolved against the current disk state: the path
   * each item occupies now and the name it would be restored to.
   */
  previewRevert(request: RevertRequest): Promise<RevertPlan>;
  revert(request: RevertRequest): Promise<RenameResult>;
  revealPath(targetPath: string): Promise<void>;
  /**
   * Feature 66: resolves a dropped File to its on-disk path. Must run in the
   * preload (`webUtils` is not reachable from a sandboxed renderer), so the
   * bridge carries the File object itself.
   */
  pathForFile(file: File): string;
  /** True when the path exists and is a directory. Read only. */
  isFolder(targetPath: string): Promise<boolean>;
  /**
   * Reads the persisted settings. Never rejects: a missing or corrupt file
   * yields defaults, and an unreadable document is kept beside the settings
   * file for inspection rather than being overwritten.
   */
  loadSettings(): Promise<AppSettings>;
  /**
   * Sanitizes and writes settings atomically. Resolves with exactly what was
   * stored, so the renderer can adopt the normalized shape.
   */
  saveSettings(settings: AppSettings): Promise<AppSettings>;
}
