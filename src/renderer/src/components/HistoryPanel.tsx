import { useRef, useState } from 'react';
import type { RevertPlan, RevertPlanRow, RunInfo } from '../../../shared/types';
import { count, shortDate } from '../lib/format';
import { useWindowedRange } from '../lib/virtual';

/** The file name at the end of a path, without importing `node:path`. */
const nameOf = (target: string): string =>
  target.slice(Math.max(target.lastIndexOf('\\'), target.lastIndexOf('/')) + 1);

/**
 * One virtualized list of revert rows. Journals can hold thousands of rows,
 * so only the visible slice is mounted; selection lives in the parent, which
 * is what makes a row outside the window still revertable.
 */
function RevertList({
  rows,
  selected,
  busy,
  onToggle,
}: {
  rows: RevertPlanRow[];
  selected: Set<string>;
  busy: boolean;
  onToggle: (key: string) => void;
}) {
  const { start, end, rowHeight, rowsRef } = useWindowedRange(rows.length, 'li.rrow', 'history');
  const slice = rows.slice(start, end);

  return (
    <div ref={rowsRef} className="rrows">
      {start > 0 && rowHeight > 0 && (
        <div style={{ height: start * rowHeight }} aria-hidden="true" />
      )}
      <ul className="hist-names">
        {slice.map((row) => (
          <li key={row.key} className="rrow">
            <input
              type="checkbox"
              className="box"
              checked={selected.has(row.key)}
              disabled={busy || Boolean(row.blocked)}
              aria-label={`Select ${nameOf(row.currentPath)}`}
              onChange={() => onToggle(row.key)}
            />
            <span className="from" title={row.currentPath}>
              {nameOf(row.currentPath)}
            </span>
            <span className="sep">→</span>
            <span className="to" title={row.restoreName}>
              {row.restoreName}
            </span>
            {row.status === 'PENDING' && <span className="warn"> interrupted</span>}
            {row.blocked && (
              <span className="bad" title={row.blocked}>
                {' '}
                {row.blocked}
              </span>
            )}
          </li>
        ))}
      </ul>
      {end < rows.length && rowHeight > 0 && (
        <div style={{ height: (rows.length - end) * rowHeight }} aria-hidden="true" />
      )}
    </div>
  );
}

export function HistoryPanel({
  runs,
  loading,
  busy,
  onRefresh,
  onRevert,
  onReapply,
  previewRevert,
}: {
  runs: RunInfo[];
  loading: boolean;
  busy: boolean;
  onRefresh: () => void;
  onRevert: (run: RunInfo, only: string[]) => void;
  /** Feature 62: rebuild the run's request and scan its folder again. */
  onReapply: (run: RunInfo) => void;
  previewRevert: (logPath: string) => Promise<RevertPlan>;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [plan, setPlan] = useState<RevertPlan | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [planLoading, setPlanLoading] = useState(false);
  /** A slow preview for a run the user already closed must not reappear. */
  const ticket = useRef(0);

  const toggle = async (run: RunInfo) => {
    const mine = ++ticket.current;

    if (expanded === run.logPath) {
      setExpanded(null);
      setPlan(null);
      setSelected(new Set());
      return;
    }

    setExpanded(run.logPath);
    setPlan(null);
    setSelected(new Set());
    setPlanLoading(true);
    try {
      const next = await previewRevert(run.logPath);
      if (mine !== ticket.current) return;
      setPlan(next);
      setSelected(new Set(next.rows.filter((row) => !row.blocked).map((row) => row.key)));
    } finally {
      if (mine === ticket.current) setPlanLoading(false);
    }
  };

  const toggleRow = (key: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const rows = plan?.rows ?? [];
  const confirmed = rows.filter((row) => row.status === 'OK');
  const interrupted = rows.filter((row) => row.status === 'PENDING');
  const selectable = rows.filter((row) => !row.blocked);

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

                  {run.recipe && (
                    <button
                      type="button"
                      className="quiet"
                      disabled={busy}
                      title={`Scan ${run.rootPath} again with this run's rule`}
                      onClick={() => onReapply(run)}
                    >
                      Run again
                    </button>
                  )}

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
                    {planLoading ? (
                      <p className="hist-note">Reading journal…</p>
                    ) : rows.length === 0 ? (
                      <p className="hist-note">
                        Nothing in this run can be reverted
                        {plan && plan.missing > 0
                          ? ` — ${count(plan.missing)} interrupted row(s) never landed.`
                          : '.'}
                      </p>
                    ) : (
                      <>
                        {confirmed.length > 0 && (
                          <>
                            <h3>These will be renamed back · {count(confirmed.length)}</h3>
                            <RevertList
                              rows={confirmed}
                              selected={selected}
                              busy={busy}
                              onToggle={toggleRow}
                            />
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
                            <RevertList
                              rows={interrupted}
                              selected={selected}
                              busy={busy}
                              onToggle={toggleRow}
                            />
                          </>
                        )}

                        {plan && plan.missing > 0 && (
                          <p className="hist-note">
                            {count(plan.missing)} interrupted row(s) never landed and are not
                            listed.
                          </p>
                        )}

                        <div className="hist-actions">
                          <button
                            type="button"
                            className="quiet"
                            disabled={busy || selectable.length === 0}
                            onClick={() => setSelected(new Set(selectable.map((row) => row.key)))}
                          >
                            Select all
                          </button>
                          <button
                            type="button"
                            className="quiet"
                            disabled={busy || selected.size === 0}
                            onClick={() => setSelected(new Set())}
                          >
                            Clear
                          </button>
                          <button
                            type="button"
                            className="primary"
                            disabled={busy || selected.size === 0}
                            onClick={() => onRevert(run, Array.from(selected))}
                          >
                            {busy
                              ? 'Reverting…'
                              : `Revert ${count(selected.size)} selected ${
                                  selected.size === 1 ? 'row' : 'rows'
                                }`}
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
