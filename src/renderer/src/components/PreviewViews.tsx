import { useMemo } from 'react';
import type { RenameItem } from '../../../shared/types';
import { withinDepth } from '../../../shared/depth';
import { Box } from './Box';
import { ChevronIcon, FileIcon, FolderIcon } from './Icons';
import { InlineName } from './InlineName';
import {
  boxState,
  flattenTree,
  isTarget,
  parentLabelFor,
  relativeSegments,
  type Plan,
  type TreeRow,
  type TreeStats,
  type TreeNode,
} from '../lib/preview';
import { diffName } from '../lib/format';
import { useWindowedRange } from '../lib/virtual';

export type ViewMode = 'list' | 'tree' | 'diff' | 'paths';

/**
 * Jump-to-folder: reveals the item in Explorer, which opens its containing
 * folder and selects it. Stop-propagation keeps the row's select toggle off.
 */
function RevealButton({ path, name }: { path: string; name: string }) {
  return (
    <button
      type="button"
      className="reveal"
      title="Show in Explorer"
      aria-label={`Show ${name} in Explorer`}
      onClick={(event) => {
        event.stopPropagation();
        void window.renamer.revealPath(path);
      }}
    >
      <FolderIcon />
    </button>
  );
}

export const VIEW_NOTES: Record<ViewMode, string> = {
  list: 'One row per item · sorted deepest first',
  tree: 'Expand a folder to see what its rename does to everything under it',
  diff: 'Removed text in red, kept text untouched',
  paths: 'Highlighted segments change on disk; the rest stay put',
};

function parentLabel(item: RenameItem, rootPath: string, roots?: string[]): string {
  // Multi-root previews resolve each item against its own root.
  if (roots && roots.length > 0) return parentLabelFor(item, roots);
  const segments = relativeSegments(item.oldPath, rootPath);
  return segments.slice(0, -1).join('\\') || 'root';
}

function Status({
  item,
  selected,
  blocked,
}: {
  item: RenameItem;
  selected: boolean;
  blocked: boolean;
}) {
  if (item.status === 'FAILED') return <span className="state danger">Blocked</span>;
  if (blocked) return <span className="state danger">Blocked</span>;
  if (!item.matched) return <span className="state warn">No match</span>;
  if (item.status === 'SKIPPED') return <span className="state idle">No change</span>;
  if (item.status === 'OK') return <span className="state">Done</span>;
  if (!selected) return <span className="state idle">Ready</span>;
  return <span className="state">Ready</span>;
}

function RowBox({
  item,
  plan,
  onToggle,
}: {
  item: RenameItem;
  plan: Plan;
  onToggle: (item: RenameItem) => void;
}) {
  const target = isTarget(item, plan);
  if (!target) return <span className="box-slot" />;
  return (
    <Box
      state={plan.selected.has(item.oldPath) ? 'on' : 'off'}
      onToggle={() => onToggle(item)}
      label={`Select ${item.oldName}`}
    />
  );
}

export function PreviewViews({
  view,
  tree,
  targets,
  outliers,
  inline,
  plan,
  stats,
  expanded,
  rootPath,
  onToggleItem,
  onToggleBranch,
  onToggleRow,
  onExpand,
  onEdit,
  onSetMany,
  emptyNote,
  density,
  roots,
}: {
  view: ViewMode;
  tree: TreeNode[];
  targets: RenameItem[];
  outliers: RenameItem[];
  inline: boolean;
  /** Row height preference; the virtualizer re-measures when it changes. */
  density: 'comfortable' | 'compact';
  plan: Plan;
  stats: Map<string, TreeStats>;
  expanded: Set<string>;
  /** Shown instead of "Nothing to show." when a filter hides every row. */
  emptyNote?: string;
  rootPath: string;
  /** Every root in the preview; present whenever the queue has several. */
  roots?: string[];
  onToggleItem: (item: RenameItem) => void;
  onToggleBranch: (node: TreeNode) => void;
  onToggleRow: (item: RenameItem) => void;
  onExpand: (key: string) => void;
  onEdit: (item: RenameItem, newName: string) => void;
  onSetMany: (items: RenameItem[], want: boolean) => void;
}) {
  const treeRows = useMemo(() => flattenTree(tree, expanded), [tree, expanded]);

  const flatRows = useMemo(() => {
    const rows = inline ? [...targets, ...outliers] : targets;
    return rows.sort(
      (a, b) => b.depth - a.depth || a.oldPath.localeCompare(b.oldPath),
    );
  }, [targets, outliers, inline]);

  // One window per view; only the mounted view's ref ever attaches, so the
  // others stay dormant. Hooks cannot be conditional, the views are.
  const treeWindow = useWindowedRange(treeRows.length, '.trow', density);
  const listWindow = useWindowedRange(
    flatRows.length,
    "tbody tr:not([aria-hidden='true'])",
    density,
  );
  const diffWindow = useWindowedRange(flatRows.length, '.drow', density);
  const pathsWindow = useWindowedRange(flatRows.length, '.prow', density);

  /** Everything the header box and "select all" act on in this view. */
  const headerTargets = useMemo(() => {
    if (view === 'tree') {
      const items: RenameItem[] = [];
      const walk = (nodes: TreeNode[]) => {
        for (const node of nodes) {
          if (node.item && isTarget(node.item, plan)) items.push(node.item);
          walk(node.children);
        }
      };
      walk(tree);
      return items;
    }
    return flatRows.filter((item) => isTarget(item, plan));
  }, [view, tree, flatRows, plan]);

  const onCount = headerTargets.filter((item) => plan.selected.has(item.oldPath)).length;
  const headerState =
    onCount === 0 ? 'off' : onCount === headerTargets.length ? 'on' : 'part';

  const chainByPath = useMemo(() => {
    const map = new Map<string, TreeRow>();
    const walk = (node: TreeNode, chain: TreeNode[]) => {
      const next = [...chain, node];
      if (node.item) map.set(node.item.oldPath, { node, chain: next });
      node.children.forEach((child) => walk(child, next));
    };
    tree.forEach((node) => walk(node, []));
    return map;
  }, [tree]);

  if (view === 'tree') {
    const rows = treeRows.slice(treeWindow.start, treeWindow.end);
    const { rowHeight } = treeWindow;

    return (
      <>
        <div className="tree-head">
          <div className="h-check">
            <Box
              state={headerState}
              onToggle={() => onSetMany(headerTargets, headerState !== 'on')}
              label="Select all targets in this view"
              disabled={headerTargets.length === 0}
            />
          </div>
          <div className="h-name">Name</div>
          <div />
          <div className="h-new">After rename</div>
          <div className="h-state">State</div>
        </div>

        {rows.length === 0 ? (
          <div className="sheet-empty">{emptyNote ?? 'Nothing to show.'}</div>
        ) : (
          <div className="tree" role="tree" ref={treeWindow.rowsRef}>
            {treeWindow.start > 0 && (
              <div aria-hidden="true" style={{ height: treeWindow.start * rowHeight }} />
            )}
            {rows.map(({ node }) => {
              const item = node.item;
              const target = item !== null && isTarget(item, plan);
              const state = boxState(node, stats, plan);
              const own = stats.get(node.key);
              const partial =
                own && own.total > 0 && own.on > 0 && own.on < own.total
                  ? `${own.on} of ${own.total}`
                  : null;
              const open = expanded.has(node.key);
              const hasKids = node.children.length > 0;
              const guides = Array.from({ length: Math.max(0, node.depth - 1) }, (_, i) => (
                <i key={i} />
              ));

              const inWindow = withinDepth(node.depth, plan.depthLevel, plan.depthMode);
              const ctxLabel = !item
                ? 'container'
                : !inWindow
                  ? !item.matched && node.children.length > 0
                    ? 'container'
                    : 'left alone'
                  : !item.matched
                    ? 'no match'
                    : item.status === 'FAILED'
                      ? 'blocked'
                      : item.status === 'SKIPPED'
                        ? 'no change'
                        : plan.blocked.has(item.oldPath)
                          ? 'blocked'
                          : 'left alone';

              return (
                <div
                  key={node.key}
                  className="trow"
                  role="treeitem"
                  aria-level={node.depth}
                  aria-selected={target ? state === 'on' : undefined}
                  aria-expanded={hasKids ? open : undefined}
                  data-sel={target && state === 'on' ? 'true' : 'false'}
                  onClick={() => {
                    if (item && target) onToggleRow(item);
                  }}
                >
                  <div className="tcell-check">
                    {target && item ? (
                      <Box
                        state={state}
                        label={`Select ${node.name}`}
                        onToggle={() => {
                          if (hasKids) onToggleBranch(node);
                          else onToggleItem(item);
                        }}
                      />
                    ) : (
                      <span className="box-slot" />
                    )}
                  </div>

                  <div className="tstruct">
                    <span className="tguides">{guides}</span>
                    {hasKids ? (
                      <button
                        type="button"
                        className={`ttwist ${open ? '' : 'closed'}`}
                        aria-label={`${open ? 'Collapse' : 'Expand'} ${node.name}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          onExpand(node.key);
                        }}
                      >
                        <ChevronIcon />
                      </button>
                    ) : (
                      <span className="ttwist-none" />
                    )}
                    {node.children.length > 0 || item?.type === 'directory' ? (
                      <FolderIcon />
                    ) : (
                      <FileIcon />
                    )}
                    <span className="tname" title={node.name}>
                      {node.name}
                    </span>
                  </div>

                  {target && item ? (
                    <>
                      <div className="tarrow">→</div>
                      <div className="tnew" title={item.newName}>
                        {item.newName}
                      </div>
                      <div className="tmeta">
                        {partial && <span className="tcount part">{partial}</span>}
                        <RevealButton path={item.oldPath} name={item.oldName} />
                      </div>
                    </>
                  ) : item && (plan.blocked.has(item.oldPath) || (inline && !item.matched)) ? (
                    <>
                      <div className="tarrow">→</div>
                      <div>
                        <InlineName item={item} onCommit={(next) => onEdit(item, next)} />
                      </div>
                      <div className="tmeta">
                        <span className="ctxlabel">{ctxLabel}</span>
                        <RevealButton path={item.oldPath} name={item.oldName} />
                      </div>
                    </>
                  ) : (
                    <>
                      <div />
                      <div />
                      <div className="tmeta">
                        <span className="ctxlabel">{ctxLabel}</span>
                        <RevealButton path={node.key} name={node.name} />
                      </div>
                    </>
                  )}
                </div>
              );
            })}
            {treeWindow.end < treeRows.length && (
              <div
                aria-hidden="true"
                style={{ height: (treeRows.length - treeWindow.end) * rowHeight }}
              />
            )}
          </div>
        )}
      </>
    );
  }

  if (view === 'list') {
    return (
      <>
        <table>
          <thead>
            <tr>
              <th>
                <Box
                  state={headerState}
                  onToggle={() => onSetMany(headerTargets, headerState !== 'on')}
                  label="Select all targets in this view"
                  disabled={headerTargets.length === 0}
                />
              </th>
              <th>Current name</th>
              <th className="arrow-col" aria-hidden="true" />
              <th>After rename</th>
              <th className="state-col">State</th>
            </tr>
          </thead>
          <tbody ref={listWindow.rowsRef}>
            {listWindow.start > 0 && (
              <tr aria-hidden="true" style={{ height: listWindow.start * listWindow.rowHeight }}>
                <td colSpan={5} />
              </tr>
            )}
            {flatRows.slice(listWindow.start, listWindow.end).map((item) => {
              const target = isTarget(item, plan);
              const selected = plan.selected.has(item.oldPath);

              return (
                <tr
                  key={item.oldPath}
                  aria-selected={target && selected}
                  onClick={() => {
                    if (target) onToggleRow(item);
                  }}
                >
                  <td>
                    <RowBox item={item} plan={plan} onToggle={onToggleItem} />
                  </td>
                  <td>
                    <span className="old" title={item.oldName}>
                      {item.oldName}
                    </span>
                    <span className="sub">
                      {item.type === 'directory' ? 'Folder' : 'File'} ·{' '}
                      {parentLabel(item, rootPath, roots)}
                    </span>
                  </td>
                  <td className="arrow-cell">→</td>
                  <td>
                    {item.matched && !plan.blocked.has(item.oldPath) ? (
                      <span className="new" title={item.newName}>
                        {item.newName}
                      </span>
                    ) : (
                      <InlineName item={item} onCommit={(next) => onEdit(item, next)} />
                    )}
                  </td>
                  <td>
                    <span className="state-cell">
                      <Status
                    item={item}
                    selected={selected}
                    blocked={plan.blocked.has(item.oldPath)}
                  />
                      <RevealButton path={item.oldPath} name={item.oldName} />
                    </span>
                  </td>
                </tr>
              );
            })}
            {listWindow.rowHeight > 0 && listWindow.end < flatRows.length && (
              <tr
                aria-hidden="true"
                style={{ height: (flatRows.length - listWindow.end) * listWindow.rowHeight }}
              >
                <td colSpan={5} />
              </tr>
            )}
          </tbody>
        </table>
        {flatRows.length === 0 && <div className="sheet-empty">{emptyNote ?? 'Nothing to show.'}</div>}
      </>
    );
  }

  if (view === 'diff') {
    return (
      <>
        <div ref={diffWindow.rowsRef}>
          {diffWindow.start > 0 && (
            <div aria-hidden="true" style={{ height: diffWindow.start * diffWindow.rowHeight }} />
          )}
          {flatRows.slice(diffWindow.start, diffWindow.end).map((item) => {
          const target = isTarget(item, plan);
          const selected = plan.selected.has(item.oldPath);
          const d = diffName(item.oldName, item.newName);

          return (
            <div
              key={item.oldPath}
              className="drow"
              data-sel={target && selected ? 'true' : 'false'}
              onClick={() => {
                if (target) onToggleRow(item);
              }}
            >
              <div style={{ paddingLeft: 13 }}>
                <RowBox item={item} plan={plan} onToggle={onToggleItem} />
              </div>
              <div className="dnames">
                <div className="dold" title={item.oldName}>
                  {d.keptBefore}
                  {d.removed && <del>{d.removed}</del>}
                  {d.keptAfter}
                </div>
                <div className="darrow">↓</div>
                {item.matched && !plan.blocked.has(item.oldPath) ? (
                  <div className="dnew" title={item.newName}>
                    {d.keptBefore}
                    {d.added && <ins>{d.added}</ins>}
                    {d.keptAfter}
                  </div>
                ) : (
                  <InlineName item={item} onCommit={(next) => onEdit(item, next)} />
                )}
                <div className="dsub">
                  {item.type === 'directory' ? 'Folder' : 'File'} ·{' '}
                  {parentLabel(item, rootPath, roots)}
                </div>
              </div>
              <div style={{ textAlign: 'right', paddingRight: 2 }}>
                <span className="state-cell">
                  <Status
                    item={item}
                    selected={selected}
                    blocked={plan.blocked.has(item.oldPath)}
                  />
                  <RevealButton path={item.oldPath} name={item.oldName} />
                </span>
              </div>
            </div>
          );
        })}
        {diffWindow.end < flatRows.length && (
            <div
              aria-hidden="true"
              style={{ height: (flatRows.length - diffWindow.end) * diffWindow.rowHeight }}
            />
          )}
        </div>
        {flatRows.length === 0 && <div className="sheet-empty">{emptyNote ?? 'Nothing to show.'}</div>}
      </>
    );
  }

  return (
    <>
      <div ref={pathsWindow.rowsRef}>
        {pathsWindow.start > 0 && (
          <div aria-hidden="true" style={{ height: pathsWindow.start * pathsWindow.rowHeight }} />
        )}
        {flatRows.slice(pathsWindow.start, pathsWindow.end).map((item) => {
        const target = isTarget(item, plan);
        const selected = plan.selected.has(item.oldPath);
        const row = chainByPath.get(item.oldPath);
        const chain = row?.chain ?? [];
        const oldSegs = chain.length > 0 ? chain.map((node) => node.name) : [item.oldName];
        const newSegs =
          chain.length > 0
            ? chain.map((node) => node.item?.newName ?? node.name)
            : [item.newName];

        const line = (segments: string[], other: string[]) => (
          <>
            <span className="puny">…\</span>
            {segments.map((segment, i) => (
              <span key={i}>
                <span className={segment !== other[i] ? 'chg' : undefined}>{segment}</span>
                {i < segments.length - 1 && <span className="puny">\</span>}
              </span>
            ))}
          </>
        );

        return (
          <div
            key={item.oldPath}
            className="prow"
            data-sel={target && selected ? 'true' : 'false'}
            onClick={() => {
              if (target) onToggleRow(item);
            }}
          >
            <div style={{ paddingLeft: 13 }}>
              <RowBox item={item} plan={plan} onToggle={onToggleItem} />
            </div>
            <div className="plines">
              <div className="pline" title={oldSegs.join('\\')}>
                <span className="lbl">now</span>
                {line(oldSegs, newSegs)}
              </div>
              <div className="pline newline">
                <span className="lbl">after</span>
                {item.matched && !plan.blocked.has(item.oldPath) ? (
                  line(newSegs, oldSegs)
                ) : (
                  <>
                    <span className="puny">…\</span>
                    {oldSegs.slice(0, -1).map((segment, i) => (
                      <span key={i}>
                        <span>{segment}</span>
                        <span className="puny">\</span>
                      </span>
                    ))}
                    <InlineName
                      item={item}
                      onCommit={(next) => onEdit(item, next)}
                      className="inline-input"
                    />
                  </>
                )}
              </div>
            </div>
            <div style={{ textAlign: 'right', paddingRight: 2 }}>
              <span className="state-cell">
                <Status
                    item={item}
                    selected={selected}
                    blocked={plan.blocked.has(item.oldPath)}
                  />
                <RevealButton path={item.oldPath} name={item.oldName} />
              </span>
            </div>
          </div>
        );
      })}
        {pathsWindow.end < flatRows.length && (
          <div
            aria-hidden="true"
            style={{ height: (flatRows.length - pathsWindow.end) * pathsWindow.rowHeight }}
          />
        )}
      </div>
      {flatRows.length === 0 && <div className="sheet-empty">{emptyNote ?? 'Nothing to show.'}</div>}
    </>
  );
}
