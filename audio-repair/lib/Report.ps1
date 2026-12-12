# Final status per issue, and the Markdown + JSON repair report.

function Resolve-FinalStatus {
    # Sets FinalStatus (FIXED / PARTIALLY FIXED / UNRESOLVED) and FinalNote on every tracked issue.
    param([System.Collections.IDictionary]$Tracker, [object[]]$FinalIssues)
    $final = @{}
    foreach ($i in $FinalIssues) { $final[$i.Id] = $i }
    foreach ($id in @($Tracker.Keys)) {
        $t = $Tracker[$id]
        $now = $final[$id]
        if (-not $now) {
            $t.FinalStatus = 'FIXED'
            $t.FinalNote = switch ($t.Action) {
                'Fixed' { 'Repaired and verified by re-scan.' }
                'Applied' { 'Repaired and verified by the final test.' }
                'Improved' { 'Repaired; fully resolved by the final test.' }
                'NotAttempted' { 'Resolved as a side effect of another repair; verified by re-scan.' }
                default { "Not present in the final verification ($($t.Action))." }
            }
            continue
        }
        $better = $script:PriorityOrder[$now.Priority] -gt $script:PriorityOrder[$t.Priority]
        if (-not $better -and $t.MetricBetter -and -not [double]::IsNaN($t.MetricValue) -and -not [double]::IsNaN($now.MetricValue)) {
            $delta = $now.MetricValue - $t.MetricValue
            $better = if ($t.MetricBetter -eq 'lower') { $delta -lt -1 } else { $delta -gt 1 }
        }
        if ($better -or $t.Action -eq 'Improved') {
            $t.FinalStatus = 'PARTIALLY FIXED'
            $t.FinalNote = "Improved (now $($now.Priority): $($now.Title)). " + $(if ($now.ManualSteps) { "Next: $($now.ManualSteps)" } elseif ($now.Repair) { "Next: $($now.Repair)" } else { '' })
            continue
        }
        $t.FinalStatus = 'UNRESOLVED'
        $t.FinalNote = switch ($t.Action) {
            'NoAutoFix' { "Needs manual action: $($t.ManualSteps)" }
            'NeedsPermission' { "Needs the '$($script:PermissionCatalog[$t.Permission].Title)' permission$(if ($script:PermissionCatalog[$t.Permission].Admin) { ' (administrator)' })." }
            'NeedsReview' { 'Not applied automatically because it may be intentional. Run Manual mode to approve it.' }
            'Rejected' { 'You rejected this repair.' }
            'Deferred' { 'Deferred: low-priority polish is skipped while critical/high problems remain. Run again once they are solved.' }
            'Blocked' { "Blocked: $($t.ActionNote)" }
            'Failed' { "Repair failed: $($t.ActionNote)" }
            'Reverted' { "Repair made things worse and was rolled back automatically: $($t.ActionNote)" }
            'WouldApply' { 'Dry run: repair not applied.' }
            'Skipped' { 'Skipped by you.' }
            default { if ($t.ManualSteps) { "Still present. Manual action: $($t.ManualSteps)" } else { 'Still present after repair.' } }
        }
    }
    foreach ($i in $FinalIssues) {
        if (-not $Tracker.Contains($i.Id)) {
            $i.FinalStatus = 'UNRESOLVED'
            $i.FinalNote = 'New: found in the final verification. ' + $(if ($i.ManualSteps) { $i.ManualSteps } else { $i.Repair })
            $i.Action = 'NewInFinal'
            $Tracker[$i.Id] = $i
        }
    }
}

function Format-StatsRow {
    param([string]$Label, $Stats, $Ffmpeg)
    if (-not $Stats) { return "| $Label | n/a | n/a | n/a | n/a | n/a | n/a | n/a |" }
    if ($Stats.DigitalSilence) { return "| $Label | **silent** | silent | silent | silent | silent | - | - |" }
    $lufs = if ($Ffmpeg) { '{0:N1} (ffmpeg)' -f $Ffmpeg.Lufs } else { '{0:N1}' -f $Stats.LoudnessLufs }
    $tp = if ($Ffmpeg -and $null -ne $Ffmpeg.TruePeak) { '{0:N1} (ffmpeg)' -f $Ffmpeg.TruePeak } else { '{0:N1}' -f $Stats.TruePeakDbfs }
    '| {0} | {1:N1} | {2} | {3:N1} | {4:N1} | {5} | {6:N3}% | {7} |' -f $Label, $Stats.PeakDbfs, $tp, $Stats.NoiseFloorDbfs, $Stats.ActiveLevelDbfs, $lufs, $Stats.ClipPct, $Stats.Dropouts
}

function New-RepairReport {
    param($Ctx, [System.Collections.IDictionary]$Tracker, $Baseline, $Final, [int]$PenaltyBefore, [int]$PenaltyAfter)
    $items = @($Tracker.Values | Sort-Object @{ Expression = { $script:PriorityOrder[$_.Priority] } }, Id)
    $count = @{ 'FIXED' = 0; 'PARTIALLY FIXED' = 0; 'UNRESOLVED' = 0 }
    foreach ($i in $items) { $count[$i.FinalStatus]++ }
    $sb = New-Object System.Text.StringBuilder
    $w = { param($s) [void]$sb.AppendLine($s) }
    & $w "# Audio Repair Report"
    & $w ''
    $bt = [string][char]96
    $obsLine = if ($Ctx.Obs) { 'profile ' + $bt + $Ctx.Obs.ProfilePath + $bt + ', collection ' + $bt + $Ctx.Obs.CollectionPath + $bt } else { 'not found' }
    $dry = if ($Ctx.DryRun) { ' (dry run)' } else { '' }
    $ff = if ($Ctx.Ffmpeg) { 'yes' } else { 'no (loudness and true peak measured internally)' }
    & $w ("- Session: {0}{1}{0} - mode: **{2}**{3}" -f $bt, $Ctx.Session.Id, $Ctx.ModeName, $dry)
    & $w "- Computer: $env:COMPUTERNAME - administrator: $($Ctx.IsAdmin) - ffmpeg: $ff"
    & $w "- OBS: $obsLine"
    & $w ("- Backup: {0}{1}{0} - roll everything back with {0}.\AudioRepair.ps1 -Mode Rollback -Session {2}{0}" -f $bt, (Join-Path $Ctx.Session.Dir 'backup'), $Ctx.Session.Id)
    & $w ''
    & $w '## Summary'
    & $w ''
    & $w "| FIXED | PARTIALLY FIXED | UNRESOLVED | Health penalty before -> after |"
    & $w "|---|---|---|---|"
    & $w "| $($count['FIXED']) | $($count['PARTIALLY FIXED']) | $($count['UNRESOLVED']) | $PenaltyBefore -> $PenaltyAfter |"
    & $w ''
    & $w '_Health penalty: CRITICAL = 1000, HIGH = 100, MEDIUM = 10, LOW = 1 per open issue. Lower is better._'
    & $w ''
    & $w '## Issues'
    & $w ''
    & $w '| Status | Priority | Issue | Action | Note |'
    & $w '|---|---|---|---|---|'
    foreach ($i in $items) {
        $note = ($i.FinalNote -replace '\|', '/' -replace "`r?`n", ' ')
        & $w "| **$($i.FinalStatus)** | $($i.Priority) | $($i.Title -replace '\|','/') | $($i.Action) | $note |"
    }
    & $w ''
    & $w '## Details'
    foreach ($i in $items) {
        & $w ''
        & $w "### [$($i.FinalStatus)] $($i.Title)"
        & $w ''
        & $w "- Priority: $($i.Priority) - category: $($i.Category) - target: $($i.Target)"
        & $w "- Root cause: $($i.RootCause)"
        if ($i.Repair) { & $w "- Repair: $($i.Repair)" }
        if ($i.Improvement) { & $w "- Expected improvement: $($i.Improvement)" }
        if ($i.Repair) { & $w "- Risks: $($i.Risks)" }
        if ($i.ManualSteps) { & $w "- Manual steps: $($i.ManualSteps)" }
        if ($i.ActionNote) { & $w "- Log: $($i.ActionNote)" }
    }
    & $w ''
    & $w '## Measurements: baseline vs final'
    & $w ''
    & $w '| Recording | Peak dBFS | True peak dBTP | Noise floor dBFS | Active level dBFS | Loudness LUFS | Clipped | Dropouts |'
    & $w '|---|---|---|---|---|---|---|---|'
    foreach ($pair in @(@('Baseline', $Baseline), @('Final', $Final))) {
        if (-not $pair[1]) { continue }
        foreach ($m in $pair[1].Inputs) { & $w (Format-StatsRow -Label "$($pair[0]) - $($m.Name) (quiet room)" -Stats $m.Stats -Ffmpeg $m.Ffmpeg) }
        if ($pair[1].Speech) { & $w (Format-StatsRow -Label "$($pair[0]) - voice test" -Stats $pair[1].Speech.Stats -Ffmpeg $pair[1].Speech.Ffmpeg) }
    }
    & $w ''
    & $w '_Loudness of a short mono voice sample; streaming platforms normalise programmes to about -14 LUFS and recommend true peaks at or below -1 dBTP._'
    & $w ''
    & $w '### Output devices'
    & $w ''
    foreach ($pair in @(@('Baseline', $Baseline), @('Final', $Final))) {
        if (-not $pair[1]) { continue }
        foreach ($o in $pair[1].Outputs) { & $w "- $($pair[0]) - $($o.Name): $($o.Error)$(if ($null -ne $o.Heard) { " - heard: $($o.Heard)" })" }
    }
    & $w ''
    & $w '## Change journal'
    & $w ''
    if (@($Ctx.Journal).Count -eq 0) { & $w 'No changes were made.' }
    foreach ($j in $Ctx.Journal) { & $w "- $($j.Time) - $($j.Title)$(if ($j.Reverted) { ' - **reverted**' })" }

    $md = Join-Path $Ctx.Session.Dir 'repair-report.md'
    Write-Utf8NoBom -Path $md -Text $sb.ToString()
    $json = Join-Path $Ctx.Session.Dir 'repair-report.json'
    $export = $items | Select-Object Id, Priority, Category, Title, Target, RootCause, Repair, Improvement, Risks, Permission, ManualSteps, Action, ActionNote, FinalStatus, FinalNote
    Write-Utf8NoBom -Path $json -Text (ConvertTo-Json -Depth 8 -InputObject ([pscustomobject]@{
                Session = $Ctx.Session.Id; Mode = $Ctx.ModeName; PenaltyBefore = $PenaltyBefore; PenaltyAfter = $PenaltyAfter
                Counts = $count; Issues = @($export); Baseline = $Baseline; Final = $Final; Journal = @($Ctx.Journal)
            }))
    [pscustomobject]@{ Markdown = $md; Json = $json; Counts = $count }
}
