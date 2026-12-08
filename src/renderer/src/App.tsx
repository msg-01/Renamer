import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ApplyProgress,
  DepthMode,
  DepthSource,
  ItemScope,
  RenameItem,
  RenameResult,
  RuleType,
  RunInfo,
  RunRecipeInput,
  ScanResult,
  VerificationLevel,
} from '../../shared/types';
import { MAX_LEVEL, depthCounts, dominantDepth, withinDepth } from '../../shared/depth';
import { checkBatch, isPathProblem, type BatchProblem } from '../../shared/names';
import {
  defaultSettings,
  withRecentFolder,
  type AppSettings,
  type Preset,
} from '../../shared/settings';
import { Bucket } from './components/Bucket';
import { CommandPalette } from './components/CommandPalette';
import { GroupPanel } from './components/GroupPanel';
import { HistoryPanel } from './components/HistoryPanel';
import { FolderChipIcon, FolderIcon, MarkIcon, SearchIcon } from './components/Icons';
import type { Command } from './lib/commands';
import { PreviewViews, VIEW_NOTES, type ViewMode } from './components/PreviewViews';
import { Rail } from './components/Rail';
import {
  branchTargets,
  boxState,
  buildGroups,
  buildTree,
  computeStats,
  depthFromExample,
  expandableKeys,
  isSelectable,
  isTarget,
  matchesFilter,
  pruneTree,
  matchesStatusChips,
  rootOf,
  splitByRoot,
  type Plan,
  type StatusChip,
  type TreeNode,
} from './lib/preview';
import { count, etaLabel } from './lib/format';
import {
  copyStepsToSlot,
  fromSavedRule,
  initialRuleState,
  scanRule,
  slotTypeFor,
  toSavedRule,
  type RuleSlot,
  type RuleState,
} from './lib/rules';

type Theme = 'paper' | 'darkroom';
type Depth = { mode: DepthMode; level: number; source: DepthSource };
type Notice = { kind: 'ok' | 'warn' | 'error'; text: string };
type Busy = 'scan' | 'apply' | 'simulate' | 'revert' | 'rule' | null;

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
  /**
   * Feature 61: the multi-root queue. One root behaves exactly like before;
   * several roots scan one after another and merge into a single preview.
   * `rootPath` stays the primary (first) root for the header and session.
   */
  const [roots, setRoots] = useState<string[]>([]);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [groupsOpen, setGroupsOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [scope, setScope] = useState<ItemScope>('folders');
  const [rules, setRules] = useState<RuleState>(initialRuleState);
  const [outlierMode, setOutlierMode] = useState<'bucket' | 'inline'>('bucket');
  const [level, setLevel] = useState<VerificationLevel>('verification');
  const [depth, setDepth] = useState<Depth>({ mode: 'from', level: 1, source: 'auto' });
  const [scan, setScan] = useState<ScanResult | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState('');
  /** Status chips currently filtering the preview; empty means show everything. */
  const [statusFilter, setStatusFilter] = useState<Set<StatusChip>>(new Set());
  const [view, setView] = useState<ViewMode>('tree');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [tab, setTab] = useState<'workspace' | 'history'>('workspace');
  const [busy, setBusy] = useState<Busy>(null);
  const [progress, setProgress] = useState<ApplyProgress | null>(null);
  /** When the current run's progress began, for the ETA. */
  const progressStart = useRef(0);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [runs, setRuns] = useState<RunInfo[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);
  /** Recent folders for the empty state; mirrors the persisted list. */
  const [recents, setRecents] = useState<string[]>([]);
  /** Saved rule presets; mirrors the persisted list. */
  const [presets, setPresets] = useState<Preset[]>([]);
  /** Row height in the preview; persisted with the settings. */
  const [density, setDensity] = useState<'comfortable' | 'compact'>('comfortable');
  /** Names the scan must never offer; mirrors the persisted list. */
  const [protectedNames, setProtectedNames] = useState<string[]>([]);
  const [protectOpen, setProtectOpen] = useState(false);
  const [protectDraft, setProtectDraft] = useState('');
  /** Latest edit per row, so a slow target check cannot resurrect an old one. */
  const editTicket = useRef(0);
  /** The newest scan owns the preview; a slow earlier scan is discarded. */
  const scanTicket = useRef(0);
  /** Monotonic scan ids; the id of the scan currently in flight. */
  const scanIdRef = useRef(0);
  /** Settings as last known, the single source for every write. */
  const settingsRef = useRef<AppSettings>(defaultSettings());
  /** Only the newest save may adopt the normalized result main returns. */
  const settingsTicket = useRef(0);
  /** The depth currently on screen; a scan resolves against the latest value. */
  const depthRef = useRef(depth);
  /** The queue as last set, readable synchronously from async flows. */
  const rootsRef = useRef<string[]>([]);
  const applyRoots = useCallback((next: string[]) => {
    rootsRef.current = next;
    setRoots(next);
    setRootPath(next[0] ?? '');
  }, []);
  const applyDepth = useCallback((next: Depth) => {
    depthRef.current = next;
    setDepth(next);
  }, []);

  /**
   * The rules currently in force, readable synchronously.
   *
   * Inference updates a slot and immediately rescans; React state would still
   * be one render behind at that point, and the scan would run the old rule.
   */
  const rulesRef = useRef(rules);
  const applyRules = useCallback((next: RuleState) => {
    rulesRef.current = next;
    setRules(next);
  }, []);

  /**
   * Settings are written through one owner.
   *
   * The ref is the source of truth so a scan finishing later cannot save a
   * stale preset list over a newer one, and only the newest write may adopt
   * the sanitized document main returns.
   */
  const commitSettings = useCallback((next: AppSettings) => {
    const ticket = ++settingsTicket.current;
    settingsRef.current = next;
    setRecents(next.recentFolders);
    setPresets(next.presets);

    void window.renamer
      .saveSettings(next)
      .then((stored) => {
        if (ticket !== settingsTicket.current) return;
        settingsRef.current = stored;
        setRecents(stored.recentFolders);
        setPresets(stored.presets);
      })
      .catch(() => {
        // A failed settings write must never interrupt a rename.
      });
  }, []);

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
      targets: string[],
      activeRules: RuleState,
      activeScope: ItemScope,
      depthState: Depth,
      keepNotice = false,
    ): Promise<ScanResult | null> => {
      const ticket = ++scanTicket.current;
      setBusy('scan');
      // Any in-flight edit check belongs to the preview this scan replaces.
      editTicket.current += 1;
      // A rescan after apply/revert must not erase the run's own report.
      if (!keepNotice) setNotice(null);
      // A newer scan stops the older one mid-tree instead of racing it.
      const scanId = ++scanIdRef.current;
      if (scanId > 1) window.renamer.cancelScan(scanId - 1);
      try {
        // Feature 61: one scan per root, in queue order, merged into a single
        // preview. A root that fails is reported and skipped; the queue is
        // only a total failure when every root fails.
        const results: ScanResult[] = [];
        for (const target of targets) {
          const result = await window.renamer.scan({
            rootPath: target,
            ...scanRule(activeRules, activeScope),
            scope: activeScope,
            scanId,
          });
          if (result.cancelled) {
            setBusy(null);
            setNotice({ kind: 'warn', text: 'Scan stopped. The preview was left untouched.' });
            return null;
          }
          if (ticket !== scanTicket.current) return result;
          results.push(result);
        }

        const good = results.filter((result) => !result.error);
        const failed = results.filter((result) => result.error);
        // Suggestions are computed per root; a merged preview must sum them,
        // or the counts would describe only the first folder.
        const suggestionTotals = new Map<string, { matched: number; total: number }>();
        for (const result of good) {
          for (const entry of result.presetSuggestions ?? []) {
            const acc = suggestionTotals.get(entry.presetId) ?? { matched: 0, total: 0 };
            acc.matched += entry.matched;
            acc.total += entry.total;
            suggestionTotals.set(entry.presetId, acc);
          }
        }
        const merged: ScanResult = {
          rootPath: targets[0] ?? '',
          roots: good.map((result) => result.rootPath),
          items: good.flatMap((result) => result.items),
          collisions: good.flatMap((result) => result.collisions),
          existing: good.flatMap((result) => result.existing),
          ruleGaps: [...new Set(good.flatMap((result) => result.ruleGaps ?? []))],
          presetSuggestions: [...suggestionTotals.entries()].map(([presetId, counts]) => ({
            presetId,
            ...counts,
          })),
          error:
            good.length === 0
              ? failed[0]?.error
              : failed.length > 0
                ? `Skipped ${failed.length} of ${results.length} folder(s): ${failed
                    .map((result) => result.error)
                    .join(' · ')}`
                : undefined,
        };
        const result = merged;

        // A newer scan started while this one was in flight. Its result is the
        // one the user asked for last; this one must not paint over it.
        if (ticket !== scanTicket.current) return result;

        // The user pressed Stop. Keep the last completed preview on screen; a
        // half-tree would look like the folder really looks like that.
        if (result.cancelled) {
          setBusy(null);
          // True whether or not a preview exists: nothing was painted over.
          setNotice({ kind: 'warn', text: 'Scan stopped. The preview was left untouched.' });
          return null;
        }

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
            nextDepth = {
              ...depthState,
              level: Math.min(winner, MAX_LEVEL),
              source: 'scan',
            };
          }
        }

        // The preview and apply must agree on what is blocked, so use the same
        // batch rule main will run. `result.collisions` is only the engine's
        // first-hit report; `checkBatch` names every affected row.
        const blocked = new Set([
          ...checkBatch(result.items).map((problem) => problem.oldPath),
          ...result.existing.map((item) => item.oldPath),
        ]);

        // A step taken while the scan was in flight is the user's decision.
        const latest = depthRef.current;
        const stepped =
          latest.level !== depthState.level || latest.source !== depthState.source;
        const applied = stepped ? latest : { ...nextDepth, mode: latest.mode };

        applyDepth(applied);
        setScan(result);
        // Statuses changed; stale chips would silently hide the new rows.
        setStatusFilter(new Set());
        setSelected(
          new Set(
            result.items
              .filter(
                (item) =>
                  isSelectable(item, blocked) &&
                  withinDepth(item.depth, applied.level, applied.mode),
              )
              .map((item) => item.oldPath),
          ),
        );
        setExpanded(
          new Set(
            expandableKeys(buildTree(result.roots ?? [result.rootPath], result.items), 2),
          ),
        );

        if (result.error) {
          setNotice({ kind: 'error', text: result.error });
        } else {
          // Every folder the app actually opened becomes a recent entry; the
          // session keeps the primary root, which is what a restore reopens.
          let settings = settingsRef.current;
          for (const root of result.roots ?? [result.rootPath]) {
            settings = withRecentFolder(settings, root);
          }
          commitSettings({
            ...settings,
            lastSession: {
              rootPath: result.rootPath,
              scope: activeScope,
              depthLevel: applied.level,
              depthMode: applied.mode,
              depthSource: applied.source,
              rule: toSavedRule(activeRules),
            },
          });

          if (!keepNotice && result.items.length === 0) {
            setNotice({ kind: 'warn', text: 'Nothing found in that folder.' });
          }
        }
        return result;
      } catch (cause) {
        if (ticket === scanTicket.current) {
          setNotice({
            kind: 'error',
            text: cause instanceof Error ? cause.message : String(cause),
          });
        }
        return null;
      } finally {
        if (ticket === scanTicket.current) setBusy(null);
      }
    },
    [applyDepth, commitSettings],
  );

  /**
   * Deduplicates a candidate queue and drops any folder already covered by an
   * earlier one, so nested picks cannot rename the same file twice.
   */
  const normalizeQueue = (candidates: string[]): string[] => {
    const out: string[] = [];
    for (const candidate of candidates) {
      const trimmed = candidate.trim();
      if (!trimmed) continue;
      const lower = `${trimmed.replace(/[\\/]+$/, '').toLowerCase()}\\`;
      if (out.some((root) => lower.startsWith(`${root.replace(/[\\/]+$/, '').toLowerCase()}\\`)))
        continue;
      // A new root that CONTAINS an earlier one replaces it.
      const covering = out.filter((root) =>
        `${root.replace(/[\\/]+$/, '').toLowerCase()}\\`.startsWith(lower),
      );
      for (const root of covering) out.splice(out.indexOf(root), 1);
      out.push(trimmed.replace(/[\\/]+$/, ''));
    }
    return out;
  };

  const openFolders = useCallback(
    async (picked: string[]) => {
      const queue = normalizeQueue(picked);
      if (queue.length === 0) return;

      // A new folder means a new shape; drop the old numbers and learn again.
      const fresh: Depth = { mode: depth.mode, level: 1, source: 'auto' };

      applyRoots(queue);
      setScan(null);
      setSelected(new Set());
      setExpanded(new Set());
      setStatusFilter(new Set());
      applyDepth(fresh);
      const result = await runScan(queue, rulesRef.current, scope, fresh);

      // A folder that no longer exists should stop being offered as recent.
      if (result?.error?.startsWith('Not a folder')) {
        applyRoots([]);
        setScan(null);
        commitSettings({
          ...settingsRef.current,
          recentFolders: settingsRef.current.recentFolders.filter(
            (folder) => folder.toLowerCase() !== picked[0].toLowerCase(),
          ),
        });
      }
    },
    [depth.mode, scope, runScan, commitSettings, applyRoots],
  );

  const openFolder = useCallback(
    async (picked: string) => {
      await openFolders([picked]);
    },
    [openFolders],
  );

  const pickFolder = async () => {
    const picked = await window.renamer.pickFolder();
    if (!picked) return;
    await openFolders([picked]);
  };

  /** Feature 61: adds a folder to the queue instead of replacing it. */
  const addFolderToQueue = async () => {
    const picked = await window.renamer.pickFolder();
    if (!picked) return;
    await openFolders([...rootsRef.current, picked]);
  };

  /** Removes one root and rescans whatever is left. */
  const removeRoot = useCallback(
    (target: string) => {
      const next = rootsRef.current.filter(
        (root) => root.toLowerCase() !== target.toLowerCase(),
      );
      if (next.length === 0) {
        applyRoots([]);
        setScan(null);
        setSelected(new Set());
        setExpanded(new Set());
        return;
      }
      void openFolders(next);
    },
    [openFolders, applyRoots],
  );

  // Dev-only hook for the UI probe: opens a folder without the native picker.
  // Vite replaces import.meta.env.DEV with false in a production build, so the
  // block is dropped from the shipped bundle.
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const testWindow = window as typeof window & {
      __renamerOpenFolder?: (path: string) => Promise<void>;
      __renamerOpenFolders?: (paths: string[]) => Promise<void>;
    };
    testWindow.__renamerOpenFolder = openFolder;
    testWindow.__renamerOpenFolders = openFolders;
    return () => {
      delete testWindow.__renamerOpenFolder;
      delete testWindow.__renamerOpenFolders;
    };
  }, [openFolder, openFolders]);

  /**
   * Feature 66: drop a folder (or several — they join the queue) on the
   * window to scan it. The path comes from the preload's `webUtils` bridge;
   * main confirms each drop is really a directory before it is queued.
   */
  const dropDepth = useRef(0);
  useEffect(() => {
    const hasFiles = (event: DragEvent): boolean =>
      Array.from(event.dataTransfer?.types ?? []).includes('Files');

    const onDragEnter = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      dropDepth.current += 1;
      setDragOver(true);
    };
    const onDragOver = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    };
    const onDragLeave = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      dropDepth.current = Math.max(0, dropDepth.current - 1);
      if (dropDepth.current === 0) setDragOver(false);
    };
    const onDrop = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      dropDepth.current = 0;
      setDragOver(false);
      if (busy) return;

      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length === 0) return;
      void (async () => {
        const paths = files.map((file) => window.renamer.pathForFile(file)).filter(Boolean);
        const folders: string[] = [];
        for (const path of paths) {
          if (await window.renamer.isFolder(path)) folders.push(path);
        }
        if (folders.length === 0) {
          setNotice({ kind: 'warn', text: 'Drop a folder — files cannot be scanned.' });
          return;
        }
        await openFolders(folders);
      })();
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [busy, openFolders]);

  /**
   * Feature 69: Ctrl+K opens the command palette. Registered on the window so
   * it works no matter which pane has focus.
   */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  /**
   * Session restore: reopen the last folder with the rules and depth that were
   * in force. A folder that has since moved or gone offline falls back to the
   * empty state instead of leaving a broken preview on screen.
   */
  const restoredRef = useRef(false);
  useEffect(() => {
    // StrictMode mounts effects twice in development; one restore is enough.
    // The async work below must not be gated on the first mount's cleanup:
    // StrictMode runs that cleanup immediately while the component stays
    // mounted, which would discard the loaded settings.
    if (restoredRef.current) return;
    restoredRef.current = true;

    void (async () => {
      const loaded = await window.renamer
        .loadSettings()
        .catch(() => defaultSettings());

      settingsRef.current = loaded;
      setRecents(loaded.recentFolders);
      setPresets(loaded.presets);
      setDensity(loaded.density);
      setProtectedNames(loaded.protectedNames ?? []);

      const session = loaded.lastSession;
      if (!session) return;

      const restoredRules = fromSavedRule(session.rule);
      rulesRef.current = restoredRules;
      setRules(restoredRules);
      setScope(session.scope);

      const restoredDepth: Depth = {
        mode: session.depthMode,
        level: session.depthLevel,
        source: session.depthSource,
      };
      applyDepth(restoredDepth);
      applyRoots([session.rootPath]);

      const result = await runScan(
        [session.rootPath],
        restoredRules,
        session.scope,
        restoredDepth,
      );
      if (!result?.error) return;

      applyRoots([]);
      setScan(null);
      setNotice({
        kind: 'warn',
        text: `Last folder is unavailable: ${session.rootPath}`,
      });
      commitSettings({
        ...settingsRef.current,
        lastSession: null,
        recentFolders: settingsRef.current.recentFolders.filter(
          (folder) => folder.toLowerCase() !== session.rootPath.toLowerCase(),
        ),
      });
    })();
  }, [applyDepth, commitSettings, runScan]);

  /**
   * Presets capture what is reusable about a setup: the rule and the scope.
   * Depth is deliberately not captured — it describes the folder being scanned,
   * not the convention.
   */
  const savePreset = useCallback(
    (name: string) => {
      const trimmed = name.trim();
      if (!trimmed) return;

      const existing = settingsRef.current.presets.find(
        (preset) => preset.name.toLowerCase() === trimmed.toLowerCase(),
      );
      const preset: Preset = {
        id:
          existing?.id ??
          `preset-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        name: trimmed,
        createdAt: new Date().toISOString(),
        scope,
        rule: toSavedRule(rulesRef.current),
      };

      commitSettings({
        ...settingsRef.current,
        presets: [
          preset,
          ...settingsRef.current.presets.filter((entry) => entry.id !== preset.id),
        ],
      });
    },
    [commitSettings, scope],
  );

  const applyPreset = useCallback(
    (id: string) => {
      const preset = settingsRef.current.presets.find((entry) => entry.id === id);
      if (!preset) return;

      const nextRules = fromSavedRule(preset.rule);
      rulesRef.current = nextRules;
      setRules(nextRules);
      setScope(preset.scope);
      setNotice(null);

      if (rootPath) {
        void runScan(rootsRef.current, nextRules, preset.scope, depthRef.current);
      }
    },
    [rootPath, runScan],
  );

  const deletePreset = useCallback(
    (id: string) => {
      commitSettings({
        ...settingsRef.current,
        presets: settingsRef.current.presets.filter((entry) => entry.id !== id),
      });
    },
    [commitSettings],
  );

  const rescan = () => {
    if (!rootPath) return;
    void runScan(rootsRef.current, rulesRef.current, scope, depth);
  };

  /** Aborts the scan in flight; the last completed preview stays on screen. */
  const stopScan = () => {
    if (scanIdRef.current) window.renamer.cancelScan(scanIdRef.current);
  };

  /** Row density is a preference, not a scan parameter: save, don't rescan. */
  const changeDensity = () => {
    const next = density === 'compact' ? 'comfortable' : 'compact';
    setDensity(next);
    commitSettings({ ...settingsRef.current, density: next });
  };

  /**
   * Protected names are a scan parameter: saving them rescans, so the preview
   * cannot keep offering a row the next scan would refuse to show. Main also
   * re-checks the list at apply time, so a stale preview cannot rename one.
   */
  const commitProtected = (next: string[]) => {
    setProtectedNames(next);
    commitSettings({ ...settingsRef.current, protectedNames: next });
    if (rootsRef.current.length > 0) void runScan(rootsRef.current, rulesRef.current, scope, depth, true);
  };

  const addProtected = () => {
    const name = protectDraft.trim();
    if (!name) return;
    if (protectedNames.some((entry) => entry.toLowerCase() === name.toLowerCase())) {
      setProtectDraft('');
      return;
    }
    commitProtected([...protectedNames, name]);
    setProtectDraft('');
  };

  const removeProtected = (name: string) => {
    commitProtected(protectedNames.filter((entry) => entry !== name));
  };

  // Scope is a scan parameter, so changing it must not leave a preview that
  // was built under the old one. Depth is not: it is applied to the result.
  const changeScope = (next: ItemScope) => {
    setScope(next);
    if (rootsRef.current.length > 0) void runScan(rootsRef.current, rulesRef.current, next, depth);
  };

  /**
   * Edits the visible rule slot.
   *
   * With "Same rule for both" on, both slots move together, so turning the
   * toggle off leaves two identical rules that can then diverge.
   */
  const updateSlot = (patch: Partial<RuleSlot>) => {
    const current = rulesRef.current;
    const type = slotTypeFor(scope, current);
    const mirror = scope === 'both' && current.sameRule;

    // Inference evidence belongs to the rule it was computed for. Any edit to
    // the rule itself retires the confidence and the preview, unless the
    // caller is the inference flow explicitly supplying fresh ones.
    const touchesRule = 'pattern' in patch || 'steps' in patch || 'mode' in patch;
    const withEvidence: Partial<RuleSlot> =
      touchesRule && !('inferConfidence' in patch)
        ? { ...patch, inferConfidence: null, inferPreview: null }
        : patch;

    applyRules({
      ...current,
      files: mirror || type === 'files' ? { ...current.files, ...withEvidence } : current.files,
      folders:
        mirror || type === 'folders' ? { ...current.folders, ...withEvidence } : current.folders,
    });
  };

  const changeSameRule = (next: boolean) => {
    const current = rulesRef.current;

    if (!next) {
      applyRules({ ...current, sameRule: false });
      return;
    }

    // Turning the link back on has to pick a side. The slot on screen wins,
    // and the resulting rule is visible immediately, so nothing is hidden.
    const source = current[slotTypeFor(scope, current)];
    const merged: RuleState = {
      ...current,
      sameRule: true,
      files: { ...source },
      folders: { ...source },
    };
    applyRules(merged);

    // The hidden type's rule just changed; a stale preview would be a lie.
    if (rootsRef.current.length > 0) void runScan(rootsRef.current, merged, scope, depth);
  };

  const changeActiveType = (type: RuleType) => {
    applyRules({ ...rulesRef.current, active: type });
  };

  /**
   * Copy the active slot's steps into the other type's slot.
   *
   * The copy is a discrete decision, so the preview is rebuilt immediately;
   * waiting for a later keystroke would show a rule that is not the one on
   * screen. The copied slot switches to Replace because steps only run there.
   */
  const copyStepsTo = (target: RuleType) => {
    const next = copyStepsToSlot(rulesRef.current, target);
    applyRules(next);
    if (rootsRef.current.length > 0) void runScan(rootsRef.current, next, scope, depth);
  };

  const inferRule = async (override?: 'pattern' | 'replace', relaxed = false) => {
    const current = rulesRef.current;
    const source = current[slotTypeFor(scope, current)];
    const filled = source.examples.filter((e) => e.current.trim() && e.desired.trim());
    if (filled.length === 0) return;

    const mode = override ?? (source.mode === 'replace' ? 'replace' : 'pattern');

    setBusy('rule');
    try {
      const result = await window.renamer.inferRule({ examples: filled, mode, relaxed });

      if (!result.ok) {
        updateSlot({
          inferProblem: { kind: result.reason, message: result.message, conflict: result.conflict },
          note: null,
        });
        return;
      }

      // Feature 38: dry-run the candidate over the last scan's names BEFORE
      // the rescan replaces them, so the counts describe the names the user
      // was looking at when they wrote the examples. The candidate belongs to
      // the active slot, so per-type setups never preview the other type.
      const preview = await window.renamer.previewInference({
        rule: result.rule,
        rootPath: rootPath ?? '',
        itemType: slotTypeFor(scope, current) === 'files' ? 'file' : 'directory',
      });

      if (result.rule.kind === 'pattern') {
        updateSlot({
          pattern: result.rule.pattern,
          patternSource: 'inferred',
          inferProblem: null,
          note: result.note ?? null,
          inferConfidence: result.confidence ?? null,
          inferPreview: preview,
        });
      } else {
        updateSlot({
          // Relaxed pattern inference can answer with a Replace rule; the
          // editor must switch modes or the new steps would be invisible.
          ...(source.mode !== 'replace' ? { mode: 'replace' as const } : {}),
          steps: result.rule.steps,
          stepsSource: 'inferred',
          inferProblem: null,
          note: result.note ?? null,
          inferConfidence: result.confidence ?? null,
          inferPreview: preview,
        });
      }

      // A path-shaped example carries a real level. A bare name cannot say
      // where it lives, so it leaves the window alone.
      const fromExample = depthFromExample(filled[0].current, rootPath);
      const nextDepth: Depth =
        fromExample !== null
          ? {
              ...depthRef.current,
              level: Math.min(fromExample, MAX_LEVEL),
              source: 'example',
            }
          : depthRef.current;
      if (fromExample !== null) applyDepth(nextDepth);

      // A new rule with an old preview would be a lie; rescan it.
      if (rootsRef.current.length > 0) await runScan(rootsRef.current, rulesRef.current, scope, nextDepth);
    } finally {
      setBusy(null);
    }
  };

  const editName = (item: RenameItem, newName: string) => {
    const meaningful = newName !== item.oldName;
    const edited: RenameItem = {
      ...item,
      newName,
      matched: meaningful,
      status: meaningful ? 'PENDING' : 'SKIPPED',
      error: meaningful ? undefined : 'Does not match the rule',
    };

    // Invalidate any target check still in flight for this row.
    const ticket = ++editTicket.current;

    setScan((previous) =>
      previous
        ? {
            ...previous,
            items: previous.items.map((candidate) =>
              candidate.oldPath === item.oldPath ? edited : candidate,
            ),
            // The scan's answer was for the old name. Block the row while main
            // checks the new target; never optimistically call it ready.
            existing: meaningful
              ? [
                  ...previous.existing.filter(
                    (candidate) => candidate.oldPath !== item.oldPath,
                  ),
                  edited,
                ]
              : previous.existing.filter(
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

    if (!meaningful || !scan) return;

    // The item's own root: in a merged preview the first root would be wrong.
    const root = rootOf(item, scan.roots ?? [scan.rootPath]);
    void window.renamer
      .checkTargets({
        rootPath: root,
        items: [{ oldPath: item.oldPath, newName }],
      })
      .then((hits) => {
        if (ticket !== editTicket.current) return;
        const taken = hits.includes(item.oldPath);
        setScan((previous) => {
          // The guard asks "is this result still about the preview on
          // screen?", not "is it about the primary root": in a merged
          // preview the edited item's own root must count as current.
          if (!previous) return previous;
          const current = previous.roots ?? [previous.rootPath];
          if (!current.some((candidate) => candidate.toLowerCase() === root.toLowerCase())) {
            return previous;
          }
          const rest = previous.existing.filter(
            (candidate) => candidate.oldPath !== item.oldPath,
          );
          return { ...previous, existing: taken ? [...rest, edited] : rest };
        });
      })
      .catch(() => {
        // Unverifiable is not free: the row stays blocked until a scan says
        // otherwise.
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
  // work the user cannot see or clear. Window them exactly like the rows. The
  // rows come from the same batch rule `fs:apply` enforces, so an edited name
  // cannot leave the preview claiming a row is ready.
  const windowProblems = useMemo(() => {
    if (!scan) return [] as Array<{ problem: BatchProblem; item: RenameItem }>;
    const byPath = new Map(scan.items.map((item) => [item.oldPath, item]));
    return checkBatch(scan.items)
      .map((problem) => ({ problem, item: byPath.get(problem.oldPath) }))
      .filter(
        (entry): entry is { problem: BatchProblem; item: RenameItem } =>
          entry.item !== undefined &&
          withinDepth(entry.item.depth, depth.level, depth.mode),
      );
  }, [scan, depth]);
  const windowCollisions = useMemo(
    () =>
      windowProblems.filter(
        (entry) =>
          entry.problem.kind !== 'invalid-name' && entry.problem.kind !== 'path-too-long',
      ),
    [windowProblems],
  );
  // A path-length target can be caught at two points: checkBatch for pending
  // rows, and the scan itself, which marks the row FAILED. Both are the same
  // problem and must be counted as one.
  const windowPath = useMemo(
    () =>
      inWindow.filter(
        (item) =>
          isPathProblem(item.error) ||
          windowProblems.some(
            (entry) =>
              entry.problem.kind === 'path-too-long' &&
              entry.problem.oldPath === item.oldPath,
          ),
      ).length,
    [inWindow, windowProblems],
  );
  const windowInvalid = useMemo(
    () => windowProblems.filter((entry) => entry.problem.kind === 'invalid-name'),
    [windowProblems],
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
      new Set([
        ...windowProblems.map((entry) => entry.problem.oldPath),
        ...windowExisting.map((item) => item.oldPath),
      ]),
    [windowProblems, windowExisting],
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
    () =>
      inWindow.filter(
        (item) => matchesFilter(item, needle) && matchesStatusChips(item, statusFilter, plan),
      ),
    [inWindow, needle, statusFilter, plan],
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

  /** Feature 70: folder and status groups over the rows on screen. */
  const groups = useMemo(
    () =>
      buildGroups(
        visible,
        scan?.roots ?? (scan ? [scan.rootPath] : []),
        plan,
      ),
    [visible, scan, plan],
  );

  const tree = useMemo(
    () =>
      scan
        ? pruneTree(
            buildTree(
              scan.rootPath,
              scan.items.filter(
                (item) =>
                  matchesFilter(item, needle) && matchesStatusChips(item, statusFilter, plan),
              ),
            ),
            '',
          )
        : [],
    [scan, needle, statusFilter, plan],
  );
  const stats = useMemo(() => computeStats(tree, plan), [tree, plan]);

  const toggleBranch = (node: TreeNode) => {
    const want = boxState(node, stats, plan) !== 'on';
    setMany(branchTargets(node, plan), want);
  };

  const readyCount = windowTargets.length;
  const needCount = useMemo(() => inWindow.filter((item) => !item.matched).length, [inWindow]);
  /**
   * Rows the rule ran on and left exactly as they were. They are not targets
   * and not outliers, so without this count a fully-correct folder would look
   * empty after a rescan.
   */
  const unchangedCount = useMemo(
    () =>
      inWindow.filter(
        (item) => item.matched && item.status === 'SKIPPED' && item.newName === item.oldName,
      ).length,
    [inWindow],
  );
  const failedCount = useMemo(
    () => inWindow.filter((item) => item.status === 'FAILED').length,
    [inWindow],
  );
  const conflictCount = blocked.size;

  /** Chips are independent: clicking one toggles just that subset. */
  const toggleChip = (chip: StatusChip) => {
    setStatusFilter((current) => {
      const next = new Set(current);
      if (next.has(chip)) next.delete(chip);
      else next.add(chip);
      return next;
    });
  };

  /** The scan recipe every run records, so History can rebuild it. */
  const currentRecipe = (): RunRecipeInput => ({
    scope,
    depthLevel: depth.level,
    depthMode: depth.mode,
    rule: toSavedRule(rulesRef.current),
  });

  const apply = async (explicit?: RenameItem[]) => {
    const items = explicit ?? activeSelection;
    if (!scan || items.length === 0) return;

    setBusy('apply');
    setNotice(null);
    setProgress({ done: 0, total: items.length, current: '' });
    progressStart.current = performance.now();
    try {
      // Feature 61: apply is per root — main refuses paths outside the
      // request's root, so a merged selection is split and run in queue order.
      const byRoot = splitByRoot(items, scan.roots ?? [scan.rootPath]);

      const totals = { renamedCount: 0, failedCount: 0, skippedCount: 0 };
      const problems: string[] = [];
      let verified = 0;
      let firstError = '';

      for (const [root, batch] of byRoot) {
        const result: RenameResult = await window.renamer.apply({
          rootPath: root,
          items: batch,
          verificationLevel: level,
          recipe: currentRecipe(),
        });
        if (result.error && !firstError) firstError = result.error;
        totals.renamedCount += result.renamedCount;
        totals.failedCount += result.failedCount;
        totals.skippedCount += result.skippedCount;
        if (result.verification) {
          verified += result.verification.checked;
          problems.push(...result.verification.problems);
        }
      }

      const result: RenameResult = {
        success: !firstError && problems.length === 0 && totals.failedCount === 0,
        ...totals,
        verification:
          verified > 0 || problems.length > 0
            ? { level, checked: verified, problems, ok: problems.length === 0 }
            : undefined,
        error: firstError || undefined,
      };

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

      await runScan(rootsRef.current, rulesRef.current, scope, depth, true);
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

  const loadRuns = useCallback(async (targets: string[]) => {
    setRunsLoading(true);
    try {
      // Feature 61: history spans the whole queue, newest first.
      const lists = await Promise.all(targets.map((t) => window.renamer.listRuns(t)));
      setRuns(
        lists
          .flat()
          .sort((a, b) => b.timestamp.localeCompare(a.timestamp)),
      );
    } finally {
      setRunsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (tab === 'history' && roots.length > 0) void loadRuns(roots);
  }, [tab, roots, loadRuns]);

  const simulate = async () => {
    if (!scan || activeSelection.length === 0) return;

    setBusy('simulate');
    setNotice(null);
    setProgress({ done: 0, total: activeSelection.length, current: '' });
    progressStart.current = performance.now();
    try {
      // Same per-root split as a real apply: the checks must be identical.
      const byRoot = splitByRoot(activeSelection, scan.roots ?? [scan.rootPath]);

      const totals = { renamedCount: 0, failedCount: 0, skippedCount: 0 };
      let firstError = '';
      for (const [root, batch] of byRoot) {
        const part = await window.renamer.apply({
          rootPath: root,
          items: batch,
          verificationLevel: level,
          dryRun: true,
        });
        if (part.error && !firstError) firstError = part.error;
        totals.renamedCount += part.renamedCount;
        totals.failedCount += part.failedCount;
        totals.skippedCount += part.skippedCount;
      }
      const result: RenameResult = {
        success: !firstError,
        ...totals,
        simulated: true,
        error: firstError || undefined,
      };

      if (result.error) {
        setNotice({ kind: 'error', text: result.error });
      } else if (result.failedCount > 0) {
        setNotice({
          kind: 'warn',
          text: `Simulated: ${count(result.renamedCount)} would be renamed, ${count(result.failedCount)} would fail, ${count(result.skippedCount)} skipped. No files were touched.`,
        });
      } else if (result.skippedCount > 0) {
        setNotice({
          kind: 'warn',
          text: `Simulated: ${count(result.renamedCount)} would be renamed, ${count(result.skippedCount)} skipped. No files were touched.`,
        });
      } else {
        setNotice({
          kind: 'ok',
          text: `Simulated: all ${count(result.renamedCount)} would be renamed. No files were touched.`,
        });
      }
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

  const revert = async (run: RunInfo, only?: string[]) => {
    setBusy('revert');
    setNotice(null);
    try {
      const result = await window.renamer.revert({ logPath: run.logPath, only });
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
      if (rootsRef.current.length > 0) {
        await loadRuns(rootsRef.current);
        await runScan(rootsRef.current, rulesRef.current, scope, depth, true);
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

  /**
   * Feature 62: rebuild a past run's request and scan its folder again.
   * The recipe restores exactly what the run was made under — rule, scope and
   * depth window — so the preview the user sees is the run's own logic.
   */
  const reapplyRun = useCallback(
    async (run: RunInfo) => {
      const recipe = run.recipe;
      if (!recipe) return;

      const nextRules = fromSavedRule(recipe.rule);
      rulesRef.current = nextRules;
      setRules(nextRules);
      setScope(recipe.scope);
      setTab('workspace');
      setNotice(null);

      const restoredDepth: Depth = {
        mode: recipe.depthMode,
        level: recipe.depthLevel,
        source: 'manual',
      };
      applyDepth(restoredDepth);
      await openFolders([recipe.rootPath]);
    },
    [applyDepth, openFolders],
  );

  /**
   * Feature 69: everything the palette can run. Built fresh each render so a
   * command can never fire a stale closure from an earlier preview.
   */
  const commands = ((): Command[] => {
    const list: Command[] = [
      {
        id: 'pick-folder',
        label: 'Choose folder',
        hint: 'Open a folder to scan',
        keywords: 'open browse directory',
        disabled: busy !== null,
        run: () => void pickFolder(),
      },
      {
        id: 'add-queue',
        label: 'Add folder to queue',
        hint: 'Scan several folders into one preview',
        keywords: 'multi root batch',
        disabled: busy !== null,
        run: () => void addFolderToQueue(),
      },
      {
        id: 'rescan',
        label: 'Rescan',
        hint: 'Re-read the current folder(s)',
        keywords: 'refresh',
        disabled: busy !== null || roots.length === 0,
        run: () => rescan(),
      },
      {
        id: 'select-window',
        label: 'Select window',
        hint: 'Tick every target in the depth window',
        disabled: busy !== null || windowTargets.length === 0,
        run: () => setMany(windowTargets, true),
      },
      {
        id: 'clear-selection',
        label: 'Clear selection',
        disabled: busy !== null || activeSelection.length === 0,
        run: () => setMany(windowTargets, false),
      },
      {
        id: 'simulate',
        label: 'Simulate',
        hint: 'Run every check without touching disk',
        disabled: activeSelection.length === 0 || busy !== null,
        run: () => void simulate(),
      },
      {
        id: 'apply',
        label: `Rename ${activeSelection.length} selected`,
        hint: 'Commit the current selection',
        keywords: 'apply run commit',
        disabled: activeSelection.length === 0 || busy !== null,
        run: () => void apply(),
      },
      {
        id: 'toggle-groups',
        label: groupsOpen ? 'Hide apply groups' : 'Show apply groups',
        hint: 'Apply per folder or per status',
        disabled: !scan,
        run: () => setGroupsOpen((open) => !open),
      },
      {
        id: 'history',
        label: 'Open undo history',
        hint: 'Revert past runs',
        keywords: 'journal undo revert',
        run: () => setTab('history'),
      },
      {
        id: 'workspace',
        label: 'Back to preview',
        run: () => setTab('workspace'),
      },
      {
        id: 'theme-paper',
        label: 'Theme: Paper',
        run: () => setTheme('paper'),
      },
      {
        id: 'theme-darkroom',
        label: 'Theme: Darkroom',
        run: () => setTheme('darkroom'),
      },
      {
        id: 'density',
        label: density === 'compact' ? 'Row density: Comfortable' : 'Row density: Compact',
        run: () => changeDensity(),
      },
      {
        id: 'protected',
        label: 'Protected names',
        hint: 'Names the scan must never offer',
        run: () => setProtectOpen(true),
      },
    ];
    for (const mode of ['list', 'tree', 'diff', 'paths'] as const) {
      list.push({
        id: `view-${mode}`,
        label: `View: ${mode[0].toUpperCase() + mode.slice(1)}`,
        keywords: 'switch',
        run: () => setView(mode),
      });
    }
    for (const preset of presets) {
      list.push({
        id: `preset-${preset.id}`,
        label: `Apply preset: ${preset.name}`,
        hint: 'Saved rule and scope',
        keywords: 'rule',
        disabled: busy !== null,
        run: () => applyPreset(preset.id),
      });
    }
    return list;
  })();

  const pathMatch = /^([A-Za-z]:\\?)(.*)$/.exec(rootPath);
  const drive = pathMatch?.[1] ?? '';
  const rest = pathMatch?.[2] ?? rootPath;

  return (
    <div className="app">
      {dragOver && (
        <div className="drop-overlay" aria-hidden="true">
          <div className="drop-card">
            <FolderIcon />
            <b>Drop to scan</b>
            <span>One folder, or several to queue them</span>
          </div>
        </div>
      )}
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
          title="Queue another folder into the same preview"
          onClick={() => void addFolderToQueue()}
        >
          Add to queue
        </button>

        <button
          type="button"
          className="ghost"
          title="Command palette (Ctrl+K)"
          onClick={() => setPaletteOpen(true)}
        >
          ⌘ Commands
        </button>

        <button
          type="button"
          className="ghost"
          disabled={busy !== null}
          onClick={() => void pickFolder()}
        >
          {rootPath ? 'Change folder' : 'Choose folder'}
        </button>
      </header>

      {roots.length > 1 && (
        <div className="queue-bar" aria-label="Folder queue">
          <span className="queue-label">
            {count(roots.length)} folders · one merged preview
          </span>
          <ul>
            {roots.map((root) => (
              <li key={root}>
                <span className="queue-root" title={root}>
                  {root}
                </span>
                <button
                  type="button"
                  className="quiet"
                  aria-label={`Remove ${root} from the queue`}
                  disabled={busy !== null}
                  onClick={() => removeRoot(root)}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="body">
        <Rail
          scope={scope}
          onScope={changeScope}
          rule={rules}
          onSlot={updateSlot}
          onSameRule={changeSameRule}
          onActiveType={changeActiveType}
          onCopySteps={copyStepsTo}
          onInfer={(relaxed) => void inferRule(undefined, relaxed)}
          ruleGaps={scan?.ruleGaps ?? []}
          presets={presets}
          presetSuggestions={scan?.presetSuggestions ?? []}
          onSavePreset={savePreset}
          onApplyPreset={applyPreset}
          onDeletePreset={deletePreset}
          onRescan={rescan}
          depthMode={depth.mode}
          depthLevel={depth.level}
          depthSource={depth.source}
          onDepthMode={(mode) =>
            applyDepth({ ...depthRef.current, mode, source: 'manual' })
          }
          onDepthStep={(delta) =>
            applyDepth({
              ...depthRef.current,
              level: Math.min(MAX_LEVEL, Math.max(1, depthRef.current.level + delta)),
              source: 'manual',
            })
          }
          safety={level}
          onSafety={setLevel}
          outlierMode={outlierMode}
          onOutlierMode={setOutlierMode}
          busy={busy !== null}
          depthLocked={busy === 'apply' || busy === 'simulate' || busy === 'revert'}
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
                <button
                  type="button"
                  className="count ok"
                  aria-pressed={statusFilter.has('ready')}
                  title="Show only rows ready to rename"
                  onClick={() => toggleChip('ready')}
                >
                  <i aria-hidden="true" />
                  <em>{count(readyCount)}</em> ready
                </button>
                {needCount > 0 && (
                  <button
                    type="button"
                    className="count warn"
                    aria-pressed={statusFilter.has('need')}
                    title="Show only outliers the rule missed"
                    onClick={() => toggleChip('need')}
                  >
                    <i aria-hidden="true" />
                    <em>{count(needCount)}</em> need you
                  </button>
                )}
                {unchangedCount > 0 && (
                  <button
                    type="button"
                    className="count idle"
                    aria-pressed={statusFilter.has('unchanged')}
                    title="Show only rows that are already correct"
                    onClick={() => toggleChip('unchanged')}
                  >
                    <i aria-hidden="true" />
                    <em>{count(unchangedCount)}</em> already correct
                  </button>
                )}
                {conflictCount + failedCount > 0 && (
                  <button
                    type="button"
                    className="count danger"
                    aria-pressed={statusFilter.has('blocked')}
                    title="Show only blocked rows"
                    onClick={() => toggleChip('blocked')}
                  >
                    <i aria-hidden="true" />
                    <em>{count(conflictCount + failedCount)}</em> blocked
                  </button>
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
                  onRefresh={() => roots.length > 0 && void loadRuns(roots)}
                  onRevert={(run, only) => void revert(run, only)}
                  onReapply={(run) => void reapplyRun(run)}
                  previewRevert={(logPath) => window.renamer.previewRevert({ logPath })}
                />
              </div>
            ) : !scan ? (
              <div className="empty" style={{ flex: 1, marginBottom: 0 }}>
                <div className="empty-mark" aria-hidden="true">
                  <MarkIcon />
                </div>
                <h2>{rootPath ? 'Scanning…' : 'Pick a folder to begin'}</h2>
                <p>
                  Renamer reads the names, shows exactly what it would do, and touches nothing
                  until you press Rename. Every run writes a CSV journal and an undo script into{' '}
                  <code>_rename_logs</code>.
                </p>
                <button
                  type="button"
                  className="primary"
                  disabled={busy !== null}
                  onClick={() => void pickFolder()}
                >
                  {rootPath ? 'Change folder' : 'Choose folder'}
                </button>

                {!rootPath && recents.length > 0 && (
                  <div className="recents">
                    <h3>Recent folders</h3>
                    <ul>
                      {recents.map((folder) => (
                        <li key={folder}>
                          <button
                            type="button"
                            className="recent"
                            title={folder}
                            disabled={busy !== null}
                            onClick={() => void openFolder(folder)}
                          >
                            <FolderIcon />
                            <span>{folder}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {!rootPath && (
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
                )}
              </div>
            ) : (
              <>
                {(conflictCount > 0 || failedCount > 0) && (
                  <div className="notice error">
                    {windowCollisions.length > 0 &&
                      `${count(windowCollisions.length)} row(s) conflict with another row. `}
                    {windowExisting.length > 0 &&
                      `${count(windowExisting.length)} target name(s) already exist on disk. `}
                    {windowPath > 0 &&
                      `${count(windowPath)} row(s) would exceed the Windows path limit. `}
                    {failedCount + windowInvalid.length > 0 &&
                      `${count(failedCount + windowInvalid.length)} name(s) are not valid Windows names. `}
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
                      aria-expanded={groupsOpen}
                      title="Apply a subset as a group, per folder or per status"
                      onClick={() => setGroupsOpen((open) => !open)}
                    >
                      Groups ({groups.length})
                    </button>
                    <button
                      type="button"
                      className="quiet"
                      aria-expanded={protectOpen}
                      title="Names the scan must never offer to rename"
                      onClick={() => setProtectOpen((open) => !open)}
                    >
                      Protected ({protectedNames.length})
                    </button>
                    <button
                      type="button"
                      className="quiet"
                      title="Row height in the preview"
                      onClick={changeDensity}
                    >
                      {density === 'compact' ? 'Compact' : 'Comfortable'}
                    </button>
                    <button
                      type="button"
                      className="quiet"
                      disabled={busy !== null && busy !== 'scan'}
                      onClick={busy === 'scan' ? stopScan : rescan}
                    >
                      {busy === 'scan' ? 'Stop' : 'Rescan'}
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

                {groupsOpen && (
                  <GroupPanel
                    groups={groups}
                    busy={busy !== null}
                    onSelect={(items) => setMany(items, true)}
                    onApply={(items) => {
                      setMany(items, true);
                      void apply(items);
                    }}
                  />
                )}

                {protectOpen && (
                  <div className="protect-panel">
                    <div className="protect-head">
                      <strong>Never rename these names</strong>
                      <span>
                        Matched case-insensitively in every folder. Saving rescans the preview;
                        apply re-checks the list too.
                      </span>
                    </div>
                    {protectedNames.length > 0 ? (
                      <ul className="protect-chips">
                        {protectedNames.map((name) => (
                          <li key={name}>
                            <span title={name}>{name}</span>
                            <button
                              type="button"
                              className="quiet"
                              aria-label={`Stop protecting ${name}`}
                              disabled={busy !== null}
                              onClick={() => removeProtected(name)}
                            >
                              ×
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="protect-empty">
                        Nothing protected yet. Recycle bin, System Volume Information and
                        _rename_logs are always skipped.
                      </p>
                    )}
                    <form
                      className="protect-add"
                      onSubmit={(event) => {
                        event.preventDefault();
                        addProtected();
                      }}
                    >
                      <input
                        type="text"
                        aria-label="Protected name"
                        placeholder="e.g. cover.jpg"
                        spellCheck={false}
                        value={protectDraft}
                        onChange={(event) => setProtectDraft(event.target.value)}
                      />
                      <button
                        type="submit"
                        className="quiet"
                        disabled={busy !== null || !protectDraft.trim()}
                      >
                        Protect
                      </button>
                    </form>
                  </div>
                )}

                <div className={`sheet${density === 'compact' ? ' compact' : ''}`}>
                  <PreviewViews
                    density={density}
                    view={view}
                    tree={tree}
                    targets={targets}
                    outliers={outliers}
                    inline={outlierMode === 'inline'}
                    plan={plan}
                    stats={stats}
                    expanded={expanded}
                    rootPath={scan.rootPath}
                    roots={scan.roots ?? [scan.rootPath]}
                    onToggleItem={toggleOne}
                    onToggleBranch={toggleBranch}
                    onToggleRow={toggleOne}
                    emptyNote={
                      statusFilter.size > 0
                        ? 'No rows match the active status filters. Click a count above to clear them.'
                        : undefined
                    }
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
                {(busy === 'apply' || busy === 'simulate') && progress ? (
                  <div className="progress">
                    <div className="progress-label">
                      <span>
                        {busy === 'simulate'
                          ? progress.current
                            ? `Checking ${progress.current}`
                            : 'Checking…'
                          : progress.done >= progress.total
                            ? 'Verifying contents…'
                            : progress.current
                              ? `Renaming ${progress.current}`
                              : 'Starting…'}
                      </span>
                      <span>
                        {count(progress.done)} / {count(progress.total)}
                        {etaLabel(progress, progressStart.current)}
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
                  className="quiet"
                  title="Run every apply check without touching disk"
                  disabled={activeSelection.length === 0 || busy !== null}
                  onClick={() => void simulate()}
                >
                  {busy === 'simulate' ? 'Simulating…' : 'Simulate'}
                </button>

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

      {paletteOpen && (
        <CommandPalette commands={commands} onClose={() => setPaletteOpen(false)} />
      )}
    </div>
  );
}
