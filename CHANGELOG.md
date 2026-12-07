# Changelog

All notable changes to Renamer are documented here. Each entry shows what
changed since the previous release. Versions follow
[Semantic Versioning](https://semver.org/).

## [0.7.0] — 2026-12-07

### What's new since v0.6.0

#### Workflow

- **Drag and drop** — drop a folder onto the window to scan it. Drop several and they join the queue. Files are refused with a clear message, and the overlay only appears while a real file drag is in progress.
- **Folder queue** — "Add to queue" scans several folders into one merged preview. Each root keeps its own tree; nested picks are collapsed so no file can be renamed twice, and the queue bar removes a root without leaving the rest behind.
- **Apply a group** — a Groups panel applies a subset per folder or per status ("Ready to rename", "Blocked", "Need you"), over exactly the rows on screen. A group only offers the rows that are actually ready.
- **Run again** — every run now records the rule, scope and depth it was made under beside its journal. History offers "Run again" to reopen that folder with the same rule and scan it afresh.
- **Preset suggestions** — after a scan, presets whose rule matches the names on screen are offered under "Fits this folder", with the exact match count. Suggestions are computed by the same engine as the scan, so a preset can never claim a match the rule would not make.
- **Command palette** — Ctrl+K opens a fuzzy command search: choose folders, rescan, select, simulate, apply, switch views and themes, or apply a preset, all from the keyboard.

[Full Changelog: v0.6.0...v0.7.0](https://github.com/msg-01/Renamer/compare/v0.6.0...v0.7.0)

## [0.6.0] — 2026-12-04

### What's new since v0.5.0

#### Intelligence

- **Sequence detection** — names like `Ep1…Ep12` are recognised as one literal with a varying number. Relaxed inference offers a step that rewrites the literal and keeps the number, including 1 → 2 digit zero-padding (`Ep8` → `Episode 08`).
- **Date-format detection** — packed dates such as `20250101` become `2025-01-01` with a single regex step, and any surrounding text (`photo_20250101`) is kept.
- **Try again with looser rules** — when inference says "cannot express", a new button retries with sequence and date shapes enabled. Relaxed answers are still verified against every example before they are offered, and renumbering is refused rather than guessed.
- **Per-example breakdown** — a failing inference now names the example that disagrees, shows it next to the example it conflicts with, and tells you which one to check for a typo. Pairs are only named when inference fails on just those two; otherwise it says where inference first failed, without guessing blame.
- **Confidence score** — every inferred rule carries high / medium / low confidence based on how many examples support it. Rules found through relaxation are downgraded one level.
- **Inference preview** — a candidate rule is dry-run over the scanned names before you accept it: "N of M would change", with up to eight sample renames. Read only — nothing touches the disk and no journal is written. Per-type rules preview only their own type, and the preview answers from your last completed scan of that folder.
- **More examples** — up to ten example pairs (was three), for hard cases where three pairs underdetermine the rule.

[Full Changelog: v0.5.0...v0.6.0](https://github.com/msg-01/Renamer/compare/v0.5.0...v0.6.0)

## [0.5.0] — 2026-12-03

### What's new since v0.4.0

#### Safety

- **Revert preview** — open any past run to see exactly what will be restored. Each row shows the current on-disk path (resolved through renamed ancestors), the original name it will restore to, and whether it's blocked ("No longer on disk" or "name already exists").
- **Per-row revert** — inside the revert preview, tick only the rows you want to undo. Ancestor resolution still uses the full rename map, so a child inside a renamed parent is found correctly even if the parent isn't selected.
- **Simulate apply** — a new Simulate button runs every rename check (collisions, existing targets, path length, protected names, invalid names) without touching the disk or writing a journal, and reports what would happen.
- **Path-length guard** — the Windows 260-character limit is enforced at scan time (rows marked failed) and again at apply, so preview and apply can never disagree. The footer warns "N row(s) would exceed the Windows path limit."
- **Protected names list** — an editable list (Settings → Protected names) of names that are never offered for rename. Case-insensitive, persisted in settings, enforced at scan (skipped) and re-checked at apply (blocked) so a stale preview cannot bypass it.

#### Fixes

- The protected-name check at apply now keys on the actual disk filename instead of the renderer-supplied name, closing an IPC-spoofing gap.
- The bridge end-to-end test migrated from the removed `readRun` API to the new `previewRevert` contract.
- The UI probe's window-mount assertion now derives its expected count from the live viewport, removing a false failure when the OS window opens shorter.

[Full Changelog: v0.4.0...v0.5.0](https://github.com/msg-01/Renamer/compare/v0.4.0...v0.5.0)

## [0.4.0] — 2026-12-02

### What's new since v0.3.0

#### Scale

- **Row virtualization** — only the rows in the visible window are mounted; the 400-row cap is gone. Works in all four views (Tree, List, Diff, Paths), and the scroll position is shared across view switches.
- **Precompiled step regexes** — replace steps compile their regex once and clone it per use, so 78k-file scans stop recompiling patterns on every row.
- **Scan cancellation** — a Stop button aborts a long scan mid-tree; the last completed preview stays on screen.
- **Progress ETA** — a rate-based time estimate appears in the footer once enough samples exist, and stays silent when the evidence is thin.
- **Density toggle** — Compact or Comfortable row height, persisted in settings, applies to all preview views.

#### Fixes

- A view first painted while the filter hides everything now recovers its full window on the next paint.
- Switching views adopts the scroller's current position instead of a stale one.
- The density toggle now reaches all views, not just Tree, and re-measures row height instead of using a stale value.
- The inline name editor no longer loses draft text on unmount.
- The cancel map is sender-scoped, so a second scan properly cancels the first.

[Full Changelog: v0.3.0...v0.4.0](https://github.com/msg-01/Renamer/compare/v0.3.0...v0.4.0)

## [0.3.0] — 2026-12-01

### What's new since v0.2.0

#### Rule language

- **Numbering steps** — zero-padded counters in scan order, with padding, start number and position.
- **Case steps** — UPPER, lower or Title Case, on the whole name or every match.
- **Extension steps** — `.jpeg` → `.jpg`, or drop the suffix, without touching the rest of the name.
- **Whitespace steps** — trim the ends and collapse repeated spaces.
- **Character removal steps** — strip or convert a set such as `._`.
- **Insert steps** — text at the start, the end, or after a character count.
- **Reorder steps** by dragging, move them with `Alt+Arrow`, pause one without deleting it, and copy the whole step list to the other type's slot.

#### Workflow

- **Rule presets** that capture the rule and scope.
- **Session restore** and recent folders.
- **Search/filter box** and status chips over the preview.
- **A live step tester** that replays each step on a sample name.

#### Fixes

- The live tester no longer crashes on a half-typed regex; it marks the step as blocked and names the problem.
- The tester now follows the same file/folder semantics as the engine.
- Windows builds are unsigned. On first launch Windows may show "Windows protected your PC" — choose **More info → Run anyway**.

[Full Changelog: v0.2.0...v0.3.0](https://github.com/msg-01/Renamer/compare/v0.2.0...v0.3.0)

## [0.2.0] — 2026-11-28

### What's new since v0.1.0

#### Rule language

- **Regex mode** — full regular expressions with capture groups, same syntax as before.
- **Smart mode** — simple find/replace without regex syntax; `foo` → `bar` just works.
- **Replace mode** — chain steps: clean, insert, remove, number, case, rewrite.
- **Per-type rules** — files and folders can have different rules; "Same rule for both" keeps them in sync.
- **Honest inference** — when examples need rewrites, pattern inference says "cannot express" instead of guessing; replace inference returns three or more steps.

#### Packaging

- Portable and installer builds are produced by CI on every `v*` tag.
- Smoke tests validate the shipped bundle: no dev hook, theme persists, first run shows the empty state.

#### Fixes

- Escaping in Smart mode now handles `$` and regex metacharacters correctly.
- Replace steps no longer drop the extension when the pattern doesn't match it.
- Preview counts update immediately after a scope change.

[Full Changelog: v0.1.0...v0.2.0](https://github.com/msg-01/Renamer/compare/v0.1.0...v0.2.0)

## [0.1.0] — 2026-11-24

### What's new

Initial public release.

#### Core

- **Bulk rename with live preview** — see every change before it happens, across files and folders.
- **Pattern-based matching** — regex with capture groups, e.g. `(?<base>.+)_[0-9a-f]{6}` keeps `base` and drops the hash.
- **Four preview views** — Tree, List, Diff, and Paths; pick the one that fits the job.
- **CSV journal + PowerShell undo script** — written for every run, so one-click revert is always possible.
- **Windows path-length awareness** — the 260-character limit is checked at scan and apply.

#### Packaging

- Unsigned portable and installer builds. On first launch Windows may show "Windows protected your PC" — choose **More info → Run anyway**.

---

**Links**

- Repository: https://github.com/msg-01/Renamer
- Releases: https://github.com/msg-01/Renamer/releases
- MIT license
