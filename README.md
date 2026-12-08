# Renamer

Bulk-rename files and folders across a whole tree on Windows — safely, and with
an undo that actually works.

You describe the change once, by example:

```
Chapter 1_bb5ec6   →   Chapter 1
```

Renamer works out the rule, shows every rename it intends to make, and only
touches a file when you press the button. Every run writes a journal and a
`.ps1` undo script, so "undo" is a file operation, not a promise.

![Tree view of the interface](docs/screenshot.png)

## Why another renamer

Most bulk renamers either guess too much or too little. This one is built around
two rules:

1. **Nothing is dropped silently.** A folder that doesn't match the pattern is
   returned as `matched: false`, shown to you, and never renamed.
2. **Nothing is renamed without a way back.** Journals are written atomically
   before the first rename, and undo resolves renamed ancestors.

It was built for a real library of 2,162 chapter folders named `Title_hash`,
where a naive `_.*$` pattern would have destroyed titles like
`For Sale_ Fallen Lady, Never Used`.

## What it does

- Renames **files**, **folders**, or **both** in one batch.
- **Two rule languages** — *From examples* infers one keep-a-part pattern;
  *Replace* runs ordered find → replace steps (literal or regex), plus
  **numbering** steps (zero-padded counters in scan order), **case** steps
  (UPPER, lower or Title Case, on the whole name or just the match),
  **extension** steps (`.jpeg` → `.jpg`, or drop the suffix), **whitespace**
  cleanup (trim the ends, collapse repeated spaces), **character removal**
  (strip or convert a set such as `._`) and **insert** steps (text at the
  start, the end, or after a character count). When a pattern
  cannot express the change — a prefix removed *and* a season number rewritten —
  Renamer says so and offers Replace, instead of asking for more examples it
  already has.
- **Per-type rules** — with **Both**, switch off *Same rule for both* to give
  files and folders their own rule. A type with no rule is left alone with a
  visible warning, not listed as thousands of outliers.
- **Honest counts** — rows the rule ran on and left unchanged are counted as
  *already correct*, not hidden and not offered as work.
- **Depth control** — the folder you scan is not always the level you rename.
  Point at `E:\Manga`, and rename only what sits three levels down.
  *From level N* renames everything from N down; *Only level N* renames exactly
  that level and leaves deeper rows alone. The level is learned from your
  example and can always be set by hand.
- **Four views** — List, Tree, Diff, Paths — over one shared selection, so
  switching views never changes what will be renamed.
- **Drag and drop** — drop a folder on the window to scan it; drop several and
  they join the queue.
- **Folder queue** — scan several folders into one merged preview. Each root
  keeps its own tree, nested picks collapse so nothing can be renamed twice,
  and apply runs one careful request per root.
- **Apply a group** — apply a subset per folder or per status ("Ready",
  "Blocked", "Need you") over exactly the rows on screen.
- **Run again** — every run records the rule, scope and depth it was made
  under beside its journal, so History can reopen that folder with the same
  rule and scan it afresh.
- **Preset suggestions** — after a scan, saved presets whose rule fits the
  names on screen are offered with the exact match count, computed by the
  same engine as the scan.
- **Command palette** — Ctrl+K finds any action by name: folders, rescan,
  select, simulate, apply, views, themes, presets.
- **Honest selection** — a folder's checkbox drives its whole branch and shows
  a dash with `n of m` when only part of it is selected. Clicking the row
  instead of the box selects the folder alone.
- **Outliers are surfaced**, never hidden. Choose Bucket or Inline.
- **Three safety levels**: Standard (journal), Verify (size before/after), Deep
  MD5 (content hash before/after).
- **Undo** from the journal, plus a generated PowerShell script per run.

## Install (no build required)

1. Download `Renamer-<version>-setup.exe` from **Releases**.
2. Double-click it. No administrator rights, no UAC prompt; it installs to
   `%LOCALAPPDATA%\Programs\Renamer` and adds Desktop and Start Menu shortcuts.

A portable `.exe` is also published. Prefer the installer: the portable build
re-extracts roughly 250 MB to `%TEMP%` on every launch, which takes about 20
seconds the first time.

### If Windows warns you

The binaries are unsigned, so the first launch of a downloaded exe may show
*"Windows protected your PC"*. Choose **More info → Run anyway**. Removing that
prompt needs a paid code-signing certificate; nothing else triggers it.

## Run it from the repository (one click)

Cloned the repo and have Node.js 20.19+ or 22.12+? **Double-click
`Start Renamer.cmd`.**

It installs dependencies on the first run, builds if `out/` is missing, then
starts the app. `Start Renamer.cmd --rebuild` forces a rebuild first. If Node.js
is missing it explains both options and stops — it never installs anything
system-wide.

## Use

1. **Choose folder** — the tree you want to scan. You can also just drop a
   folder on the window, or queue several with **Add to queue**.
2. **What to rename** — Folders, Files, or Both.
3. **Rule** — type one current → desired example and press **Work out the rule**,
   or switch to **Replace** and add find → replace steps, including numbering,
   case, extension, spacing, removal and insert steps. With **Both**, the
   *Same rule for both* toggle gives files and folders separate rules.
4. **Depth** — accept the learned level, or set it with − / +.
5. **Review** — switch between List, Tree, Diff and Paths; untick anything you
   want left alone. **Groups** applies a subset per folder or per status, and
   Ctrl+K opens the command palette.
6. **Rename** — then verify in Explorer, or use **Undo** from the journal.
   Past runs can be replayed with **Run again** in History.

## Build from source

Requires Node.js 20.19+ or 22.12+ (developed on Node 24) and npm 7+.

```powershell
npm install
npm run dev        # Vite dev server + Electron window, hot reload
npm start          # run the built bundle (what Start Renamer.cmd calls)
npm run build      # production bundles -> out/
npm run typecheck  # TypeScript, no emit
npm test           # engine test suite (494 checks)
npm run dist       # NSIS installer + portable exe -> release/
```

## Publishing a release

```powershell
git tag v0.8.0
git push origin v0.8.0
```

`.github/workflows/release.yml` typechecks, runs the engine tests, builds the
installer and the portable exe on a clean Windows runner, and attaches both to
the GitHub Release. Nothing is published from a developer machine.

## Layout

```
src/
  main/       Electron main process — every filesystem operation lives here
  preload/    contextBridge IPC bridge — the only API the UI can call
  renderer/   React + Tailwind UI (Vite root)
  shared/     Types shared across process boundaries
test/         engine tests and the CDP end-to-end script
legacy/       the original PowerShell tooling, kept for reference
design/       interface prototypes and the headless render harness
```

The renderer has no Node access. It talks to the main process only through
`window.renamer`, and the main process refuses to rename outside the folders you
explicitly approved.

## Safety model

- Renames run **deepest-first**, so a folder rename never invalidates a child
  path mid-run.
- Journals are written **atomically** (temp file, then rename) and an intent
  journal is written **before** the first rename.
- An interrupted run leaves `PENDING` rows that the next launch reports.
- Drive roots are refused unless explicitly allowed.
- Protected titles are never matched by the default rule.

## Known limitations

- Windows only (the packaging and the undo script are Windows-specific).
- A name cycle inside one batch (`A→B`, `B→A`) is reported as a conflict rather
  than resolved.
- The preview renders at most 400 rows; the rename itself has no such limit.
- Deep MD5 shows no progress during the snapshot phase.

## License

MIT — see [LICENSE](LICENSE).
