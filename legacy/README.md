# Chapter Folder Renamer

Strips the `_<6 hex>` ID suffix that downloaders append to folder names.

```
Chapter 1_bb5ec6   ->   Chapter 1
```

Files inside are untouched. Renaming a directory only rewrites its entry in the
parent directory, not the contents.

---

## Portable mode (recommended)

**Drop `Rename-Here.bat` + `Rename-ChapterFolders.ps1` anywhere and double-click.**

The tool scans **the folder it is sitting in**. No path typing, no config.

| Where you put it | What it scans |
|---|---|
| `F:\` (a drive root) | the entire `F:\` drive |
| `F:\Manga18fx (EN)\` | that one series |
| `D:\Stuff\Comics\` | that tree |
| a USB stick root | that stick |

A copy is already deployed at `F:\`. Double-click `F:\Rename-Here.bat`.

It always runs a **preview first**, then asks you to type `YES` before changing
anything.

---

## Manual mode (pick a path yourself)

Double-click `Rename-Folders.bat` for a menu:

```
[1] Preview  (dry run)
[2] Apply    (renames + writes undo script)
[3] Undo     (revert the most recent run)
[4] Change target folder
[5] Exit
```

Its default target is its own folder; option 4 lets you type any path.

---

## Command line

```powershell
# Portable: scan this script's own folder
.\Rename-ChapterFolders.ps1

# Specific folder
.\Rename-ChapterFolders.ps1 -Path 'F:\Manga18fx (EN)'

# Whole drive
.\Rename-ChapterFolders.ps1 -Path 'F:\'

# Apply
.\Rename-ChapterFolders.ps1 -Path 'F:\' -Apply
```

If scripts are blocked:

```powershell
powershell -ExecutionPolicy Bypass -File .\Rename-ChapterFolders.ps1
```

---

## Undo

Every `-Apply` run writes a timestamped log **and** a matching undo script:

```powershell
.\_rename_logs\undo-20261120-182653.ps1            # preview the revert
.\_rename_logs\undo-20261120-182653.ps1 -Apply     # execute the revert
```

Logs live next to whichever copy of the script you ran.

---

## What it deliberately does NOT touch

The pattern is strict: `^(.+)_[0-9a-f]{6}$` — only a trailing underscore plus
**exactly six lowercase hex characters**.

These are left alone, because their underscores are part of a real title:

- `For Sale_ Fallen Lady, Never Used`
- `Is This The Way that You Do It_`

Uppercase-hex suffixes (`_ZZZZZZ`, `_A1B2C3`) are ignored by default to avoid
false positives. Pass `-IncludeUppercaseHex` to match those too.

Custom suffixes are possible via `-Pattern`. For extractor leftovers like
`Chapter 42_3c5060_tmp`:

```powershell
.\Rename-ChapterFolders.ps1 -Path 'F:\...' -Pattern '^(?<base>.+)_[0-9a-f]{6}_tmp$' -Apply
```

---

## Safety behaviour

- **Off by default.** Nothing is written unless `-Apply` is passed.
- **Whole-drive guard.** Detects a drive root and says so before scanning.
- **System-drive guard.** Refuses `C:\` unless you pass `-Force`.
- **No junction traversal.** Skips reparse points, so `C:\` cannot loop through
  `Documents and Settings`. Verified against 169,165 directories.
- **Access-denied tolerant.** Unreadable folders are skipped, not fatal.
- **Collision check.** Two folders mapping to the same name are both skipped.
- **Pre-existing target check.** Existing target folders are skipped.
- **Deepest-first ordering.** Child renames never invalidate a parent's path.
- **Pre-rename recheck.** Name changed since scan -> skipped.
- **Post-run verification.** Re-scans and reports remaining matches.
- **Per-item results.** Every rename logged `OK` / `SKIPPED` / `FAILED`.

---

## Idempotency

Safe to run repeatedly. Already-clean folders no longer match the pattern, so
they are ignored. If your downloader keeps adding new chapters with hashes,
just double-click `Rename-Here.bat` again later.

## Long paths

Windows PowerShell 5.1 has a 260-character path limit; over-long paths are
skipped rather than fatal. Run under PowerShell 7 (`pwsh`) for native long-path
support.
