#Requires -Version 5.1
<#
.SYNOPSIS
    Renames one series' chapter folders and cryptographically verifies no data changed.

.DESCRIPTION
    Wraps Rename-ChapterFolders.ps1 with a before/after fingerprint.

    Fingerprint = every file's path, size and MD5. Paths are normalised by
    stripping the "_<6 hex>" suffix from any path segment, so a rename does not
    register as a change. After the rename it re-fingerprints and compares:
      - files missing / added / content-changed must all be 0 for PASS.

.PARAMETER SeriesPath
    A single series folder, e.g. 'F:\Manga18fx (EN)\Smart App Life'.

.PARAMETER Apply
    Perform the rename. Without it, this is a read-only preview.

.EXAMPLE
    .\Rename-SeriesVerified.ps1 -SeriesPath 'F:\Manga18fx (EN)\Smart App Life'
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, Position = 0)]
    [string]$SeriesPath,

    [switch]$Apply
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $SeriesPath -PathType Container)) {
    throw "Not a folder: $SeriesPath"
}

$series = (Resolve-Path -LiteralPath $SeriesPath).ProviderPath
$tool   = Join-Path $PSScriptRoot 'Rename-ChapterFolders.ps1'
if (-not (Test-Path -LiteralPath $tool)) {
    throw "Companion tool not found: $tool"
}

function Get-NormalizedRelPath {
    param([string]$Root, [string]$FullName)
    $rel = $FullName.Substring($Root.Length).TrimStart('\')
    $segs = $rel -split '\\'
    for ($i = 0; $i -lt $segs.Count; $i++) {
        $segs[$i] = $segs[$i] -replace '_[0-9a-f]{6}$', ''
    }
    ($segs -join '\')
}

function Get-Fingerprint {
    param([string]$Root)
    $map = @{}
    Get-ChildItem -LiteralPath $Root -Recurse -File -Force -ErrorAction SilentlyContinue | ForEach-Object {
        $key = Get-NormalizedRelPath -Root $Root -FullName $_.FullName
        $map[$key] = [PSCustomObject]@{
            Size = $_.Length
            Hash = (Get-FileHash -LiteralPath $_.FullName -Algorithm MD5).Hash
        }
    }
    $map
}

Write-Host ''
Write-Host ('=' * 72) -ForegroundColor DarkGray
Write-Host "  $([IO.Path]::GetFileName($series))" -ForegroundColor Cyan
Write-Host ('=' * 72) -ForegroundColor DarkGray

$pending = @(Get-ChildItem -LiteralPath $series -Directory -Force |
             Where-Object { $_.Name -match '_[0-9a-f]{6}$' })

if ($pending.Count -eq 0) {
    Write-Host '  Nothing to rename (already clean).' -ForegroundColor Green
    return
}

Write-Host "  Chapter folders to rename: $($pending.Count)"
Write-Host '  Fingerprinting before...' -NoNewline
$before = Get-Fingerprint -Root $series
Write-Host " $($before.Count) files"

if (-not $Apply) {
    Write-Host '  PREVIEW ONLY - no changes made.' -ForegroundColor Yellow
    return
}

& $tool -Path $series -Apply | Out-Null

Write-Host '  Fingerprinting after...' -NoNewline
$after = Get-Fingerprint -Root $series
Write-Host " $($after.Count) files"

$missing = @($before.Keys | Where-Object { -not $after.ContainsKey($_) })
$added   = @($after.Keys  | Where-Object { -not $before.ContainsKey($_) })
$changed = @($before.Keys | Where-Object {
    $after.ContainsKey($_) -and $before[$_].Hash -ne $after[$_].Hash
})

$beforeBytes = ($before.Values | Measure-Object Size -Sum).Sum
$afterBytes  = ($after.Values  | Measure-Object Size -Sum).Sum

$pass = ($missing.Count -eq 0 -and $added.Count -eq 0 -and $changed.Count -eq 0 -and $beforeBytes -eq $afterBytes)

if ($pass) {
    Write-Host "  PASS  $($after.Count) files, $afterBytes bytes, 0 changed" -ForegroundColor Green
    Write-Output "RESULT|PASS|$($after.Count)|$afterBytes"
}
else {
    Write-Host '  FAIL' -ForegroundColor Red
    Write-Host "    missing=$($missing.Count) added=$($added.Count) changed=$($changed.Count)"
    Write-Host "    bytes before=$beforeBytes after=$afterBytes"
    $missing | Select-Object -First 5 | ForEach-Object { Write-Host "    MISSING $_" -ForegroundColor Red }
    $added   | Select-Object -First 5 | ForEach-Object { Write-Host "    ADDED   $_" -ForegroundColor Red }
    $changed | Select-Object -First 5 | ForEach-Object { Write-Host "    CHANGED $_" -ForegroundColor Red }
    Write-Output "RESULT|FAIL|$($missing.Count)|$($added.Count)|$($changed.Count)"
    exit 1
}
