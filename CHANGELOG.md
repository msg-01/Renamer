# Changelog

All notable changes to Renamer are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.0.0/) and versions
follow [Semantic Versioning](https://semver.org/).

## [0.5.0] — 2026-12-03
### Safety depth (features 41, 42, 45, 46, 47)

**Added**
- **Revert preview** — open any past run to see exactly what will be restored; rows show current on-disk path (resolved through renamed ancestors), the original name to restore to, and whether the row is blocked ("No longer on disk" or "name already exists").
- **Per-row revert** — inside the revert preview, tick only the rows you want to undo; ancestor resolution still uses the full rename map so a child inside a renamed parent is found correctly even if the parent isn't selected.
- **Simulate apply** — new Simulate button runs every rename check (collisions, existing targets, path length, protected names, invalid names) without touching the disk or writing a journal; reports what would happen.
- **Path-length guard** — Windows 260-character limit is now enforced at scan time (rows marked failed) and again at apply so preview and apply can never disagree; footer warns "N row(s) would exceed the Windows path limit."
- **Protected names list** — editable list (Settings → Protected names) of names never offered for rename; case-insensitive match; persisted in settings; enforced at scan (skipped) and re-checked at apply (blocked) so a stale preview cannot bypass it.

**Fixed**
- Protected-name check at apply now keys on the actual disk filename (`basename(oldPath)`) instead of the renderer-supplied name, closing an IPC-spoofing gap.
- Bridge end-to-end test migrated from the removed `readRun` API to the new `previewRevert` contract.
- UI probe window-mount assertion now derives its expected count from the live viewport, removing a false failure when the OS window opens shorter.

**Engine**
- Test suite expanded to 395 checks (new sections 23–28 covering all five features).

## [0.4.0] — 2026-12-02
### Scale (features 36–40)

**Added**
- **Precompiled step regexes** — replace steps compile their regex once, clone per use; avoids recompilation on every row.
- **Scan cancellation / Stop button** — a running scan can be aborted mid-tree; the last completed preview stays on screen.
- **Progress ETA** — rate-based time estimate appears in the footer once enough samples exist; stays silent when evidence is thin.
- **Density toggle** — Compact / Comfortable row height, persisted in settings, applies to all preview views.
- **Row virtualization** — only the rows in the visible window are mounted (400-row cap removed); works in all four views (List, Tree, Diff, Paths); scroll position shared across view switches.

**Fixed (after architecture review)**
- Empty-first-mount: a view first painted while the filter hides everything now recovers its full window.
- Shared-scroller desync: switching views adopts the scroller's current position instead of a stale one.
- Density toggle now reaches all views, not just Tree.
- Density change re-measures row height instead of using a stale value.
- InlineName editor no longer loses draft text on unmount.
- Cancel map is now sender-scoped so a second scan properly cancels the first.

## [0.3.0] — 2026-11-25
### Foundation (features 26–35)

**Added**
- **Per-type rules** — files and folders can have independent rules (Regex, Smart, Replace); "Same rule for both" syncs them.
- **Replace steps rail** — chain multiple clean/insert/remove/number/case/rewrite steps with live preview.
- **Honest inference** — pattern inference says "cannot express" when examples need rewrites; replace inference returns ≥3 steps.
- **Depth window** — Only / From / To depth modes with auto-detection from the scan; ancestors are containers, not targets.
- **Verification levels** — Standard (fast) and Verification (read-after-write + hash) selectable per apply.
- **Persistent settings** — last session (folder, scope, depth, rules), recent folders, and rule presets survive restart.
- **Jump-to-folder** — right-click any row to open its folder in Explorer.

**Fixed**
- Nested paths: apply order is deepest-first so a child inside a renamed parent lands correctly.
- Verification false alarms on nested renames eliminated.
- Journal durability: CSV + PowerShell undo script written atomically.

## [0.2.0] — 2026-11-28
### Replace rules, per-type rules, honest inference

**Added**
- Regex and Smart modes for pattern-based renaming.
- Replace mode with step chaining (clean, insert, remove, number, case, rewrite).
- Per-type rule assignment (files vs folders).
- Inference that reports when a transformation cannot be expressed as a simple pattern.

**Packaging**
- Portable and installer builds produced by CI on every `v*` tag.
- Smoke tests validate the shipped bundle (no dev hook, theme persists, first run empty).

## [0.1.0] — 2026-11-24
### Initial public release

**Core**
- Bulk file/folder rename with live preview.
- Pattern-based matching with capture groups.
- Tree, List, Diff, and Paths preview views.
- CSV journal + PowerShell undo script for every run.
- Windows path-length awareness (260 char limit).

---

**Links**
- Repository: https://github.com/msg-01/Renamer
- Releases: https://github.com/msg-01/Renamer/releases
- MIT license
