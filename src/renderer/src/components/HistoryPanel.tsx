import { useState } from 'react';
import type { RenameItem, RunInfo } from '../../../shared/types';
import { count, shortDate } from '../lib/preview';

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
    <>
      <div className="hist-head">
        <div>
          <h2>Undo history</h2>
          <p>Every run writes a CSV journal and a matching PowerShell undo script.</p>
        </div>
        <button
          type="button"
          className="quiet"
          onClick={onRefresh}
          disabled={loading || busy}
        >
          {loading ? 'Reading…' : 'Refresh'}
        </button>
      </div>

      {runs.length === 0 ? (
        <div className="hist-empty">
          {loading ? 'Looking for journals…' : 'No runs recorded in this folder yet.'}
        </div>
      ) : (
        <ul className="hist-list">
          {runs.map((run) => {
            const isOpen = expanded === run.logPath;
            const canRevert = run.renamedCount + run.pendingCount > 0;

            const confirmed = rows.filter((row) => row.status === 'OK');
            const interrupted = rows.filter((row) => row.status === 'PENDING');
            const total = confirmed.length + interrupted.length;

            return (
              <li key={run.logPath}>
                <div className="hist-row">
                  <div className="hist-meta">
                    <span className="when">{shortDate(run.timestamp)}</span>
                    <span className="what">
                      {count(run.renamedCount)} renamed
                      {run.failedCount > 0 && (
                        <span className="bad"> · {count(run.failedCount)} failed</span>
                      )}
                      {run.pendingCount > 0 && (
                        <span className="warn"> · {count(run.pendingCount)} interrupted</span>
                      )}
                    </span>
                    <code title={run.logPath}>{run.logPath}</code>
                  </div>

                  <button
                    type="button"
                    className="quiet"
                    disabled={busy || !canRevert}
                    onClick={() => void toggle(run)}
                  >
                    {isOpen ? 'Close' : 'Preview revert'}
                  </button>
                </div>

                {isOpen && (
                  <div className="hist-preview">
                    {rowsLoading ? (
                      <p className="hist-note">Reading journal…</p>
                    ) : total === 0 ? (
                      <p className="hist-note">Nothing in this run can be reverted.</p>
                    ) : (
                      <>
                        {confirmed.length > 0 && (
                          <>
                            <h3>These will be renamed back · {count(confirmed.length)}</h3>
                            <ul className="hist-names">
                              {confirmed.slice(0, 100).map((row) => (
                                <li key={row.oldPath}>
                                  <span className="from" title={row.oldPath}>
                                    {row.newName}
                                  </span>
                                  <span className="sep">→</span>
                                  <span className="to" title={row.newName}>
                                    {row.oldName}
                                  </span>
                                </li>
                              ))}
                            </ul>
                            {confirmed.length > 100 && (
                              <p className="hist-note">
                                Showing the first 100 of {count(confirmed.length)} rows.
                              </p>
                            )}
                          </>
                        )}

                        {interrupted.length > 0 && (
                          <>
                            <h3 className={confirmed.length > 0 ? 'warn' : undefined}>
                              Interrupted · {count(interrupted.length)}
                            </h3>
                            <p className="hist-note">
                              This run stopped before it finished. Only rows still sitting at
                              their planned new name are moved back; the rest are left alone.
                            </p>
                            <ul className="hist-names">
                              {interrupted.slice(0, 50).map((row) => (
                                <li key={row.oldPath}>
                                  <span className="from" title={row.oldPath}>
                                    {row.newName}
                                  </span>
                                  <span className="sep">→</span>
                                  <span className="to" title={row.newName}>
                                    {row.oldName}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </>
                        )}

                        <div className="hist-actions">
                          <button
                            type="button"
                            className="primary"
                            disabled={busy}
                            onClick={() => onRevert(run)}
                          >
                            {busy
                              ? 'Reverting…'
                              : confirmed.length > 0
                                ? `Revert ${count(confirmed.length)} renames`
                                : `Recover ${count(interrupted.length)} interrupted rows`}
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
