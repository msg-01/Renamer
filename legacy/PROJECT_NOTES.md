# Chapter Folder Renamer — Project Notes

## Goal
Strip downloader-appended `_<6 hex>` ID suffixes from manga chapter folder names
on the F: drive, without touching any data inside.

`Chapter 1_bb5ec6` -> `Chapter 1`

## Status: DONE

## Results (2026-11-20, 17:04–18:27)

| Metric | Value |
|---|---|
| Series processed | 41 |
| Folders renamed | **2,162** |
| Renames failed | **0** |
| Files verified | 89,895 |
| Data size | 49.30 GB |

| Root | Series | Dirs | Files | GB |
|---|---|---|---|---|
| `F:\Manga18fx (EN)` | 37 | 1,963 | 78,562 | 43.08 |
| `F:\The Blank (EN)` | 4 | 244 | 11,333 | 6.22 |

Every series passed a before/after MD5 fingerprint comparison:
files missing 0, files added 0, content changed 0, byte totals identical.

### `_tmp` folders — RESOLVED
The four `_tmp` folders in *The Patrons Daughters* were verified complete
(65/67/64/65 real images, zero empty files) and renamed to `Chapter 42`–`Chapter 45`
using a second pass with pattern `^(?<base>.+)_[0-9a-f]{6}_tmp$`.
Verified: 4,457 files, 0 missing, 0 added, 0 changed.
Undo: `_rename_logs\undo-20261120-182653.ps1`.

## Stack
Windows PowerShell 5.1. No dependencies.

## Modes

**Portable ("HERE") mode** — `Rename-Here.bat` scans the folder it sits in.
Top-level files and folders are copied to the drive root, so double-clicking
`F:\Rename-Here.bat` works on `F:\`. Same files work on any drive or folder.
Implementation: `-Path` is optional and defaults to `$PSScriptRoot`.

**Manual mode** — `Rename-Folders.bat` is a menu with a path prompt.

## Entry points
| Command | Purpose |
|---|---|
| `Rename-Here.bat` | Portable: scan this file's own folder |
| `Rename-Folders.bat` | Menu: preview / apply / undo / change path |
| `.\Rename-ChapterFolders.ps1` | Dry run on this script's folder |
| `.\Rename-ChapterFolders.ps1 -Path 'F:\...'` | Dry run on a path |
| `.\Rename-ChapterFolders.ps1 -Path 'F:\...' -Apply` | Apply |
| `.\Rename-SeriesVerified.ps1 -SeriesPath 'F:\...\Series' -Apply` | Apply + MD5 proof |

## Deployed copies
`F:\Rename-Here.bat`, `F:\Rename-Folders.bat`, `F:\Rename-ChapterFolders.ps1`


## Key decision: pattern precision
The naive rule `_.*$` (delete everything after the first underscore) would have
destroyed two legitimate titles:

- `For Sale_ Fallen Lady, Never Used`
- `Is This The Way that You Do It_`

The shipped pattern is therefore strict:

```
^(?<base>.+)_[0-9a-f]{6}$
```

Only a trailing underscore plus **exactly six lowercase hex characters**.
Uppercase hex is ignored unless `-IncludeUppercaseHex` is passed.

## Environment finding: the downloader is active
While scanning, a download of *Shattered Ties* extracted 12 chapters mid-scan,
and `The Blank (EN)`'s four `.zip` files were later extracted into folders
(17:02:55–17:05:05). Counts moved 1,825 -> 1,888 -> 1,923 -> 1,963.

Consequence: **new downloads will arrive with hash suffixes again.** The tool is
idempotent, so re-running the same two commands fixes them. Re-run after any
download session.

The downloader also mangles names itself — it stripped the apostrophe from
`The Patron's Daughters` (now `The Patrons Daughters`) when extracting.

## Open item (left alone by choice)

**One duplicate** in `Joystick Joyride`: `Chapter 2_64d7a3 (1)`.
Byte-identical to `Chapter 2` — all 56 files match by MD5, same 50,435,591
bytes. Deleting would reclaim ~48 MB. Kept deliberately; not deleted.

## Remaining underscore folders on F: (all intentional)

```
The Blank (EN)\Joystick Joyride\Chapter 2_64d7a3 (1)     <- duplicate, kept
Manga18fx (EN)\For Sale_ Fallen Lady, Never Used         <- real title
Manga18fx (EN)\Is This The Way that You Do It_           <- real title
```

## Portability rewrite (2026-11-20, 18:30)

Made the tool work on whatever folder it lives in, per user request.

Changes:
1. `-Path` is now optional and defaults to `$PSScriptRoot`.
2. Replaced `Get-ChildItem -Recurse` with a manual stack-based walker using
   `[System.IO.Directory]::GetDirectories`, because the built-in recursion
   follows junctions and can loop forever (`C:\Documents and Settings`).
   The walker skips `ReparsePoint` attributes explicitly.
3. Added a whole-drive notice and a hard refusal for `C:\` unless `-Force`.
4. Scanning now reports "Directories inspected" for large-drive confidence.

### Bug found and fixed during testing
The first portable build threw `[System.String] does not contain a method named
'Match'`. Cause: `$regex` and the parameter `$Regex` are the **same variable** in
PowerShell (case-insensitive names), so the `[string]` type constraint on the
parameter coerced the compiled `Regex` object back to a string.
Fix: renamed the local to `$re`. A code comment marks the trap.

### Verification
| Test | Result |
|---|---|
| Portable, no `-Path`, sandbox with self-referencing junction | 10 dirs, 0.47s, no loop, 4 renamed |
| Protected title in sandbox | untouched |
| Nested subfolder series | renamed correctly |
| `-Path 'F:\.'` | resolved to `F:\`, 2,211 dirs, 0 matches |
| `-Path 'C:\'` | refused |
| `-Path 'C:\' -Force` | 169,165 dirs scanned, no hang, 0 matches |
| `Rename-Here.bat` end-to-end from `F:\` | preview correct, confirm prompt works |
| Dry run leaves no `_rename_logs` | confirmed |

## Safety model
- Dry run by default; `-Apply` required to write.
- Collision and pre-existing-target checks; conflicts are skipped, not forced.
- Deepest-first ordering so parent renames never invalidate child paths.
- Name re-checked immediately before each rename.
- Every rename logged `OK` / `SKIPPED` / `FAILED` with the error text.
- Every `-Apply` writes a timestamped undo script.
