import type { DepthMode, RenameItem } from '../../../shared/types';
import { withinDepth } from '../../../shared/depth.ts';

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
  /**
   * The scan root this node hangs from. Present on every node built by
   * `buildTree`; the multi-root queue gives each root its own forest entry,
   * so a node's paths are always resolved against ITS root, not the first one.
   */
  root: string;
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
  return (
    item.matched &&
    item.status === 'PENDING' &&
    // `apply` skips a row that would keep its name; the preview must too.
    item.newName !== item.oldName &&
    !blocked.has(item.oldPath)
  );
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

/** The one-click row filters. Each matches one of the header counts. */
export type StatusChip = 'ready' | 'need' | 'unchanged' | 'blocked';

/**
 * A row passes when it matches any active chip; no chips means show everything.
 * The membership rules mirror the header counts exactly, so a chip never hides
 * a row its own count claims to include.
 */
export function matchesStatusChips(
  item: RenameItem,
  chips: ReadonlySet<StatusChip>,
  plan: Plan,
): boolean {
  if (chips.size === 0) return true;
  if (chips.has('ready') && isTarget(item, plan)) return true;
  if (chips.has('need') && !item.matched) return true;
  if (
    chips.has('unchanged') &&
    item.matched &&
    item.status === 'SKIPPED' &&
    item.newName === item.oldName
  ) {
    return true;
  }
  if (chips.has('blocked') && plan.blocked.has(item.oldPath)) return true;
  return false;
}

/**
 * Build the path hierarchy from the flat scan result.
 *
 * A directory that is not itself an item (out of scope, or outside the depth
 * window) still appears as a container because it is an ancestor of something
 * that is. That is what lets the tree show `Team X (AR)` without offering it
 * for renaming.
 *
 * One root produces the plain tree. Several roots (the multi-root queue)
 * produce a forest: each root becomes a virtual container node whose children
 * are that root's own hierarchy, so two folders with the same name under
 * different roots can never collide.
 */
export function buildTree(rootPath: string | string[], items: RenameItem[]): TreeNode[] {
  const roots = (Array.isArray(rootPath) ? rootPath : [rootPath]).map(normalizeRoot);
  if (roots.length === 0) return [];

  const forest: TreeNode[] = [];
  for (const root of roots) {
    const index = new Map<string, TreeNode>();
    const tops: TreeNode[] = [];
    const rootNode: TreeNode = {
      key: root,
      name: baseNameOf(root),
      item: null,
      children: tops,
      depth: 0,
      root,
    };

    const prefix = `${root}\\`.toLowerCase();
    for (const item of items) {
      // A forest must not adopt another root's items: relativeSegments falls
      // back to the basename for foreign paths, which would duplicate rows.
      if (!item.oldPath.replace(/\//g, '\\').toLowerCase().startsWith(prefix)) continue;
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
            root,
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
    // A single root keeps the classic shape: no synthetic container row.
    if (roots.length === 1) return tops;
    forest.push(rootNode);
  }

  return forest;
}

/** The last segment of a path, without importing `node:path`. */
export function baseNameOf(target: string): string {
  return target.slice(Math.max(target.lastIndexOf('\\'), target.lastIndexOf('/')) + 1);
}

/**
 * The scan root an item belongs to: the longest queued root that contains it.
 * Falls back to the first root, which is correct for single-root scans.
 */
export function rootOf(item: RenameItem, roots: readonly string[]): string {
  let best = '';
  for (const root of roots) {
    const normalized = normalizeRoot(root);
    const prefix = `${normalized}\\`;
    if (
      item.oldPath.toLowerCase().startsWith(prefix.toLowerCase()) &&
      normalized.length > best.length
    ) {
      best = normalized;
    }
  }
  return best || normalizeRoot(roots[0] ?? '');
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
  // The node key IS the absolute current path; using it keeps multi-root
  // forests correct, where the first root would be the wrong base.
  void rootPath;
  return row.node.key;
}

export function newPathOf(row: TreeRow, rootPath: string): string {
  const base = normalizeRoot(row.node.root ?? rootPath);
  // In a forest the chain starts at the virtual root; skip it.
  const segments = row.chain
    .filter((node) => node.key !== base)
    .map((node) => node.item?.newName ?? node.name);
  return `${base}\\${segments.join('\\')}`;
}

/** Longest common prefix/suffix, so only the changed characters are marked. */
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

/**
 * Splits a selection by owning root, in first-seen order.
 *
 * Main refuses items outside an apply request's root, so a merged preview's
 * selection must be sent as one request per root. Both apply and simulate use
 * this so the two can never disagree about which batch an item belongs to.
 */
export function splitByRoot(
  items: readonly RenameItem[],
  roots: readonly string[],
): Map<string, RenameItem[]> {
  const byRoot = new Map<string, RenameItem[]>();
  for (const item of items) {
    const root = rootOf(item, roots);
    const list = byRoot.get(root);
    if (list) list.push(item);
    else byRoot.set(root, [item]);
  }
  return byRoot;
}

/**
 * Feature 70: the apply groups offered over the visible rows.
 *
 * Folders group by the item's own parent directory; statuses mirror the
 * header chips. A group carries its targets separately from its rows, so the
 * Apply button can be honest: a group full of blocked rows offers nothing to
 * apply, and a mixed group applies only what is actually ready.
 */
export interface ApplyGroup {
  id: string;
  kind: 'folder' | 'status';
  label: string;
  /** Every visible row in the group. */
  items: RenameItem[];
  /** The rows a group apply would actually rename. */
  targets: RenameItem[];
}

/** The parent directory of an item, relative to its own scan root. */
export function parentLabelFor(item: RenameItem, roots: readonly string[]): string {
  const root = rootOf(item, roots);
  const segments = relativeSegments(item.oldPath, root);
  const parent = segments.slice(0, -1).join('\\');
  if (parent) return parent;
  // Directly under the root: name the root so multi-root previews can tell
  // the top levels apart.
  return roots.length > 1 ? baseNameOf(root) : 'root';
}

export function buildGroups(
  items: readonly RenameItem[],
  roots: readonly string[],
  plan: Plan,
): ApplyGroup[] {
  const groups: ApplyGroup[] = [];
  const finalize = (
    id: string,
    kind: ApplyGroup['kind'],
    label: string,
    members: RenameItem[],
  ) => {
    if (members.length === 0) return;
    groups.push({
      id,
      kind,
      label,
      items: members,
      targets: members.filter((item) => isTarget(item, plan)),
    });
  };

  // Status groups first: they answer "commit everything that is ready".
  finalize('status-ready', 'status', 'Ready to rename', items.filter((i) => isTarget(i, plan)));
  finalize(
    'status-blocked',
    'status',
    'Blocked (conflicts)',
    items.filter((i) => plan.blocked.has(i.oldPath)),
  );
  finalize(
    'status-need',
    'status',
    'Need you (no match)',
    items.filter((i) => !i.matched && !plan.blocked.has(i.oldPath)),
  );

  // Folder groups, sorted by path so the panel reads like the tree.
  const byFolder = new Map<string, RenameItem[]>();
  for (const item of items) {
    const label = parentLabelFor(item, roots);
    const list = byFolder.get(label);
    if (list) list.push(item);
    else byFolder.set(label, [item]);
  }
  for (const [label, members] of [...byFolder.entries()].sort((a, b) =>
    a[0].localeCompare(b[0], undefined, { numeric: true, sensitivity: 'base' }),
  )) {
    finalize(`folder:${label}`, 'folder', label, members);
  }

  return groups;
}
