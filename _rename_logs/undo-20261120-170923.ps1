# Auto-generated undo script for log: C:\Users\micha\Documents\Default Project\_rename_logs\renames-20261120-170923.csv
# Reverts the renames recorded there. Safe to re-run.
param([switch]$Apply)

$csv = 'C:\Users\micha\Documents\Default Project\_rename_logs\renames-20261120-170923.csv'
if (-not (Test-Path -LiteralPath $csv)) { throw "Log not found: $csv" }

$rows = Import-Csv -LiteralPath $csv | Where-Object { $_.Status -eq 'OK' }
Write-Host "Rows to revert: $($rows.Count)"

foreach ($r in $rows) {
    if (-not (Test-Path -LiteralPath $r.NewFullPath)) {
        Write-Host "  MISSING  $($r.NewFullPath)" -ForegroundColor Yellow
        continue
    }
    if (Test-Path -LiteralPath $r.OldFullPath) {
        Write-Host "  CONFLICT $($r.OldFullPath) already exists" -ForegroundColor Yellow
        continue
    }
    if ($Apply) {
        Rename-Item -LiteralPath $r.NewFullPath -NewName $r.OldName -ErrorAction Stop
        Write-Host "  reverted $($r.NewName) -> $($r.OldName)"
    }
    else {
        Write-Host "  would revert $($r.NewName) -> $($r.OldName)"
    }
}
