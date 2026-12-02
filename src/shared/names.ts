/**
 * Name and batch policy, shared by main and the renderer.
 *
 * Main is the data-safety backstop, but the preview must not claim a row is
 * ready when `fs:apply` will refuse the batch. Keeping the rule here means the
 * two sides cannot drift.
 */
import type { RenameItem } from './types';

/** Characters Windows forbids in a file or folder name. */
const ILLEGAL_NAME = /[<>:"/\\|?*\u0000-\u001F]/;

/**
 * Longest full path Windows accepts without the long-path opt-in, including
 * the terminating null. A target at 260 characters or more is rejected by the
 * filesystem mid-run, so it must be caught before the first rename.
 */
export const WINDOWS_PATH_LIMIT = 260;

/** Names Windows reserves and cannot create. */
const RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

/** The stem Windows checks against reserved device names. */
function stemOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(0, dot) : name;
}

/** Why a typed name cannot exist on Windows, or null when it can. */
export function describeNameProblem(name: string): string | null {
  if (!name || !name.trim()) return 'Name is empty';
  if (name === '.' || name === '..') return 'Invalid name';
  if (ILLEGAL_NAME.test(name)) return 'Contains characters Windows forbids';
  if (/[. ]$/.test(name)) return 'Windows trims trailing dots and spaces';
  if (RESERVED_NAMES.has(stemOf(name).toUpperCase())) return 'Reserved by Windows';
  return null;
}

/**
 * The full path a rename lands on.
 *
 * Uses string operations rather than `node:path` so the renderer can run the
 * same rule. Both sides are Windows-only.
 */
export function targetPath(oldPath: string, newName: string): string {
  const cut = Math.max(oldPath.lastIndexOf('\\'), oldPath.lastIndexOf('/'));
  const parent = cut >= 0 ? oldPath.slice(0, cut) : '';
  return parent ? `${parent}\\${newName}` : newName;
}

/** The full path a rename lands on, lowercased for comparison. */
export function targetKey(oldPath: string, newName: string): string {
  return targetPath(oldPath, newName).toLowerCase();
}

/** The prefix of the path-length error, so scan rows and the preview notice agree. */
export const PATH_PROBLEM_PREFIX = 'Full path would be';

/** Why a target path is too long for Windows, or null when it fits. */
export function describePathProblem(oldPath: string, newName: string): string | null {
  const full = targetPath(oldPath, newName);
  if (full.length < WINDOWS_PATH_LIMIT) return null;
  return `${PATH_PROBLEM_PREFIX} ${full.length} characters; Windows allows ${WINDOWS_PATH_LIMIT - 1}. Shorten the name or move the folder closer to the drive root.`;
}

/** True when a row's error is the path-length problem rather than a bad name. */
export function isPathProblem(error: string | undefined): boolean {
  return typeof error === 'string' && error.startsWith(PATH_PROBLEM_PREFIX);
}

/**
 * Everything wrong with a target that does not depend on the rest of the
 * batch: the name itself, then the full path it lands on.
 */
export function describeTargetProblem(oldPath: string, newName: string): string | null {
  return describeNameProblem(newName) ?? describePathProblem(oldPath, newName);
}

export type BatchProblemKind =
  | 'invalid-name'
  | 'path-too-long'
  | 'duplicate-target'
  | 'target-is-source';

export interface BatchProblem {
  oldPath: string;
  kind: BatchProblemKind;
  detail: string;
}

/**
 * Everything that would make `apply` refuse a batch, computed from the rows
 * themselves.
 *
 * Only rows that will actually run (`PENDING` + matched) participate. A target
 * that is another row's current path is a conflict because the executor cannot
 * honour the chain. Duplicate targets flag *both* rows: neither is safe to
 * leave ticked while the other is present.
 */
export function checkBatch(items: readonly RenameItem[]): BatchProblem[] {
  const pending = items.filter((item) => item.status === 'PENDING' && item.matched);
  const problems: BatchProblem[] = [];
  const byTarget = new Map<string, RenameItem[]>();
  const sources = new Map<string, RenameItem>();

  for (const item of pending) {
    sources.set(item.oldPath.toLowerCase(), item);
    const key = targetKey(item.oldPath, item.newName);
    const group = byTarget.get(key);
    if (group) group.push(item);
    else byTarget.set(key, [item]);
  }

  for (const item of pending) {
    const key = targetKey(item.oldPath, item.newName);

    const nameProblem = describeNameProblem(item.newName);
    if (nameProblem) {
      problems.push({
        oldPath: item.oldPath,
        kind: 'invalid-name',
        detail: `"${item.newName}" cannot be used: ${nameProblem}`,
      });
    } else {
      const pathProblem = describePathProblem(item.oldPath, item.newName);
      if (pathProblem) {
        problems.push({
          oldPath: item.oldPath,
          kind: 'path-too-long',
          detail: `"${item.newName}" cannot be used: ${pathProblem}`,
        });
      }
    }

    if ((byTarget.get(key)?.length ?? 0) > 1) {
      problems.push({
        oldPath: item.oldPath,
        kind: 'duplicate-target',
        detail: `Two rows would both be renamed to "${item.newName}". Change one of them first.`,
      });
    }

    if (key !== item.oldPath.toLowerCase() && sources.has(key)) {
      problems.push({
        oldPath: item.oldPath,
        kind: 'target-is-source',
        detail: `"${item.newName}" is another row's current name, so the rename would collide. Change one of them first.`,
      });
    }
  }

  return problems;
}
