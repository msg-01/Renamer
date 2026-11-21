import { useState } from 'react';
import type { RenameItem } from '../../../shared/types';
import { relativeTo } from '../lib/format';

function StatusPill({ item }: { item: RenameItem }) {
  if (item.status === 'FAILED') {
    return (
      <span className="rounded-full bg-red-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-red-300">
        Blocked
      </span>
    );
  }
  if (!item.matched) {
    return (
      <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-300">
        No match
      </span>
    );
  }
  if (item.status === 'PENDING') {
    return (
      <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-emerald-300">
        Ready
      </span>
    );
  }
  return (
    <span className="rounded-full bg-slate-700/60 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-300">
      {item.status}
    </span>
  );
}

function EditableName({
  item,
  onCommit,
}: {
  item: RenameItem;
  onCommit: (newName: string) => void;
}) {
  const [draft, setDraft] = useState(item.newName);

  const commit = () => {
    const next = draft.trim();
    if (next && next !== item.newName) onCommit(next);
    if (!next) setDraft(item.newName);
  };

  return (
    <input
      value={draft}
      spellCheck={false}
      aria-label={`New name for ${item.oldName}`}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur();
        if (event.key === 'Escape') {
          setDraft(item.newName);
          event.currentTarget.blur();
        }
      }}
      className="w-full rounded-md border border-amber-500/40 bg-slate-950/80 px-2 py-1 text-[12.5px] text-slate-100 focus:border-amber-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/30"
    />
  );
}

export function PreviewTable({
  items,
  selected,
  onToggle,
  onToggleAll,
  onEditName,
  rootPath,
  cap,
  empty,
}: {
  items: RenameItem[];
  selected: Set<string>;
  onToggle: (oldPath: string) => void;
  onToggleAll: (checked: boolean) => void;
  onEditName: (oldPath: string, newName: string) => void;
  rootPath: string;
  cap: number;
  empty: string;
}) {
  const visible = items.slice(0, cap);
  const selectable = items.filter((item) => item.status !== 'FAILED' && item.matched);
  const allSelected =
    selectable.length > 0 && selectable.every((item) => selected.has(item.oldPath));

  if (items.length === 0) {
    return (
      <div className="flex h-40 items-center justify-center rounded-lg border border-dashed border-slate-800 text-[12.5px] text-slate-500">
        {empty}
      </div>
    );
  }

  return (
    <div className="overflow-hidden rounded-lg border border-slate-800">
      <div className="grid grid-cols-[28px_1fr_auto] items-center gap-2 border-b border-slate-800 bg-slate-900/70 px-2.5 py-1.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">
        <input
          type="checkbox"
          aria-label="Select all filtered rows"
          checked={allSelected}
          onChange={(event) => onToggleAll(event.target.checked)}
          className="h-3.5 w-3.5 accent-emerald-500"
        />
        <span>Current name → new name</span>
        <span>Status</span>
      </div>

      <div className="divide-y divide-slate-800/70">
        {visible.map((item) => {
          const active = selected.has(item.oldPath);
          const location = relativeTo(item.oldPath, rootPath);

          return (
            <div
              key={item.oldPath}
              className={[
                'grid grid-cols-[28px_1fr_auto] items-start gap-2 px-2.5 py-2',
                !item.matched ? 'bg-amber-950/20' : '',
                item.status === 'FAILED' ? 'bg-red-950/25' : '',
                active ? '' : 'opacity-55',
              ].join(' ')}
            >
              <input
                type="checkbox"
                aria-label={`Rename ${item.oldName}`}
                disabled={item.status === 'FAILED' || !item.matched}
                title={item.matched ? undefined : 'Edit the name first — unmatched rows are never renamed'}
                checked={active && item.status !== 'FAILED' && item.matched}
                onChange={() => onToggle(item.oldPath)}
                className="mt-1 h-3.5 w-3.5 accent-emerald-500 disabled:opacity-40"
              />

              <div className="min-w-0">
                <p className="truncate text-[12.5px] leading-5 text-slate-200" title={item.oldName}>
                  {item.oldName}
                </p>

                <div className="mt-0.5 flex min-w-0 items-center gap-1.5">
                  <span className="shrink-0 text-[11px] text-slate-600">→</span>
                  {item.matched ? (
                    <p
                      className={[
                        'truncate text-[12.5px] leading-5',
                        item.status === 'FAILED' ? 'text-red-300' : 'text-emerald-300',
                      ].join(' ')}
                      title={item.newName}
                    >
                      {item.newName}
                    </p>
                  ) : (
                    <div className="w-full max-w-md">
                      <EditableName item={item} onCommit={(next) => onEditName(item.oldPath, next)} />
                    </div>
                  )}
                </div>

                <p className="mt-0.5 truncate font-mono text-[10px] text-slate-600" title={location}>
                  {item.type === 'directory' ? 'folder' : 'file'} · {location}
                </p>
                {item.error && (
                  <p className="mt-0.5 text-[10.5px] text-red-400/90">{item.error}</p>
                )}
              </div>

              <StatusPill item={item} />
            </div>
          );
        })}
      </div>

      {items.length > cap && (
        <p className="border-t border-slate-800 bg-slate-900/70 px-2.5 py-1.5 text-[11px] text-slate-500">
          Showing the first {cap.toLocaleString()} of {items.length.toLocaleString()} rows. Use the
          filter to narrow the list — selection still applies to every filtered row.
        </p>
      )}
    </div>
  );
}
