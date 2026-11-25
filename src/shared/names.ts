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
 * The full path a rename lands on, lowercased.
 *
 * Uses string operations rather than `node:path` so the renderer can run the
 * same rule. Both sides are Windows-only.
 */
export function targetKey(oldPath: string, newName: string): string {
  const cut = Math.max(oldPath.lastIndexOf('\\'), oldPath.lastIndexOf('/'));
  const parent = cut >= 0 ? oldPath.slice(0, cut) : '';
  return `${parent}\\${newName}`.toLowerCase();
}

export type BatchProblemKind = 'invalid-name' | 'duplicate-target' | 'target-is-source';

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
