import { useState } from 'react';
import type { RunInfo } from '../../../shared/types';
import { count, shortDate } from '../lib/format';

export function HistoryPanel({
  runs,
  loading,
  busy,
  onRefresh,
  onRevert,
}: {
  runs: RunInfo[];
  loading: boolean;
  busy: boolean;
  onRefresh: () => void;
  onRevert: (run: RunInfo) => void;
}) {
  const [confirming, setConfirming] = useState<string | null>(null);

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
            const isConfirming = confirming === run.logPath;
            return (
              <li key={run.logPath} className="grid grid-cols-[1fr_auto] items-center gap-3 px-3 py-2.5">
                <div className="min-w-0">
                  <p className="text-[12.5px] text-slate-200">
                    {shortDate(run.timestamp)}
                    <span className="ml-2 text-slate-500">
                      {count(run.renamedCount)} renamed
                      {run.failedCount > 0 && (
                        <span className="text-red-400"> · {count(run.failedCount)} failed</span>
                      )}
                    </span>
                  </p>
                  <p className="truncate font-mono text-[10px] text-slate-600" title={run.logPath}>
                    {run.logPath}
                  </p>
                </div>

                <button
                  type="button"
                  disabled={busy || run.renamedCount === 0}
                  onClick={() => {
                    if (isConfirming) {
                      setConfirming(null);
                      onRevert(run);
                    } else {
                      setConfirming(run.logPath);
                    }
                  }}
                  onBlur={() => setConfirming(null)}
                  className={[
                    'shrink-0 rounded-md px-2.5 py-1.5 text-[11.5px] font-semibold transition-colors disabled:opacity-40',
                    isConfirming
                      ? 'bg-red-500 text-white hover:bg-red-400'
                      : 'border border-slate-700 text-slate-300 hover:bg-slate-800',
                  ].join(' ')}
                >
                  {isConfirming ? 'Confirm revert' : 'Revert'}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
