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
  error?: string;
}

export interface SmartRuleRequest {
  current: string;
  desired: string;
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
  pattern?: string;
  scope: ItemScope;
  /**
   * 1-based level below the root at which renaming starts (or is confined to,
   * with `depthMode: 'only'`). Omit to consider every level.
   */
  depthLevel?: number;
  /** Defaults to 'from'. */
  depthMode?: DepthMode;
}

export interface ScanResult {
  rootPath: string;
  items: RenameItem[];
  /** Rows the shared batch rule flags as collisions (duplicates or another row's current name). */
  collisions: RenameItem[];
  /** Targets that already exist on disk and are not being renamed away. */
  existing: RenameItem[];
  error?: string;
}

export interface ApplyRequest {
  rootPath: string;
  items: RenameItem[];
  verificationLevel: VerificationLevel;
}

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
}

export interface RevertRequest {
  logPath: string;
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
  generateRule(request: SmartRuleRequest): Promise<string | null>;
  generateRuleFromExamples(examples: SmartRuleRequest[]): Promise<string | null>;
  apply(request: ApplyRequest): Promise<RenameResult>;
  /** Old paths whose edited target already exists on disk. */
  checkTargets(request: TargetCheckRequest): Promise<string[]>;
  /**
   * Subscribes to apply progress. Returns an unsubscribe function.
   * Progress is throttled in main; the final event always arrives.
   */
  onApplyProgress(handler: (progress: ApplyProgress) => void): () => void;
  listRuns(rootPath: string): Promise<RunInfo[]>;
  /** Rows of one journal, for previewing a revert before running it. */
  readRun(request: RevertRequest): Promise<RenameItem[]>;
  revert(request: RevertRequest): Promise<RenameResult>;
  revealPath(targetPath: string): Promise<void>;
}
