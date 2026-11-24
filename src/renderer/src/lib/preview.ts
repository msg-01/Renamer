import type { DepthMode, RenameItem } from '../../../shared/types';
import { withinDepth } from '../../../shared/depth';

/** Rendering 70k DOM rows would freeze the window; every view is capped. */
export const MAX_ROWS = 400;

export type BoxState = 'on' | 'off' | 'part';

export interface TreeNode {
  /** Absolute path at the current name. Unique per node. */
  key: string;
  /** Current segment, e.g. `Chapter 1_bb5ec6`. */
  name: string;
  /** Present when this node is a rename candidate. */
  item: RenameItem | null;
  children: TreeNode[];
  /** 1-based below the scan root. */
  depth: number;
}

export interface TreeStats {
  /** Selectable targets under (and including) this node. */
  total: number;
  /** How many of them are ticked. */
  on: number;
}

export interface TreeRow {
  node: TreeNode;
  /** Ancestors from the top level down to and including the node. */
  chain: TreeNode[];
}

export function matchesFilter(item: RenameItem, needle: string): boolean {
  if (!needle) return true;
  const haystack = `${item.oldName}\n${item.newName}\n${item.oldPath}`.toLowerCase();
  return haystack.includes(needle);
}

export function normalizeRoot(rootPath: string): string {
  return rootPath.replace(/[\\/]+$/, '');
}

export function relativeSegments(targetPath: string, rootPath: string): string[] {
  const root = normalizeRoot(rootPath);
  const prefix = `${root}\\`;
  const path = targetPath.replace(/\//g, '\\');
  if (path.toLowerCase().startsWith(prefix.toLowerCase())) {
    return path.slice(prefix.length).split('\\').filter(Boolean);
  }
  // Not under the root: fall back to the last segment so the row still renders.
  const parts = path.split('\\').filter(Boolean);
  return parts.slice(-1);
}

export function isSelectable(item: RenameItem, blocked: ReadonlySet<string>): boolean {
  return item.matched && item.status === 'PENDING' && !blocked.has(item.oldPath);
}

/** Everything the current window, rule and conflict checks allow to be renamed. */
export interface Plan {
  blocked: ReadonlySet<string>;
  selected: ReadonlySet<string>;
  depthLevel: number;
  depthMode: DepthMode;
}

export function isTarget(item: RenameItem, plan: Plan): boolean {
  return (
    withinDepth(item.depth, plan.depthLevel, plan.depthMode) &&
    isSelectable(item, plan.blocked)
  );
}

/** Every target the depth window admits, deepest first. */
export function targetsInWindow(
  items: RenameItem[],
  depthLevel: number,
  depthMode: DepthMode,
): RenameItem[] {
  return items
    .filter((item) => withinDepth(item.depth, depthLevel, depthMode))
    .sort((a, b) => b.depth - a.depth || a.oldPath.localeCompare(b.oldPath));
}

/** Outliers the window admits: things the rule could not explain. */
export function outliersInWindow(
  items: RenameItem[],
  depthLevel: number,
  depthMode: DepthMode,
): RenameItem[] {
  return items.filter(
    (item) => !item.matched && withinDepth(item.depth, depthLevel, depthMode),
  );
}

/**
 * Build the path hierarchy from the flat scan result.
 *
 * A directory that is not itself an item (out of scope, or outside the depth
 * window) still appears as a container because it is an ancestor of something
 * that is. That is what lets the tree show `Team X (AR)` without offering it
 * for renaming.
 */
export function buildTree(rootPath: string, items: RenameItem[]): TreeNode[] {
  const root = normalizeRoot(rootPath);
  const index = new Map<string, TreeNode>();
  const tops: TreeNode[] = [];

  for (const item of items) {
    const segments = relativeSegments(item.oldPath, root);
    if (segments.length === 0) continue;

    let parent: TreeNode | null = null;
    let acc = root;

    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      acc = `${acc}\\${segment}`;
      const key = acc.toLowerCase();
      let node = index.get(key);
      if (!node) {
        node = {
          key: acc,
          name: segment,
          item: null,
          children: [],
          depth: i + 1,
        };
        index.set(key, node);
        if (parent) parent.children.push(node);
        else tops.push(node);
      }
      parent = node;
    }

    if (parent) parent.item = item;
  }

  sortTree(tops);
  return tops;
}

function sortTree(nodes: TreeNode[]): void {
  nodes.sort((a, b) => {
    const aFile = a.item?.type === 'file';
    const bFile = b.item?.type === 'file';
    if (aFile !== bFile) return aFile ? 1 : -1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
  for (const node of nodes) sortTree(node.children);
}

/**
 * Keep only nodes that match the filter, plus the containers needed to reach
 * them. Stats are then computed over the pruned tree, so a folder's box and
 * `n of m` describe exactly what is on screen.
 */
export function pruneTree(nodes: TreeNode[], needle: string): TreeNode[] {
  const query = needle.trim().toLowerCase();
  if (!query) return nodes;

  const keep = (node: TreeNode): TreeNode | null => {
    const children = node.children.map(keep).filter((child): child is TreeNode => child !== null);
    const self =
      node.name.toLowerCase().includes(query) ||
      (node.item?.newName.toLowerCase().includes(query) ?? false);
    if (!self && children.length === 0) return null;
    return { ...node, children };
  };

  return nodes.map(keep).filter((node): node is TreeNode => node !== null);
}

export function computeStats(
  nodes: TreeNode[],
  plan: Plan,
): Map<string, TreeStats> {
  const stats = new Map<string, TreeStats>();

  const walk = (node: TreeNode): TreeStats => {
    let total = 0;
    let on = 0;

    if (node.item && isTarget(node.item, plan)) {
      total = 1;
      if (plan.selected.has(node.item.oldPath)) on = 1;
    }

    for (const child of node.children) {
      const childStats = walk(child);
      total += childStats.total;
      on += childStats.on;
    }

    const result = { total, on };
    stats.set(node.key, result);
    return result;
  };

  for (const node of nodes) walk(node);
  return stats;
}

export function boxState(
  node: TreeNode,
  stats: ReadonlyMap<string, TreeStats>,
  plan: Plan,
): BoxState {
  if (!node.item || !isTarget(node.item, plan)) return 'off';
  const own = stats.get(node.key);
  if (!own || own.total === 0 || own.on === 0) return 'off';
  return own.on === own.total ? 'on' : 'part';
}

/** Collect every target in a branch, including the node itself. */
export function branchTargets(node: TreeNode, plan: Plan): RenameItem[] {
  const found: RenameItem[] = [];
  const walk = (current: TreeNode) => {
    if (current.item && isTarget(current.item, plan)) found.push(current.item);
    current.children.forEach(walk);
  };
  walk(node);
  return found;
}

/** Flatten the expanded part of the tree, preserving ancestor chains. */
export function flattenTree(
  nodes: TreeNode[],
  expanded: ReadonlySet<string>,
): TreeRow[] {
  const rows: TreeRow[] = [];

  const walk = (node: TreeNode, chain: TreeNode[]) => {
    const next = [...chain, node];
    rows.push({ node, chain: next });
    if (node.children.length > 0 && expanded.has(node.key)) {
      for (const child of node.children) walk(child, next);
    }
  };

  for (const node of nodes) walk(node, []);
  return rows;
}

/**
 * Keys worth expanding on first paint.
 *
 * Opening every branch of a 6,000-folder library would bury the rows the user
 * came for, so the default stops at `maxDepth` and leaves the rest folded.
 */
export function expandableKeys(
  nodes: TreeNode[],
  maxDepth = Number.POSITIVE_INFINITY,
): string[] {
  const keys: string[] = [];
  const walk = (node: TreeNode) => {
    if (node.children.length > 0 && node.depth <= maxDepth) keys.push(node.key);
    node.children.forEach(walk);
  };
  nodes.forEach(walk);
  return keys;
}

export function oldPathOf(row: TreeRow, rootPath: string): string {
  return `${normalizeRoot(rootPath)}\\${row.chain.map((node) => node.name).join('\\')}`;
}

export function newPathOf(row: TreeRow, rootPath: string): string {
  const segments = row.chain.map((node) => node.item?.newName ?? node.name);
  return `${normalizeRoot(rootPath)}\\${segments.join('\\')}`;
}

/** Longest common prefix/suffix, so only the changed characters are marked. */
export function diffName(before: string, after: string): {
  keptBefore: string;
  removed: string;
  added: string;
  keptAfter: string;
} {
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix++;
  }

  return {
    keptBefore: before.slice(0, prefix),
    removed: before.slice(prefix, before.length - suffix),
    added: after.slice(prefix, after.length - suffix),
    keptAfter: after.slice(after.length - suffix),
  };
}

/**
 * Derive a depth from a typed example.
 *
 * Only a real path carries a level. A bare name cannot say where it lives, so
 * it returns null rather than guessing — the scan or the stepper fills that in.
 */
export function depthFromExample(current: string, rootPath: string): number | null {
  const value = current.trim().replace(/[\\/]+$/, '');
  if (!/[\\/]/.test(value)) return null;

  const root = normalizeRoot(rootPath);
  if (root) {
    const prefix = `${root}\\`;
    if (value.toLowerCase().startsWith(prefix.toLowerCase())) {
      const rest = value.slice(prefix.length);
      return rest.split(/[\\/]+/).filter(Boolean).length || null;
    }
  }

  // An absolute path outside the root says nothing about the root's levels.
  if (/^[a-zA-Z]:[\\/]/.test(value)) return null;

  const segments = value.split(/[\\/]+/).filter(Boolean);
  return segments.length || null;
}

/** `2026-11-21T01:07:27.822Z` -> `21 Nov 2026, 01:07` */
export function shortDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const numberFormat = new Intl.NumberFormat();

export function count(value: number): string {
  return numberFormat.format(value);
}
