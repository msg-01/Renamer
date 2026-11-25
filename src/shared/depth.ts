import type { DepthMode } from './types';

/** Highest level the depth stepper will offer. */
export const MAX_LEVEL = 12;

/**
 * True when a 1-based level below the scan root falls inside the rename window.
 *
 * This is the single definition of the rule. The engine uses it to bound
 * candidacy, and the interface uses it to bound what it offers, so the two can
 * never disagree about which ancestors are rename targets.
 *
 * A missing or non-positive `depthLevel` means "no window": every level is
 * admitted. That makes a bad value fail open (show more) rather than fail
 * closed (silently hide the work).
 */
export function withinDepth(
  level: number,
  depthLevel?: number,
  depthMode?: DepthMode,
): boolean {
  if (!Number.isFinite(depthLevel) || (depthLevel as number) < 1) return true;
  const limit = Math.floor(depthLevel as number);
  return depthMode === 'only' ? level === limit : level >= limit;
}

/**
 * The level where most pattern matches sit, or null when there is no clear
 * winner.
 *
 * Ties return null on purpose. Guessing between two equally populated levels
 * would silently hide half the work, so the caller keeps its current window and
 * asks the user instead.
 */
export function dominantDepth(counts: ReadonlyMap<number, number>): number | null {
  let best: number | null = null;
  let bestCount = 0;
  let tied = false;

  for (const [level, count] of counts) {
    if (count <= 0) continue;
    if (count > bestCount) {
      best = level;
      bestCount = count;
      tied = false;
    } else if (count === bestCount) {
      tied = true;
    }
  }

  return tied ? null : best;
}

/** Count pattern matches per 1-based level, for depth auto-detection. */
export function depthCounts(
  items: ReadonlyArray<{ depth: number; matched: boolean }>,
): Map<number, number> {
  const counts = new Map<number, number>();
  for (const item of items) {
    if (!item.matched) continue;
    counts.set(item.depth, (counts.get(item.depth) ?? 0) + 1);
  }
  return counts;
}
