# Renamer

A professional, safe, and reversible bulk folder renaming desktop application
(Electron + React + Vite + TypeScript + Tailwind CSS).

This repository contains the new desktop app alongside existing project
material. The following pre-existing folders are **not** part of the app build
and are left untouched:

- `legacy/` — original PowerShell tooling and notes
- `docs/` — project documentation
- `_rename_logs/` — historical CSV journals and undo scripts

See `GOAL.md` for the full product specification.

## Layout

```
src/
  main/       Electron main process — all Node/filesystem access lives here
  preload/    contextBridge IPC bridge — the only API exposed to the UI
  renderer/   React + Tailwind UI (Vite root)
  shared/     Types shared across process boundaries
```

The renderer has no Node access. It talks to the main process exclusively
through `window.renamer`, defined in `src/preload/index.ts`.

## Requirements

- Node.js 20.19+ / 22.12+ (developed on Node 24)
- npm 7+

## Getting started

```powershell
npm install
npm run dev
```

`npm run dev` starts the Vite dev server and opens the Electron window with
hot reload.

## Other commands

```powershell
npm run build       # production bundles for main, preload and renderer -> out/
npm run preview     # run the built app
npm run typecheck   # TypeScript check, no emit
```

## Current status

The UI is a Hello World smoke test that also verifies the secure IPC bridge
(the "Check app version" button calls the main process through the preload
script). The renaming engine, preview table, journaling and undo UI are next.
