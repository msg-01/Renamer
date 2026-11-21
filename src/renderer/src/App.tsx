import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  ApplyProgress,
  ItemScope,
  RenameItem,
  RenameResult,
  RunInfo,
  ScanResult,
  SmartRuleRequest,
  VerificationLevel,
} from '../../shared/types';
import { LevelPicker, ScopePicker, Segmented, Section } from './components/Controls';
import { HistoryPanel } from './components/HistoryPanel';
import { PreviewTable } from './components/PreviewTable';
import { RulePanel } from './components/RulePanel';
import { count } from './lib/format';

const DEFAULT_RULE = '^(?<base>.+)_[0-9a-f]{6}$';

/** Rendering 70k DOM rows would freeze the window; filtering narrows it. */
const MAX_ROWS = 400;

type Notice = { kind: 'ok' | 'warn' | 'error'; text: string };
type Busy = 'scan' | 'apply' | 'revert' | 'rule' | null;

function safePaths(result: ScanResult): Set<string> {
  const blocked = new Set(
    [...result.collisions, ...result.existing].map((item) => item.oldPath),
  );
  return new Set(
    result.items
      .filter((item) => item.status === 'PENDING' && item.matched && !blocked.has(item.oldPath))
      .map((item) => item.oldPath),
  );
}

function matchesFilter(item: RenameItem, needle: string): boolean {
  if (!needle) return true;
  const haystack = `${item.oldName}\n${item.newName}\n${item.oldPath}`.toLowerCase();
  return haystack.includes(needle);
}

export default function App() {
  const [version, setVersion] = useState('');
  const [rootPath, setRootPath] = useState('');
  const [scope, setScope] = useState<ItemScope>('folders');
  const [ruleMode, setRuleMode] = useState<'smart' | 'regex'>('smart');
  const [pattern, setPattern] = useState(DEFAULT_RULE);
  const [examples, setExamples] = useState<SmartRuleRequest[]>([{ current: '', desired: '' }]);
  const [inferred, setInferred] = useState<string | null>(null);
  const [ambiguous, setAmbiguous] = useState(false);
  const [outlierMode, setOutlierMode] = useState<'bucket' | 'inline'>('bucket');
  const [level, setLevel] = useState<VerificationLevel>('verification');
  const [scan, setScan] = useState<ScanResult | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState('');
  const [tab, setTab] = useState<'workspace' | 'history'>('workspace');
  const [busy, setBusy] = useState<Busy>(null);
  const [progress, setProgress] = useState<ApplyProgress | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [lastResult, setLastResult] = useState<RenameResult | null>(null);
  const [runs, setRuns] = useState<RunInfo[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);

  useEffect(() => {
    void window.renamer.getAppVersion().then(setVersion).catch(() => setVersion(''));
  }, []);

  useEffect(() => window.renamer.onApplyProgress(setProgress), []);

  const runScan = useCallback(
    async (target: string, activePattern: string, activeScope: ItemScope) => {
      setBusy('scan');
      setNotice(null);
      try {
        const result = await window.renamer.scan({
          rootPath: target,
          pattern: activePattern.trim() || undefined,
          scope: activeScope,
        });
        setScan(result);
        setSelected(safePaths(result));
        if (result.error) {
          setNotice({ kind: 'error', text: result.error });
        } else if (result.items.length === 0) {
          setNotice({ kind: 'warn', text: 'Nothing found in that folder.' });
        }
      } catch (cause) {
        setNotice({ kind: 'error', text: cause instanceof Error ? cause.message : String(cause) });
      } finally {
        setBusy(null);
      }
    },
    [],
  );

  const pickFolder = async () => {
    const picked = await window.renamer.pickFolder();
    if (!picked) return;
    setRootPath(picked);
    setScan(null);
    setLastResult(null);
    setSelected(new Set());
    await runScan(picked, pattern, scope);
  };

  const inferRule = async () => {
    const filled = examples.filter((e) => e.current.trim() && e.desired.trim());
    if (filled.length === 0) return;

    setBusy('rule');
    try {
      const single = await window.renamer.generateRule(filled[0]);
      if (single) {
        setPattern(single);
        setInferred(single);
        setAmbiguous(false);
        return;
      }

      if (filled.length >= 2) {
        const multi = await window.renamer.generateRuleFromExamples(filled);
        if (multi) {
          setPattern(multi);
          setInferred(multi);
          setAmbiguous(false);
          return;
        }
      }

      setInferred(null);
      setAmbiguous(true);
    } finally {
      setBusy(null);
    }
  };

  const editName = (item: RenameItem, newName: string) => {
    const meaningful = newName !== item.oldName;

    setScan((previous) =>
      previous
        ? {
            ...previous,
            items: previous.items.map((candidate) =>
              candidate.oldPath === item.oldPath
                ? {
                    ...candidate,
                    newName,
                    matched: meaningful,
                    status: meaningful ? 'PENDING' : 'SKIPPED',
                    error: meaningful ? undefined : 'Does not match the rule',
                  }
                : candidate,
            ),
          }
        : previous,
    );

    setSelected((previous) => {
      const next = new Set(previous);
      if (meaningful) next.add(item.oldPath);
      else next.delete(item.oldPath);
      return next;
    });
  };

  const toggle = (oldPath: string) => {
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(oldPath)) next.delete(oldPath);
      else next.add(oldPath);
      return next;
    });
  };

  const filtered = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return (scan?.items ?? []).filter((item) => matchesFilter(item, needle));
  }, [scan, filter]);

  const bucket = useMemo(() => filtered.filter((item) => !item.matched), [filtered]);
  const mainRows = useMemo(
    () => (outlierMode === 'inline' ? filtered : filtered.filter((item) => item.matched)),
    [filtered, outlierMode],
  );

  const readyCount = scan?.items.filter((item) => item.status === 'PENDING' && item.matched).length ?? 0;
  const outlierCount = scan?.items.filter((item) => !item.matched).length ?? 0;
  const blockedCount = scan?.items.filter((item) => item.status === 'FAILED').length ?? 0;

  const setAll = (checked: boolean, rows: RenameItem[]) => {
    const togglable = rows.filter((item) => item.status !== 'FAILED' && item.matched);
    setSelected((previous) => {
      const next = new Set(previous);
      for (const item of togglable) {
        if (checked) next.add(item.oldPath);
        else next.delete(item.oldPath);
      }
      return next;
    });
  };

  const apply = async () => {
    if (!scan) return;
    const items = scan.items.filter((item) => selected.has(item.oldPath));
    if (items.length === 0) return;

    setBusy('apply');
    setNotice(null);
    setProgress({ done: 0, total: items.length, current: '' });
    try {
      const result = await window.renamer.apply({
        rootPath: scan.rootPath,
        items,
        verificationLevel: level,
      });
      setLastResult(result);

      if (result.error) {
        setNotice({ kind: 'error', text: result.error });
      } else if (result.verification && !result.verification.ok) {
        setNotice({
          kind: 'error',
          text: `Renamed ${count(result.renamedCount)}, but verification found ${result.verification.problems.length} problem(s): ${result.verification.problems.slice(0, 3).join(' · ')}`,
        });
      } else if (result.failedCount > 0) {
        setNotice({
          kind: 'warn',
          text: `Renamed ${count(result.renamedCount)}, ${count(result.failedCount)} failed, ${count(result.skippedCount)} skipped.`,
        });
      } else {
        setNotice({
          kind: 'ok',
          text: `Renamed ${count(result.renamedCount)} ${result.renamedCount === 1 ? 'item' : 'items'}. ${
            result.verification
              ? `Verified ${count(result.verification.checked)} — content intact. `
              : ''
          }Undo script written.`,
        });
      }

      await runScan(scan.rootPath, pattern, scope);
    } catch (cause) {
      setNotice({ kind: 'error', text: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setBusy(null);
      setProgress(null);
    }
  };

  const loadRuns = useCallback(async (target: string) => {
    setRunsLoading(true);
    try {
      setRuns(await window.renamer.listRuns(target));
    } finally {
      setRunsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (tab === 'history' && rootPath) void loadRuns(rootPath);
  }, [tab, rootPath, loadRuns]);

  const revert = async (run: RunInfo) => {
    setBusy('revert');
    setNotice(null);
    try {
      const result = await window.renamer.revert({ logPath: run.logPath });
      setLastResult(result);
      if (result.error) {
        setNotice({ kind: 'error', text: result.error });
      } else {
        setNotice({
          kind: result.failedCount > 0 ? 'warn' : 'ok',
          text: `Reverted ${count(result.renamedCount)} rename(s)${
            result.failedCount > 0 ? `, ${count(result.failedCount)} failed` : ''
          }.`,
        });
      }
      if (rootPath) {
        await loadRuns(rootPath);
        await runScan(rootPath, pattern, scope);
      }
    } catch (cause) {
      setNotice({ kind: 'error', text: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setBusy(null);
    }
  };

  const noticeTone =
    notice?.kind === 'error'
      ? 'border-red-500/40 bg-red-500/10 text-red-200'
      : notice?.kind === 'warn'
        ? 'border-amber-500/40 bg-amber-500/10 text-amber-100'
        : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-100';

  return (
    <div className="min-h-screen bg-slate-950 text-slate-200">
      <header className="border-b border-slate-800 bg-slate-900/40">
        <div className="mx-auto flex max-w-[1500px] flex-wrap items-center gap-3 px-5 py-3">
          <div className="flex items-baseline gap-2">
            <span className="text-[15px] font-semibold tracking-tight text-slate-100">Renamer</span>
            <span className="text-[10px] font-medium uppercase tracking-[0.2em] text-emerald-400">
              safe bulk rename
            </span>
          </div>

          <div className="ml-auto flex items-center gap-2">
            {rootPath && (
              <button
                type="button"
                onClick={() => void window.renamer.revealPath(rootPath)}
                className="max-w-[360px] truncate rounded-md border border-slate-700 bg-slate-950/60 px-2.5 py-1.5 font-mono text-[11px] text-slate-400 hover:text-slate-200"
                title="Show this folder in Explorer"
              >
                {rootPath}
              </button>
            )}
            <button
              type="button"
              onClick={() => void pickFolder()}
              disabled={busy !== null}
              className="rounded-md bg-emerald-500 px-3 py-1.5 text-[12px] font-semibold text-slate-950 transition-colors hover:bg-emerald-400 disabled:opacity-50"
            >
              {rootPath ? 'Change folder' : 'Choose folder'}
            </button>
            {version && <span className="font-mono text-[10px] text-slate-600">v{version}</span>}
          </div>
        </div>
      </header>

      <div className="mx-auto grid max-w-[1500px] gap-4 px-5 py-4 lg:grid-cols-[340px_1fr]">
        <aside className="space-y-3">
          <ScopePicker value={scope} onChange={setScope} disabled={busy !== null} />
          <RulePanel
            mode={ruleMode}
            onMode={setRuleMode}
            pattern={pattern}
            onPattern={setPattern}
            examples={examples}
            onExamples={setExamples}
            onInfer={() => void inferRule()}
            inferred={inferred}
            ambiguous={ambiguous}
            busy={busy !== null}
          />
          <LevelPicker value={level} onChange={setLevel} disabled={busy !== null} />

          <Section
            title="Show non-matching"
            hint="Items the rule cannot explain. They are never renamed unless you edit them."
          >
            <Segmented<'bucket' | 'inline'>
              value={outlierMode}
              onChange={setOutlierMode}
              options={[
                { value: 'bucket', label: 'Bucket', hint: 'Separate "needs attention" list' },
                { value: 'inline', label: 'Inline', hint: 'Highlighted in the main table' },
              ]}
            />
          </Section>

          <button
            type="button"
            onClick={() => void runScan(rootPath, pattern, scope)}
            disabled={!rootPath || busy !== null}
            className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-[12.5px] font-semibold text-slate-200 hover:border-emerald-500/50 hover:text-emerald-200 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {busy === 'scan' ? 'Scanning…' : 'Scan again'}
          </button>
        </aside>

        <main className="min-w-0">
          <div className="mb-3 flex items-center gap-1 rounded-lg bg-slate-900/60 p-1 ring-1 ring-slate-800">
            {(
              [
                ['workspace', 'Workspace'],
                ['history', 'Undo history'],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                onClick={() => setTab(value)}
                className={[
                  'rounded-md px-3 py-1.5 text-[12px] font-medium transition-colors',
                  tab === value
                    ? 'bg-slate-800 text-slate-100'
                    : 'text-slate-400 hover:text-slate-200',
                ].join(' ')}
              >
                {label}
              </button>
            ))}
            {tab === 'workspace' && scan && (
              <div className="ml-auto flex flex-wrap items-center gap-1.5 pr-1 text-[10.5px]">
                <span className="rounded-full bg-emerald-500/10 px-2 py-0.5 text-emerald-300">
                  {count(readyCount)} ready
                </span>
                {outlierCount > 0 && (
                  <span className="rounded-full bg-amber-500/10 px-2 py-0.5 text-amber-300">
                    {count(outlierCount)} no match
                  </span>
                )}
                {scan.collisions.length > 0 && (
                  <span className="rounded-full bg-red-500/10 px-2 py-0.5 text-red-300">
                    {count(scan.collisions.length)} collisions
                  </span>
                )}
                {scan.existing.length > 0 && (
                  <span className="rounded-full bg-red-500/10 px-2 py-0.5 text-red-300">
                    {count(scan.existing.length)} targets exist
                  </span>
                )}
                {blockedCount > 0 && (
                  <span className="rounded-full bg-red-500/10 px-2 py-0.5 text-red-300">
                    {count(blockedCount)} blocked
                  </span>
                )}
              </div>
            )}
          </div>

          {notice && (
            <div className={`mb-3 rounded-lg border px-3 py-2 text-[12px] leading-5 ${noticeTone}`}>
              {notice.text}
            </div>
          )}

          {tab === 'workspace' ? (
            !scan ? (
              <div className="flex h-[420px] flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-slate-800 text-center">
                <p className="text-[14px] font-medium text-slate-300">Pick a folder to begin</p>
                <p className="max-w-sm text-[12px] leading-5 text-slate-500">
                  Nothing is touched until you press Rename. Every run writes a CSV journal and a
                  PowerShell undo script into <span className="font-mono">_rename_logs</span>.
                </p>
                <button
                  type="button"
                  onClick={() => void pickFolder()}
                  className="mt-1 rounded-md bg-emerald-500 px-3 py-1.5 text-[12px] font-semibold text-slate-950 hover:bg-emerald-400"
                >
                  Choose folder
                </button>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    value={filter}
                    onChange={(event) => setFilter(event.target.value)}
                    placeholder="Filter by name or path"
                    spellCheck={false}
                    className="min-w-[220px] flex-1 rounded-md border border-slate-700 bg-slate-950/70 px-2.5 py-1.5 text-[12px] text-slate-100 placeholder:text-slate-600 focus:border-emerald-500/60 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setAll(true, mainRows)}
                    className="rounded-md border border-slate-700 px-2.5 py-1.5 text-[11.5px] text-slate-300 hover:bg-slate-800"
                  >
                    Select all
                  </button>
                  <button
                    type="button"
                    onClick={() => setAll(false, mainRows)}
                    className="rounded-md border border-slate-700 px-2.5 py-1.5 text-[11.5px] text-slate-300 hover:bg-slate-800"
                  >
                    Clear
                  </button>
                </div>

                {(scan.collisions.length > 0 || scan.existing.length > 0) && (
                  <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-[11.5px] leading-5 text-red-200">
                    {scan.collisions.length > 0 &&
                      `${count(scan.collisions.length)} row(s) would land on the same name as another row. `}
                    {scan.existing.length > 0 &&
                      `${count(scan.existing.length)} target name(s) already exist on disk. `}
                    These rows are unticked — clear the conflict before renaming.
                  </div>
                )}

                <PreviewTable
                  items={mainRows}
                  selected={selected}
                  onToggle={toggle}
                  onToggleAll={(checked) => setAll(checked, mainRows)}
                  onEditName={(oldPath, newName) => {
                    const item = scan.items.find((candidate) => candidate.oldPath === oldPath);
                    if (item) editName(item, newName);
                  }}
                  rootPath={scan.rootPath}
                  cap={MAX_ROWS}
                  empty={
                    outlierMode === 'bucket'
                      ? 'No rows match the rule in this folder.'
                      : 'Nothing to show.'
                  }
                />

                {outlierMode === 'bucket' && bucket.length > 0 && (
                  <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-2.5">
                    <p className="px-1 pb-2 text-[11px] font-semibold uppercase tracking-[0.16em] text-amber-300/90">
                      Needs attention · {count(bucket.length)}
                    </p>
                    <PreviewTable
                      items={bucket}
                      selected={selected}
                      onToggle={toggle}
                      onToggleAll={(checked) => setAll(checked, bucket)}
                      onEditName={(oldPath, newName) => {
                        const item = scan.items.find((candidate) => candidate.oldPath === oldPath);
                        if (item) editName(item, newName);
                      }}
                      rootPath={scan.rootPath}
                      cap={MAX_ROWS}
                      empty="Nothing needs attention."
                    />
                  </div>
                )}

                <div className="sticky bottom-0 flex flex-wrap items-center gap-3 rounded-xl border border-slate-800 bg-slate-900/95 px-3 py-2.5 backdrop-blur">
                  {busy === 'apply' && progress && (
                    <div className="w-full">
                      <div className="mb-1 flex items-center justify-between gap-3 text-[10.5px] text-slate-400">
                        <span className="truncate">
                          {progress.done >= progress.total
                            ? 'Verifying contents…'
                            : progress.current
                              ? `Renaming ${progress.current}`
                              : 'Starting…'}
                        </span>
                        <span className="shrink-0 font-mono text-slate-500">
                          {count(progress.done)} / {count(progress.total)}
                        </span>
                      </div>
                      <div
                        className="h-1 overflow-hidden rounded-full bg-slate-800"
                        role="progressbar"
                        aria-valuemin={0}
                        aria-valuemax={progress.total}
                        aria-valuenow={progress.done}
                      >
                        <div
                          className="h-full rounded-full bg-emerald-500 transition-[width] duration-150"
                          style={{
                            width: `${
                              progress.total === 0
                                ? 0
                                : Math.min(100, (progress.done / progress.total) * 100)
                            }%`,
                          }}
                        />
                      </div>
                    </div>
                  )}
                  <div className="text-[12px] text-slate-400">
                    <span className="font-semibold text-slate-100">{count(selected.size)}</span>{' '}
                    selected ·{' '}
                    {level === 'deep' ? 'Deep MD5' : level === 'verification' ? 'Verified' : 'Standard'}
                    {lastResult && !lastResult.error && (
                      <span className="text-slate-600">
                        {' '}
                        · last run renamed {count(lastResult.renamedCount)}
                      </span>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => void apply()}
                    disabled={selected.size === 0 || busy !== null}
                    className="ml-auto rounded-md bg-emerald-500 px-4 py-2 text-[12.5px] font-semibold text-slate-950 transition-colors hover:bg-emerald-400 disabled:cursor-not-allowed disabled:bg-slate-700 disabled:text-slate-400"
                  >
                    {busy === 'apply'
                      ? 'Renaming…'
                      : `Rename ${count(selected.size)} ${selected.size === 1 ? 'item' : 'items'}`}
                  </button>
                </div>
              </div>
            )
          ) : (
            <HistoryPanel
              runs={runs}
              loading={runsLoading}
              busy={busy !== null}
              onRefresh={() => rootPath && void loadRuns(rootPath)}
              onRevert={(run) => void revert(run)}
              readRun={(logPath) => window.renamer.readRun({ logPath })}
            />
          )}
        </main>
      </div>
    </div>
  );
}
