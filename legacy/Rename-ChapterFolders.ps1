#Requires -Version 5.1
<#
.SYNOPSIS
    Removes trailing "_<6 hex chars>" ID suffixes from folder names.

.DESCRIPTION
    Downloaders frequently append a short hash/ID to chapter folders, e.g.
        Chapter 1_bb5ec6   ->   Chapter 1
    This script finds those folders and renames them. The files inside are
    never touched: renaming a directory only changes its entry in the parent
    directory's index, not the contents.

    PORTABLE MODE
    If -Path is omitted, the script operates on the folder it lives in.
    Copy it to a drive root (F:\) and double-click the companion .bat, and it
    will scan that whole drive. Copy it to any folder and it scans that folder.

    Default behaviour is a DRY RUN (nothing is changed). Use -Apply to commit.
    Every applied rename is written to a CSV audit log, and a matching undo
    script is generated next to it.

.PARAMETER Path
    Root folder to scan recursively. Defaults to the folder containing this
    script.

.PARAMETER Pattern
    Regex used to detect the suffix. Must contain a 'base' group holding the
    name to keep. Default: ^(?<base>.+)_[0-9a-f]{6}$

.PARAMETER Apply
    Actually perform the renames. Without this switch nothing is modified.

.PARAMETER IncludeUppercaseHex
    Also match uppercase hex suffixes (A-F). Off by default to avoid
    misinterpreting titles that legitimately end in "_" + letters a-f.

.PARAMETER LogDirectory
    Where to write audit logs. Defaults to a "_rename_logs" folder beside
    this script.

.PARAMETER Force
    Allow scanning the Windows system drive (C:\) or its root.

.EXAMPLE
    .\Rename-ChapterFolders.ps1
    Previews this script's own folder.

.EXAMPLE
    .\Rename-ChapterFolders.ps1 -Path 'F:\Manga18fx (EN)' -Apply
    Renames under a specific folder.

.EXAMPLE
    .\Rename-ChapterFolders.ps1 -Path 'F:\' -Apply
    Renames across an entire drive.
#>
[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [string]$Path,

    [string]$Pattern = '^(?<base>.+)_[0-9a-f]{6}$',

    [switch]$Apply,

    [switch]$IncludeUppercaseHex,

    [string]$LogDirectory,

    [switch]$Force
)

$ErrorActionPreference = 'Stop'

# ----------------------------------------------------------------------------
# Helpers
# ----------------------------------------------------------------------------
function Write-Section {
    param([string]$Text)
    Write-Host ''
    Write-Host ('-' * 72) -ForegroundColor DarkGray
    Write-Host "  $Text" -ForegroundColor Cyan
    Write-Host ('-' * 72) -ForegroundColor DarkGray
}

function Get-CandidateDirectories {
    param(
        [string]$Root,
        [string]$Regex,
        [ref]$Scanned
    )

    $found  = New-Object System.Collections.Generic.List[object]
    $stack  = New-Object System.Collections.Generic.Stack[string]
    # NOTE: must not be named $regex - that collides with $Regex (case-insensitive)
    # and the [string] parameter constraint would coerce the Regex object to text.
    $re     = [regex]::new($Regex)
    $count  = 0

    $stack.Push($Root)

    while ($stack.Count -gt 0) {
        $current = $stack.Pop()

        # Enumerate one level. Access-denied / path-too-long just skips.
        $subs = $null
        try { $subs = [System.IO.Directory]::GetDirectories($current) }
        catch { continue }

        foreach ($s in $subs) {
            $count++
            if ($count % 2000 -eq 0) { Write-Host '.' -NoNewline -ForegroundColor DarkGray }

            $name = [System.IO.Path]::GetFileName($s)

            if ($name -eq '$RECYCLE.BIN' -or $name -eq 'System Volume Information') { continue }

            # Never follow junctions / symlinks - prevents infinite loops and
            # accidental cross-drive traversal.
            $attrs = $null
            try { $attrs = [System.IO.File]::GetAttributes($s) }
            catch { continue }
            if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { continue }

            $m = $re.Match($name)
            if ($m.Success -and $m.Groups['base'].Success -and $m.Groups['base'].Value.Trim()) {
                $found.Add([PSCustomObject]@{
                    Directory = New-Object System.IO.DirectoryInfo $s
                    OldName   = $name
                    NewName   = $m.Groups['base'].Value.Trim()
                })
            }

            $stack.Push($s)
        }
    }

    $Scanned.Value = $count
    $found
}

# ----------------------------------------------------------------------------
# Resolve target
# ----------------------------------------------------------------------------
if (-not $Path) {
    $Path = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
    $portable = $true
}
else {
    $portable = $false
}

if (-not (Test-Path -LiteralPath $Path)) {
    throw "Path not found: $Path"
}

$root = (Resolve-Path -LiteralPath $Path).ProviderPath
if ($root -match '^[A-Za-z]:$') { $root = "$root\" }

if ($IncludeUppercaseHex) {
    $Pattern = $Pattern -replace '\[0-9a-f\]', '[0-9a-fA-F]'
}

if (-not $LogDirectory) {
    $scriptDir    = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
    $LogDirectory = Join-Path $scriptDir '_rename_logs'
}

$isDriveRoot  = $root -match '^[A-Za-z]:\\$'
$isSystemRoot = $isDriveRoot -and ($root.TrimEnd('\') -ieq $env:SystemDrive.TrimEnd('\'))

Write-Section 'CONFIGURATION'
Write-Host "  Root            : $root$(if ($portable) { '   (portable mode - this script''s own folder)' })"
Write-Host "  Pattern         : $Pattern"
Write-Host "  Mode            : $(if ($Apply) { 'APPLY (will modify the filesystem)' } else { 'DRY RUN (no changes)' })"
Write-Host "  Log directory   : $LogDirectory"

if ($isDriveRoot) {
    Write-Host ''
    Write-Host "  NOTE: this is a drive root. The entire $root will be scanned." -ForegroundColor Yellow
}
if ($isSystemRoot -and -not $Force) {
    Write-Host ''
    Write-Host '  REFUSING: this is the Windows system drive.' -ForegroundColor Red
    Write-Host '  Re-run with -Force only if you are certain.' -ForegroundColor Red
    return
}

# ----------------------------------------------------------------------------
# Scan
# ----------------------------------------------------------------------------
Write-Section 'SCANNING'
$scanned = 0
$candidates = @(Get-CandidateDirectories -Root $root -Regex $Pattern -Scanned ([ref]$scanned))
Write-Host ''
Write-Host "  Directories inspected : $scanned"
Write-Host "  Folders matched       : $($candidates.Count)"

if ($candidates.Count -eq 0) {
    Write-Host ''
    Write-Host '  Nothing to do.' -ForegroundColor Green
    return
}

# ----------------------------------------------------------------------------
# Safety analysis
# ----------------------------------------------------------------------------
$collisions = @()
$existing   = @()
$planned    = @()
$seen       = @{}

foreach ($c in $candidates) {
    $parent = $c.Directory.Parent.FullName
    $target = Join-Path $parent $c.NewName
    $key    = "$parent|$($c.NewName)"

    if ($seen.ContainsKey($key)) { $collisions += $c; continue }
    $seen[$key] = $true

    if ($c.NewName -eq $c.OldName) { continue }
    if (Test-Path -LiteralPath $target) {
        $existing += [PSCustomObject]@{ Candidate = $c; Target = $target }
        continue
    }
    $planned += $c
}

Write-Section 'SAFETY CHECKS'
Write-Host "  Duplicate targets      : $($collisions.Count)"
Write-Host "  Target already exists  : $($existing.Count)"
Write-Host "  Ready to rename        : $($planned.Count)"

if ($collisions.Count -gt 0) {
    Write-Host ''
    Write-Host '  COLLISIONS (skipped):' -ForegroundColor Yellow
    $collisions | ForEach-Object { Write-Host "    $($_.Directory.FullName)" -ForegroundColor Yellow }
}
if ($existing.Count -gt 0) {
    Write-Host ''
    Write-Host '  PRE-EXISTING TARGETS (skipped):' -ForegroundColor Yellow
    $existing | ForEach-Object { Write-Host "    $($_.Target)" -ForegroundColor Yellow }
}

# ----------------------------------------------------------------------------
# Preview
# ----------------------------------------------------------------------------
Write-Section "PREVIEW (first 20 of $($planned.Count))"
$planned | Select-Object -First 20 | ForEach-Object {
    Write-Host ("    {0,-45} -->  {1}" -f $_.OldName, $_.NewName)
}
if ($planned.Count -gt 20) { Write-Host "    ... and $($planned.Count - 20) more" }

# ----------------------------------------------------------------------------
# Apply
# ----------------------------------------------------------------------------
if (-not $Apply) {
    Write-Section 'DRY RUN COMPLETE'
    Write-Host '  No changes were made.' -ForegroundColor Green
    Write-Host '  Re-run with -Apply to perform the renames.' -ForegroundColor Green
    return
}

if ($planned.Count -eq 0) {
    Write-Section 'NOTHING TO APPLY'
    return
}

if (-not (Test-Path -LiteralPath $LogDirectory)) {
    New-Item -ItemType Directory -Path $LogDirectory -Force | Out-Null
}

$stamp   = Get-Date -Format 'yyyyMMdd-HHmmss'
$logCsv  = Join-Path $LogDirectory "renames-$stamp.csv"
$records = New-Object System.Collections.Generic.List[object]

Write-Section 'APPLYING'

# Deepest paths first so a child rename never invalidates a parent's path.
$ordered = $planned | Sort-Object { $_.Directory.FullName.Length } -Descending

$ok = 0; $fail = 0; $skipped = 0
$i = 0

foreach ($c in $ordered) {
    $i++
    $oldFull = $c.Directory.FullName
    $parent  = $c.Directory.Parent.FullName

    $status = 'OK'; $errorText = ''
    try {
        $current = Get-Item -LiteralPath $oldFull -ErrorAction Stop
        if ($current.Name -ne $c.OldName) {
            $status    = 'SKIPPED'
            $errorText = 'Name changed since scan'
            $skipped++
        }
        else {
            Rename-Item -LiteralPath $oldFull -NewName $c.NewName -ErrorAction Stop
            $ok++
        }
    }
    catch {
        $status    = 'FAILED'
        $errorText = $_.Exception.Message
        $fail++
    }

    $records.Add([PSCustomObject]@{
        Timestamp   = (Get-Date).ToString('o')
        Status      = $status
        Parent      = $parent
        OldName     = $c.OldName
        NewName     = $c.NewName
        OldFullPath = $oldFull
        NewFullPath = (Join-Path $parent $c.NewName)
        Error       = $errorText
    })

    if ($i % 100 -eq 0) { Write-Host "    processed $i / $($ordered.Count)" }
}

$records | Export-Csv -LiteralPath $logCsv -NoTypeInformation -Encoding UTF8

# ----------------------------------------------------------------------------
# Undo script
# ----------------------------------------------------------------------------
$undoPath = Join-Path $LogDirectory "undo-$stamp.ps1"
$undoContent = @"
# Auto-generated undo script for log: $logCsv
# Reverts the renames recorded there. Safe to re-run.
param([switch]`$Apply)

`$csv = '$($logCsv -replace "'", "''")'
if (-not (Test-Path -LiteralPath `$csv)) { throw "Log not found: `$csv" }

`$rows = Import-Csv -LiteralPath `$csv | Where-Object { `$_.Status -eq 'OK' }
Write-Host "Rows to revert: `$(`$rows.Count)"

foreach (`$r in `$rows) {
    if (-not (Test-Path -LiteralPath `$r.NewFullPath)) {
        Write-Host "  MISSING  `$(`$r.NewFullPath)" -ForegroundColor Yellow
        continue
    }
    if (Test-Path -LiteralPath `$r.OldFullPath) {
        Write-Host "  CONFLICT `$(`$r.OldFullPath) already exists" -ForegroundColor Yellow
        continue
    }
    if (`$Apply) {
        Rename-Item -LiteralPath `$r.NewFullPath -NewName `$r.OldName -ErrorAction Stop
        Write-Host "  reverted `$(`$r.NewName) -> `$(`$r.OldName)"
    }
    else {
        Write-Host "  would revert `$(`$r.NewName) -> `$(`$r.OldName)"
    }
}
"@
Set-Content -LiteralPath $undoPath -Value $undoContent -Encoding UTF8

# ----------------------------------------------------------------------------
# Verify
# ----------------------------------------------------------------------------
Write-Section 'VERIFYING'
$scannedAfter = 0
$remaining = @(Get-CandidateDirectories -Root $root -Regex $Pattern -Scanned ([ref]$scannedAfter))
Write-Host ''
Write-Host "  Folders still matching the pattern: $($remaining.Count)"

Write-Section 'RESULT'
Write-Host "  Renamed : $ok" -ForegroundColor Green
if ($skipped) { Write-Host "  Skipped : $skipped" -ForegroundColor Yellow }
if ($fail)    { Write-Host "  Failed  : $fail"  -ForegroundColor Red }
Write-Host ''
Write-Host "  Audit log : $logCsv"
Write-Host "  Undo      : $undoPath"
