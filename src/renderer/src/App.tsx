import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  ApplyProgress,
  DepthMode,
  DepthSource,
  ItemScope,
  RenameItem,
  RenameResult,
  RunInfo,
  ScanResult,
  SmartRuleRequest,
  VerificationLevel,
} from '../../shared/types';
import { MAX_LEVEL, depthCounts, dominantDepth, withinDepth } from '../../shared/depth';
import { Bucket } from './components/Bucket';
import { HistoryPanel } from './components/HistoryPanel';
import { FolderChipIcon, MarkIcon, SearchIcon } from './components/Icons';
import { PreviewViews, VIEW_NOTES, type ViewMode } from './components/PreviewViews';
import { Rail } from './components/Rail';
import {
  branchTargets,
  boxState,
  buildTree,
  computeStats,
  depthFromExample,
  expandableKeys,
  isSelectable,
  isTarget,
  matchesFilter,
  pruneTree,
  type Plan,
  type TreeNode,
} from './lib/preview';
import { count } from './lib/format';

const DEFAULT_RULE = '^(?<base>.+)_[0-9a-f]{6}$';

type Theme = 'paper' | 'darkroom';
type Depth = { mode: DepthMode; level: number; source: DepthSource };
type Notice = { kind: 'ok' | 'warn' | 'error'; text: string };
type Busy = 'scan' | 'apply' | 'revert' | 'rule' | null;

function readTheme(): Theme {
  try {
    return localStorage.getItem('renamer-theme') === 'darkroom' ? 'darkroom' : 'paper';
  } catch {
    return 'paper';
  }
}

export default function App() {
  const [theme, setTheme] = useState<Theme>(readTheme);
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
  const [depth, setDepth] = useState<Depth>({ mode: 'from', level: 1, source: 'auto' });
  const [scan, setScan] = useState<ScanResult | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState('');
  const [view, setView] = useState<ViewMode>('tree');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [tab, setTab] = useState<'workspace' | 'history'>('workspace');
  const [busy, setBusy] = useState<Busy>(null);
  const [progress, setProgress] = useState<ApplyProgress | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [runs, setRuns] = useState<RunInfo[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem('renamer-theme', theme);
    } catch {
      // A locked-down profile is not a reason to break the switch.
    }
  }, [theme]);

  useEffect(() => {
    void window.renamer.getAppVersion().then(setVersion).catch(() => setVersion(''));
  }, []);

  useEffect(() => window.renamer.onApplyProgress(setProgress), []);

  /**
   * Scan unbounded, then bound what is offered.
   *
   * Traversal has to be unbounded even when only a deep level is renamed,
   * because the shallow ancestors are containers and the deeper items are
   * context. Bounding the scan instead would make the stepper require a
   * rescan, so the window is applied here, in the one shared predicate.
   */
  const runScan = useCallback(
    async (
      target: string,
      activePattern: string,
      activeScope: ItemScope,
      depthState: Depth,
      keepNotice = false,
    ) => {
      setBusy('scan');
      // A rescan after apply/revert must not erase the run's own report.
      if (!keepNotice) setNotice(null);
      try {
        const result = await window.renamer.scan({
          rootPath: target,
          pattern: activePattern.trim() || undefined,
          scope: activeScope,
        });

        // Learn the level only while the level is still the app's guess. A
        // manual or example-derived level is a decision and must survive a
        // rescan.
        let nextDepth = depthState;
        if (
          depthState.source === 'auto' ||
          depthState.source === 'scan' ||
          depthState.source === 'unclear'
        ) {
          const winner = dominantDepth(depthCounts(result.items));
          if (winner === null) {
            const hasMatches = result.items.some((item) => item.matched);
            // Never carry a previous folder's number into this one. A tie is
            // not a decision: fail open at level 1 and say so in the rail.
            nextDepth = {
              ...depthState,
              level: 1,
              source: hasMatches ? 'unclear' : 'auto',
            };
          } else {
            nextDepth = { ...depthState, level: winner, source: 'scan' };
          }
        }

        const blocked = new Set(
          [...result.collisions, ...result.existing].map((item) => item.oldPath),
        );

        setDepth(nextDepth);
        setScan(result);
        setSelected(
          new Set(
            result.items
              .filter(
                (item) =>
                  isSelectable(item, blocked) &&
                  withinDepth(item.depth, nextDepth.level, nextDepth.mode),
              )
              .map((item) => item.oldPath),
          ),
        );
        setExpanded(
          new Set(expandableKeys(buildTree(result.rootPath, result.items), 2)),
        );

        if (result.error) {
          setNotice({ kind: 'error', text: result.error });
        } else if (result.items.length === 0) {
          setNotice({ kind: 'warn', text: 'Nothing found in that folder.' });
        }
      } catch (cause) {
        setNotice({
          kind: 'error',
          text: cause instanceof Error ? cause.message : String(cause),
        });
      } finally {
        setBusy(null);
      }
    },
    [],
  );

  const openFolder = useCallback(
    async (picked: string) => {
      // A new folder means a new shape; drop the old numbers and learn again.
      const fresh: Depth = { mode: depth.mode, level: 1, source: 'auto' };

      setRootPath(picked);
      setScan(null);
      setSelected(new Set());
      setExpanded(new Set());
      setDepth(fresh);
      await runScan(picked, pattern, scope, fresh);
    },
    [depth.mode, pattern, scope, runScan],
  );

  const pickFolder = async () => {
    const picked = await window.renamer.pickFolder();
    if (!picked) return;
    await openFolder(picked);
  };

  // Dev-only hook for the UI probe: opens a folder without the native picker.
  // Vite replaces import.meta.env.DEV with false in a production build, so the
  // block is dropped from the shipped bundle.
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const testWindow = window as typeof window & {
      __renamerOpenFolder?: (path: string) => Promise<void>;
    };
    testWindow.__renamerOpenFolder = openFolder;
    return () => {
      delete testWindow.__renamerOpenFolder;
    };
  }, [openFolder]);

  const rescan = () => {
    if (!rootPath) return;
    void runScan(rootPath, pattern, scope, depth);
  };

  // Scope is a scan parameter, so changing it must not leave a preview that
  // was built under the old one. Depth is not: it is applied to the result.
  const changeScope = (next: ItemScope) => {
    setScope(next);
    if (rootPath) void runScan(rootPath, pattern, next, depth);
  };

  const inferRule = async () => {
    const filled = examples.filter((e) => e.current.trim() && e.desired.trim());
    if (filled.length === 0) return;

    setBusy('rule');
    try {
      let chosen: string | null = null;
      const single = await window.renamer.generateRule(filled[0]);
      if (single) {
        chosen = single;
      } else if (filled.length >= 2) {
        chosen = await window.renamer.generateRuleFromExamples(filled);
      }

      if (!chosen) {
        setInferred(null);
        setAmbiguous(true);
        return;
      }

      setPattern(chosen);
      setInferred(chosen);
      setAmbiguous(false);

      // A path-shaped example carries a real level. A bare name cannot say
      // where it lives, so it leaves the window alone.
      const fromExample = depthFromExample(filled[0].current, rootPath);
      const nextDepth: Depth =
        fromExample !== null ? { ...depth, level: fromExample, source: 'example' } : depth;
      if (fromExample !== null) setDepth(nextDepth);

      // A new rule with an old preview would be a lie; rescan it.
      if (rootPath) await runScan(rootPath, chosen, scope, nextDepth);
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
            // The edit is the fix for this row's conflict. Main re-checks the
            // target before renaming, so clearing it here cannot overwrite data.
            collisions: previous.collisions.filter(
              (candidate) => candidate.oldPath !== item.oldPath,
            ),
            existing: previous.existing.filter(
              (candidate) => candidate.oldPath !== item.oldPath,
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

  const setMany = (items: RenameItem[], want: boolean) => {
    setSelected((previous) => {
      const next = new Set(previous);
      for (const item of items) {
        if (want) next.add(item.oldPath);
        else next.delete(item.oldPath);
      }
      return next;
    });
  };

  const toggleOne = (item: RenameItem) => {
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(item.oldPath)) next.delete(item.oldPath);
      else next.add(item.oldPath);
      return next;
    });
  };

  const inWindow = useMemo(
    () =>
      scan
        ? scan.items.filter((item) => withinDepth(item.depth, depth.level, depth.mode))
        : [],
    [scan, depth],
  );

  // Conflicts outside the window are not shown, so counting them would claim
  // work the user cannot see or clear. Window them exactly like the rows.
  const windowCollisions = useMemo(
    () =>
      scan
        ? scan.collisions.filter((item) =>
            withinDepth(item.depth, depth.level, depth.mode),
          )
        : [],
    [scan, depth],
  );
  const windowExisting = useMemo(
    () =>
      scan
        ? scan.existing.filter((item) =>
            withinDepth(item.depth, depth.level, depth.mode),
          )
        : [],
    [scan, depth],
  );

  const blocked = useMemo(
    () =>
      new Set([...windowCollisions, ...windowExisting].map((item) => item.oldPath)),
    [windowCollisions, windowExisting],
  );

  const plan: Plan = useMemo(
    () => ({
      blocked,
      selected,
      depthLevel: depth.level,
      depthMode: depth.mode,
    }),
    [blocked, selected, depth],
  );

  const needle = filter.trim().toLowerCase();
  const visible = useMemo(
    () => inWindow.filter((item) => matchesFilter(item, needle)),
    [inWindow, needle],
  );
  const targets = useMemo(() => visible.filter((item) => isTarget(item, plan)), [visible, plan]);
  const outliers = useMemo(() => visible.filter((item) => !item.matched), [visible]);

  /** Everything the window admits, regardless of the filter. Drives the footer. */
  const windowTargets = useMemo(
    () => inWindow.filter((item) => isTarget(item, plan)),
    [inWindow, plan],
  );
  const activeSelection = useMemo(
    () => windowTargets.filter((item) => selected.has(item.oldPath)),
    [windowTargets, selected],
  );

  const tree = useMemo(
    () => (scan ? pruneTree(buildTree(scan.rootPath, scan.items), needle) : []),
    [scan, needle],
  );
  const stats = useMemo(() => computeStats(tree, plan), [tree, plan]);

  const toggleBranch = (node: TreeNode) => {
    const want = boxState(node, stats, plan) !== 'on';
    setMany(branchTargets(node, plan), want);
  };

  const readyCount = windowTargets.length;
  const needCount = useMemo(() => inWindow.filter((item) => !item.matched).length, [inWindow]);
  const failedCount = useMemo(
    () => inWindow.filter((item) => item.status === 'FAILED').length,
    [inWindow],
  );
  const conflictCount = blocked.size;

  const apply = async () => {
    if (!scan || activeSelection.length === 0) return;

    setBusy('apply');
    setNotice(null);
    setProgress({ done: 0, total: activeSelection.length, current: '' });
    try {
      const result: RenameResult = await window.renamer.apply({
        rootPath: scan.rootPath,
        items: activeSelection,
        verificationLevel: level,
      });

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
            result.verification ? `Verified ${count(result.verification.checked)} — content intact. ` : ''
          }Undo script written.`,
        });
      }

      await runScan(scan.rootPath, pattern, scope, depth, true);
    } catch (cause) {
      setNotice({
        kind: 'error',
        text: cause instanceof Error ? cause.message : String(cause),
      });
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
        await runScan(rootPath, pattern, scope, depth, true);
      }
    } catch (cause) {
      setNotice({
        kind: 'error',
        text: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      setBusy(null);
    }
  };

  const pathMatch = /^([A-Za-z]:\\?)(.*)$/.exec(rootPath);
  const drive = pathMatch?.[1] ?? '';
  const rest = pathMatch?.[2] ?? rootPath;

  return (
    <div className="app">
      <header>
        <div className="brand">
          <div className="mark" aria-hidden="true">
            <MarkIcon />
          </div>
          <span className="brand-name">Renamer</span>
          {version && <span className="ver">v{version}</span>}
        </div>

        <button
          type="button"
          className="path"
          disabled={!rootPath}
          title={rootPath ? 'Show this folder in Explorer' : 'No folder chosen yet'}
          onClick={() => {
            if (rootPath) void window.renamer.revealPath(rootPath);
          }}
        >
          <FolderChipIcon />
          <span>
            {rootPath ? (
              <>
                {drive}
                <span className="dim">{rest}</span>
              </>
            ) : (
              <span className="dim">Pick a folder</span>
            )}
          </span>
        </button>

        <div className="grow" />

        <div className="switch" role="group" aria-label="Palette">
          <button
            type="button"
            aria-pressed={theme === 'paper'}
            onClick={() => setTheme('paper')}
          >
            Paper
          </button>
          <button
            type="button"
            aria-pressed={theme === 'darkroom'}
            onClick={() => setTheme('darkroom')}
          >
            Darkroom
          </button>
        </div>

        <button
          type="button"
          className="ghost"
          disabled={busy !== null}
          onClick={() => void pickFolder()}
        >
          {rootPath ? 'Change folder' : 'Choose folder'}
        </button>
      </header>

      <div className="body">
        <Rail
          scope={scope}
          onScope={changeScope}
          ruleMode={ruleMode}
          onRuleMode={setRuleMode}
          pattern={pattern}
          onPattern={setPattern}
          examples={examples}
          onExamples={setExamples}
          onInfer={() => void inferRule()}
          inferred={inferred}
          ambiguous={ambiguous}
          depthMode={depth.mode}
          depthLevel={depth.level}
          depthSource={depth.source}
          onDepthMode={(mode) =>
            setDepth((previous) => ({ ...previous, mode, source: 'manual' }))
          }
          onDepthStep={(delta) =>
            setDepth((previous) => ({
              ...previous,
              level: Math.min(MAX_LEVEL, Math.max(1, previous.level + delta)),
              source: 'manual',
            }))
          }
          safety={level}
          onSafety={setLevel}
          outlierMode={outlierMode}
          onOutlierMode={setOutlierMode}
          busy={busy !== null}
          depthLocked={busy === 'apply' || busy === 'revert'}
        />

        <main>
          <div className="head">
            <div>
              <h1>{tab === 'workspace' ? 'Preview' : 'History'}</h1>
              <p>
                {tab === 'workspace' ? (
                  rootPath ? (
                    <>
                      <b>{count(readyCount)}</b> targets · {rootPath}
                    </>
                  ) : (
                    <>no folder scanned</>
                  )
                ) : (
                  <>Undo any run from its journal</>
                )}
              </p>
            </div>

            <div className="tabs" role="tablist" aria-label="Section">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'workspace'}
                onClick={() => setTab('workspace')}
              >
                Preview
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'history'}
                onClick={() => setTab('history')}
              >
                Undo history
              </button>
            </div>

            {tab === 'workspace' && scan && (
              <div className="counts">
                <span className="count ok">
                  <i aria-hidden="true" />
                  <em>{count(readyCount)}</em> ready
                </span>
                {needCount > 0 && (
                  <span className="count warn">
                    <i aria-hidden="true" />
                    <em>{count(needCount)}</em> need you
                  </span>
                )}
                {conflictCount + failedCount > 0 && (
                  <span className="count danger">
                    <i aria-hidden="true" />
                    <em>{count(conflictCount + failedCount)}</em> blocked
                  </span>
                )}
              </div>
            )}
          </div>

          <div className="stack">
            {notice && <div className={`notice ${notice.kind}`}>{notice.text}</div>}

            {tab === 'history' ? (
              <div className="sheet history-sheet">
                <HistoryPanel
                  runs={runs}
                  loading={runsLoading}
                  busy={busy !== null}
                  onRefresh={() => rootPath && void loadRuns(rootPath)}
                  onRevert={(run) => void revert(run)}
                  readRun={(logPath) => window.renamer.readRun({ logPath })}
                />
              </div>
            ) : !scan ? (
              <div className="empty" style={{ flex: 1, marginBottom: 0 }}>
                <div className="empty-mark" aria-hidden="true">
                  <MarkIcon />
                </div>
                <h2>Pick a folder to begin</h2>
                <p>
                  Renamer reads the names, shows exactly what it would do, and touches nothing
                  until you press Rename. Every run writes a CSV journal and an undo script into{' '}
                  <code>_rename_logs</code>.
                </p>
                <button type="button" className="primary" onClick={() => void pickFolder()}>
                  Choose folder
                </button>
                <ol className="empty-steps">
                  <li>
                    <b>1</b> Choose folder
                  </li>
                  <li>
                    <b>2</b> Review the preview
                  </li>
                  <li>
                    <b>3</b> Rename
                  </li>
                </ol>
              </div>
            ) : (
              <>
                {(conflictCount > 0 || failedCount > 0) && (
                  <div className="notice error">
                    {windowCollisions.length > 0 &&
                      `${count(windowCollisions.length)} row(s) would land on the same name as another row. `}
                    {windowExisting.length > 0 &&
                      `${count(windowExisting.length)} target name(s) already exist on disk. `}
                    {failedCount > 0 &&
                      `${count(failedCount)} name(s) are not valid Windows names. `}
                    These rows are unticked — clear the conflict before renaming.
                  </div>
                )}

                <div className="bar">
                  <div className="seg views" role="tablist" aria-label="View">
                    {(['list', 'tree', 'diff', 'paths'] as const).map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        role="tab"
                        aria-selected={view === mode}
                        onClick={() => setView(mode)}
                      >
                        {mode[0].toUpperCase() + mode.slice(1)}
                      </button>
                    ))}
                  </div>

                  <label className="search">
                    <SearchIcon />
                    <input
                      type="search"
                      placeholder="Filter"
                      aria-label="Filter"
                      spellCheck={false}
                      value={filter}
                      onChange={(event) => setFilter(event.target.value)}
                    />
                  </label>

                  <span className="mode-note">{VIEW_NOTES[view]}</span>

                  <div className="bar-right">
                    <button
                      type="button"
                      className="quiet"
                      disabled={busy !== null}
                      onClick={rescan}
                    >
                      {busy === 'scan' ? 'Scanning…' : 'Rescan'}
                    </button>
                    <button
                      type="button"
                      className="quiet"
                      title="Select every target the depth window admits"
                      disabled={busy !== null || windowTargets.length === 0}
                      onClick={() => setMany(windowTargets, true)}
                    >
                      Select window
                    </button>
                    <button
                      type="button"
                      className="quiet"
                      disabled={busy !== null || activeSelection.length === 0}
                      onClick={() => setMany(windowTargets, false)}
                    >
                      Clear
                    </button>
                  </div>
                </div>

                <div className="sheet">
                  <PreviewViews
                    view={view}
                    tree={tree}
                    targets={targets}
                    outliers={outliers}
                    inline={outlierMode === 'inline'}
                    plan={plan}
                    stats={stats}
                    expanded={expanded}
                    rootPath={scan.rootPath}
                    onToggleItem={toggleOne}
                    onToggleBranch={toggleBranch}
                    onToggleRow={toggleOne}
                    onExpand={(key) =>
                      setExpanded((previous) => {
                        const next = new Set(previous);
                        if (next.has(key)) next.delete(key);
                        else next.add(key);
                        return next;
                      })
                    }
                    onEdit={editName}
                    onSetMany={setMany}
                  />
                </div>
              </>
            )}
          </div>

          {tab === 'workspace' && scan && (
            <>
              {outlierMode === 'bucket' && (
                <Bucket items={outliers} busy={busy !== null} onEdit={editName} />
              )}

              <div className="footer">
                {busy === 'apply' && progress ? (
                  <div className="progress">
                    <div className="progress-label">
                      <span>
                        {progress.done >= progress.total
                          ? 'Verifying contents…'
                          : progress.current
                            ? `Renaming ${progress.current}`
                            : 'Starting…'}
                      </span>
                      <span>
                        {count(progress.done)} / {count(progress.total)}
                      </span>
                    </div>
                    <div
                      className="progress-track"
                      role="progressbar"
                      aria-valuemin={0}
                      aria-valuemax={progress.total}
                      aria-valuenow={progress.done}
                    >
                      <div
                        className="progress-fill"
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
                ) : (
                  <span className="lede">
                    <b>{count(activeSelection.length)}</b> of {count(windowTargets.length)} selected
                    <small>
                      {level === 'deep'
                        ? 'Deep MD5'
                        : level === 'verification'
                          ? 'Verified'
                          : 'Standard'}{' '}
                      · journal and undo script are written before the first rename.
                    </small>
                  </span>
                )}

                <div className="grow" />

                <button
                  type="button"
                  className="primary"
                  disabled={activeSelection.length === 0 || busy !== null}
                  onClick={() => void apply()}
                >
                  {busy === 'apply'
                    ? 'Renaming…'
                    : `Rename ${count(activeSelection.length)} ${
                        activeSelection.length === 1 ? 'item' : 'items'
                      }`}
                </button>
              </div>
            </>
          )}
        </main>
      </div>
    </div>
  );
}
