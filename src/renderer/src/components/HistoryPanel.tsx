import { useState } from 'react';
import type { RenameItem, RunInfo } from '../../../shared/types';
import { count, shortDate } from '../lib/format';

export function HistoryPanel({
  runs,
  loading,
  busy,
  onRefresh,
  onRevert,
  readRun,
}: {
  runs: RunInfo[];
  loading: boolean;
  busy: boolean;
  onRefresh: () => void;
  onRevert: (run: RunInfo) => void;
  readRun: (logPath: string) => Promise<RenameItem[]>;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [rows, setRows] = useState<RenameItem[]>([]);
  const [rowsLoading, setRowsLoading] = useState(false);

  const toggle = async (run: RunInfo) => {
    if (expanded === run.logPath) {
      setExpanded(null);
      return;
    }

    setExpanded(run.logPath);
    setRows([]);
    setRowsLoading(true);
    try {
      setRows(await readRun(run.logPath));
    } finally {
      setRowsLoading(false);
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-[13px] font-semibold text-slate-200">Undo history</h2>
          <p className="text-[11px] text-slate-500">
            Every run writes a CSV journal and a matching PowerShell undo script.
          </p>
        </div>
        <button
          type="button"
          onClick={onRefresh}
          disabled={loading || busy}
          className="rounded-md border border-slate-700 px-2.5 py-1.5 text-[11.5px] font-medium text-slate-300 hover:bg-slate-800 disabled:opacity-50"
        >
          {loading ? 'Reading…' : 'Refresh'}
        </button>
      </div>

      {runs.length === 0 ? (
        <div className="flex h-32 items-center justify-center rounded-lg border border-dashed border-slate-800 px-6 text-center text-[12.5px] text-slate-500">
          {loading ? 'Looking for journals…' : 'No runs recorded in this folder yet.'}
        </div>
      ) : (
        <ul className="divide-y divide-slate-800 overflow-hidden rounded-lg border border-slate-800">
          {runs.map((run) => {
            const isOpen = expanded === run.logPath;
            const canRevert = run.renamedCount + run.pendingCount > 0;

            const confirmed = rows.filter((row) => row.status === 'OK');
            const interrupted = rows.filter((row) => row.status === 'PENDING');
            const total = confirmed.length + interrupted.length;

            return (
              <li key={run.logPath} className="px-3 py-2.5">
                <div className="grid grid-cols-[1fr_auto] items-center gap-3">
                  <div className="min-w-0">
                    <p className="text-[12.5px] text-slate-200">
                      {shortDate(run.timestamp)}
                      <span className="ml-2 text-slate-500">
                        {count(run.renamedCount)} renamed
                        {run.failedCount > 0 && (
                          <span className="text-red-400"> · {count(run.failedCount)} failed</span>
                        )}
                        {run.pendingCount > 0 && (
                          <span className="text-amber-300">
                            {' '}
                            · {count(run.pendingCount)} interrupted
                          </span>
                        )}
                      </span>
                    </p>
                    <p className="truncate font-mono text-[10px] text-slate-600" title={run.logPath}>
                      {run.logPath}
                    </p>
                  </div>

                  <button
                    type="button"
                    disabled={busy || !canRevert}
                    onClick={() => void toggle(run)}
                    className="shrink-0 rounded-md border border-slate-700 px-2.5 py-1.5 text-[11.5px] font-medium text-slate-300 hover:bg-slate-800 disabled:opacity-40"
                  >
                    {isOpen ? 'Close' : 'Preview revert'}
                  </button>
                </div>

                {isOpen && (
                  <div className="mt-2.5 rounded-lg border border-slate-800 bg-slate-950/60 p-2.5">
                    {rowsLoading ? (
                      <p className="py-2 text-[11.5px] text-slate-500">Reading journal…</p>
                    ) : total === 0 ? (
                      <p className="py-2 text-[11.5px] text-slate-500">
                        Nothing in this run can be reverted.
                      </p>
                    ) : (
                      <>
                        {confirmed.length > 0 && (
                          <>
                            <p className="pb-1.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                              These will be renamed back · {count(confirmed.length)}
                            </p>
                            <ul className="max-h-56 space-y-1 overflow-auto pr-1">
                              {confirmed.slice(0, 100).map((row) => (
                                <li
                                  key={row.oldPath}
                                  className="flex items-center gap-1.5 text-[11.5px] leading-5"
                                >
                                  <span className="truncate text-slate-300" title={row.oldPath}>
                                    {row.newName}
                                  </span>
                                  <span className="shrink-0 text-slate-600">→</span>
                                  <span className="truncate text-amber-200" title={row.newName}>
                                    {row.oldName}
                                  </span>
                                </li>
                              ))}
                            </ul>
                            {confirmed.length > 100 && (
                              <p className="pt-1.5 text-[10.5px] text-slate-600">
                                Showing the first 100 of {count(confirmed.length)} rows.
                              </p>
                            )}
                          </>
                        )}

                        {interrupted.length > 0 && (
                          <div className={confirmed.length > 0 ? 'mt-2.5 border-t border-slate-800 pt-2' : ''}>
                            <p className="pb-1.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-amber-300/80">
                              Interrupted · {count(interrupted.length)}
                            </p>
                            <p className="pb-1.5 text-[11px] leading-4 text-slate-500">
                              This run stopped before it finished. Only rows still sitting at
                              their planned new name are moved back; the rest are left alone.
                            </p>
                            <ul className="max-h-32 space-y-1 overflow-auto pr-1">
                              {interrupted.slice(0, 50).map((row) => (
                                <li
                                  key={row.oldPath}
                                  className="flex items-center gap-1.5 text-[11.5px] leading-5"
                                >
                                  <span className="truncate text-slate-400" title={row.oldPath}>
                                    {row.newName}
                                  </span>
                                  <span className="shrink-0 text-slate-600">→</span>
                                  <span className="truncate text-amber-200" title={row.newName}>
                                    {row.oldName}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}

                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => onRevert(run)}
                          className="mt-2.5 w-full rounded-md bg-red-500 px-3 py-2 text-[12px] font-semibold text-white hover:bg-red-400 disabled:opacity-40"
                        >
                          {busy
                            ? 'Reverting…'
                            : confirmed.length > 0
                              ? `Revert ${count(confirmed.length)} renames`
                              : `Recover ${count(interrupted.length)} interrupted rows`}
                        </button>
                      </>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
