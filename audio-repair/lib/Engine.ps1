# The technician: scan -> backup -> repair by priority -> verify each repair ->
# revert regressions -> final verification -> report.

function Invoke-StaticScan {
    # Every check that does not need a recording.
    param($Ctx)
    $issues = @()
    $Ctx.Endpoints = @(Get-AudioEndpoints)
    $issues += Get-ServiceIssues
    $issues += Get-DeviceIssues
    $issues += Get-EndpointIssues -Ctx $Ctx
    $issues += Get-PrivacyIssues
    $issues += Get-DuckingIssues
    if (-not $Ctx.SkipObs) { $issues += Get-ObsIssues -Ctx $Ctx }
    $Ctx.LastScanIds = @($issues | ForEach-Object { $_.Id })
    $issues
}

function Invoke-Scan {
    # Static checks + issues derived from the latest measurements.
    param($Ctx)
    $static = @(Invoke-StaticScan -Ctx $Ctx)
    $meas = @(Get-MeasurementIssues -Ctx $Ctx -Inputs $Ctx.Inputs -Speech $Ctx.Speech -Outputs $Ctx.Outputs)
    # OBS noise priority depends on the measured noise floor, so run OBS again if it changed.
    if ($Ctx.NoisyMic -and -not $Ctx.SkipObs) {
        $static = @($static | Where-Object { $_.Category -notlike 'OBS*' }) + @(Get-ObsIssues -Ctx $Ctx)
    }
    $extra = @(Get-UsbSuspendIssue -Ctx $Ctx)
    Sort-Issues ($static + $meas + $extra)
}

function Invoke-Measurements {
    param($Ctx, [string]$When, [switch]$Full)
    Write-Log "Measuring inputs and outputs ($When)..." 'STEP'
    $Ctx.Inputs = @(Invoke-InputSurvey -Ctx $Ctx -Seconds 3)
    $Ctx.Outputs = @(Invoke-OutputSurvey -Ctx $Ctx)
    $Ctx.Speech = Invoke-SpeechTest -Ctx $Ctx -When $When
    Get-MeasurementSummary -Inputs $Ctx.Inputs -Speech $Ctx.Speech -Outputs $Ctx.Outputs
}

function Measure-DefaultQuick {
    param($Ctx)
    if (-not (Test-Permission $Ctx 'MicrophoneCapture')) { return $null }
    $m = Measure-Input -Ctx $Ctx -Device -1 -Name 'Default input' -Seconds 2 -Tag 'check'
    # Keep the survey current so measurement issues reflect the repair.
    if ($Ctx.Inputs -and @($Ctx.Inputs).Count -gt 0) { $m.Tag = 'ambient'; $Ctx.Inputs[0] = $m }
    $m
}

function Invoke-Backup {
    param($Ctx)
    if ($Ctx.BackedUp) { return }
    Write-Log 'Backing up the current audio configuration...' 'STEP'
    $b = Join-Path $Ctx.Session.Dir 'backup'
    $keys = @{
        'hkcu-multimedia-audio.reg' = 'HKCU\Software\Microsoft\Multimedia\Audio'
        'hkcu-mic-privacy.reg' = 'HKCU\Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone'
        'hklm-mic-privacy.reg' = 'HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone'
        'hklm-mmdevices.reg' = 'HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio'
    }
    foreach ($k in $keys.Keys) { & reg.exe export $keys[$k] (Join-Path $b $k) /y 2>&1 | Out-Null }
    Get-Service AudioEndpointBuilder, Audiosrv -ErrorAction SilentlyContinue | Select-Object Name, Status, StartType |
        ConvertTo-Json | Set-Content -LiteralPath (Join-Path $b 'services.json') -Encoding UTF8
    $Ctx.Endpoints | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $b 'endpoints.json') -Encoding UTF8
    $vols = foreach ($e in @($Ctx.Endpoints | Where-Object { $_.State -eq 1 })) { try { [AudioRepair.CoreAudio]::Get($e.Id) } catch { } }
    $vols | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $b 'endpoint-volumes.json') -Encoding UTF8
    Get-CimInstance Win32_PnPSignedDriver -ErrorAction SilentlyContinue | Where-Object { $_.DeviceClass -in 'MEDIA', 'AUDIOENDPOINT', 'AUDIOPROCESSINGOBJECT' } |
        Select-Object DeviceName, DeviceID, DriverVersion, DriverDate, DriverProviderName, InfName |
        ConvertTo-Json | Set-Content -LiteralPath (Join-Path $b 'drivers.json') -Encoding UTF8
    if ($Ctx.Obs) {
        foreach ($sub in 'basic\profiles', 'basic\scenes') {
            $src = Join-Path $Ctx.Obs.Root $sub
            if (Test-Path -LiteralPath $src) { Copy-Item -LiteralPath $src -Destination (Join-Path $b ("obs-" + ($sub -replace '\\', '-'))) -Recurse -Force }
        }
    }
    if (-not $Ctx.NoRestorePoint -and (Test-Permission $Ctx 'CreateRestorePoint')) {
        try {
            if (Get-Command Checkpoint-Computer -ErrorAction SilentlyContinue) {
                Checkpoint-Computer -Description "Audio Repair $($Ctx.Session.Id)" -RestorePointType MODIFY_SETTINGS -ErrorAction Stop
            } else {
                & powershell.exe -NoProfile -Command "Checkpoint-Computer -Description 'Audio Repair $($Ctx.Session.Id)' -RestorePointType MODIFY_SETTINGS" | Out-Null
            }
            Write-Log 'System Restore point requested.' 'OK'
        } catch { Write-Log "Restore point not created (System Protection may be off): $($_.Exception.Message)" 'WARN' }
    }
    $Ctx.BackedUp = $true
    Write-Log "Backup saved to $b" 'OK'
}

function Show-IssueCard {
    param($Issue, [int]$Index, [int]$Total)
    Write-Host ''
    Write-Host ("  [{0}/{1}] {2}" -f $Index, $Total, $Issue.Title) -ForegroundColor White
    Write-Host ("      Priority:      {0}" -f $Issue.Priority) -ForegroundColor $script:PriorityColor[$Issue.Priority]
    $where = if ($Issue.Target) { "$($Issue.Category) - $($Issue.Target)" } else { $Issue.Category }
    Write-Host "      Detected:      $where"
    Write-Host "      Root cause:    $($Issue.RootCause)"
    if ($Issue.Fix) {
        Write-Host "      Repair:        $($Issue.Repair)"
        if ($Issue.Improvement) { Write-Host "      Improvement:   $($Issue.Improvement)" }
        Write-Host "      Risks:         $($Issue.Risks)"
        $p = $script:PermissionCatalog[$Issue.Permission]
        if ($p) { Write-Host "      Needs:         $($p.Title)$(if ($p.Admin) { ' (administrator)' })" }
    } else {
        Write-Host "      Repair:        Cannot be done automatically." -ForegroundColor Yellow
        if ($Issue.ManualSteps) { Write-Host "      What to do:    $($Issue.ManualSteps)" }
    }
}

function Test-Regression {
    # Returns a reason string if the system got worse after a repair, else $null.
    param($Issue, [object[]]$Before, [object[]]$After, $CapBefore, $CapAfter)
    $ignore = { param($list) @($list | Where-Object { $_.VerifyBy -ne 'speech' -and $_.Id -ne $Issue.Id }) }
    $pb = Get-HealthPenalty (& $ignore $Before)
    $pa = Get-HealthPenalty (& $ignore $After)
    if ($pa -gt $pb) {
        $new = @($After | Where-Object { $_.Id -notin @($Before | ForEach-Object { $_.Id }) } | ForEach-Object { "$($_.Priority): $($_.Title)" })
        return "new problems appeared ($($new -join '; '))"
    }
    if ($CapBefore -and $CapAfter -and $CapBefore.Stats -and $CapAfter.Stats) {
        $b = $CapBefore.Stats; $a = $CapAfter.Stats
        if (-not $b.DigitalSilence -and $a.DigitalSilence) { return 'the microphone went silent' }
        if ($CapBefore.Error -eq 0 -and $CapAfter.Error -ne 0) { return "the microphone stopped opening ($($CapAfter.ErrorText))" }
        if ($a.Dropouts -gt $b.Dropouts) { return "dropouts increased ($($b.Dropouts) -> $($a.Dropouts))" }
        if ($Issue.Id -ne 'meas:quiet' -and $a.NoiseFloorDbfs -gt $b.NoiseFloorDbfs + 6) { return ('noise floor rose by {0:N1} dB' -f ($a.NoiseFloorDbfs - $b.NoiseFloorDbfs)) }
    }
    $null
}

function Invoke-OneRepair {
    # Applies one repair, verifies it, and reverts it if it made things worse.
    # Returns the fresh issue list.
    param($Ctx, $Issue, $Tracked, [object[]]$Current)
    Invoke-Backup -Ctx $Ctx
    $capBefore = if ($Issue.AffectsCapture) { Measure-DefaultQuick -Ctx $Ctx } else { $null }
    Write-Log "Repairing: $($Issue.Title)" 'STEP'
    Add-GuiEvent $Ctx $Issue.Id $Issue.Title 'repairing' ''
    try {
        $undo = & $Issue.Fix $Issue $Ctx
    } catch {
        $Tracked.Action = 'Failed'; $Tracked.ActionNote = $_.Exception.Message
        Write-Log "Repair failed: $($_.Exception.Message)" 'ERROR'
        Add-GuiEvent $Ctx $Issue.Id $Issue.Title 'failed' $_.Exception.Message
        return @(Invoke-Scan -Ctx $Ctx)
    }
    if (-not $undo) { $undo = @{ Kind = 'none' } }
    $entry = [pscustomobject]@{ IssueId = $Issue.Id; Title = $Issue.Title; Time = (Get-Date).ToString('s'); Undo = $undo; Reverted = $false }
    $Ctx.Journal += $entry
    Save-Journal -Ctx $Ctx
    if ($Issue.Category -like 'Windows services' -or $Issue.Category -like 'Devices*') { Start-Sleep -Seconds 2 }

    $capAfter = if ($Issue.AffectsCapture) { Measure-DefaultQuick -Ctx $Ctx } else { $null }
    $after = @(Invoke-Scan -Ctx $Ctx)
    $why = Test-Regression -Issue $Issue -Before $Current -After $after -CapBefore $capBefore -CapAfter $capAfter
    if ($why) {
        Write-Log "Regression detected: $why. Reverting this repair." 'WARN'
        try {
            Invoke-Undo -Record $undo
            $entry.Reverted = $true; Save-Journal -Ctx $Ctx
            $Tracked.Action = 'Reverted'; $Tracked.ActionNote = $why
            if ($Issue.AffectsCapture) { [void](Measure-DefaultQuick -Ctx $Ctx) }
        } catch {
            $Tracked.Action = 'Failed'; $Tracked.ActionNote = "$why; automatic revert failed: $($_.Exception.Message). Use -Mode Rollback."
            Write-Log $Tracked.ActionNote 'ERROR'
        }
        Add-GuiEvent $Ctx $Issue.Id $Issue.Title $(if ($Tracked.Action -eq 'Reverted') { 'reverted' } else { 'failed' }) $Tracked.ActionNote
        return @(Invoke-Scan -Ctx $Ctx)
    }
    if ($Issue.VerifyBy -eq 'speech') {
        Add-GuiEvent $Ctx $Issue.Id $Issue.Title 'applied' 'Verified in the final voice test.'
        $Tracked.Action = 'Applied'; $Tracked.ActionNote = 'Verified in the final voice test.'
        Write-Log 'Applied; will be verified by the final voice test.' 'OK'
        return $after
    }
    $still = $after | Where-Object { $_.Id -eq $Issue.Id } | Select-Object -First 1
    if (-not $still) { $Tracked.Action = 'Fixed'; Write-Log 'Verified: problem no longer detected.' 'OK' }
    elseif ($script:PriorityOrder[$still.Priority] -gt $script:PriorityOrder[$Issue.Priority]) { $Tracked.Action = 'Improved'; Write-Log "Improved: now $($still.Priority)." 'OK' }
    else { $Tracked.Action = 'NotVerified'; $Tracked.ActionNote = 'Change applied but the problem is still detected.'; Write-Log 'Change applied, but the problem is still detected.' 'WARN' }
    Add-GuiEvent $Ctx $Issue.Id $Issue.Title $Tracked.Action.ToLowerInvariant() $Tracked.ActionNote
    $after
}

function Invoke-RepairPass {
    param($Ctx, [object[]]$Current, [System.Collections.IDictionary]$Tracker)
    $attempted = @{}
    $stopAll = $false
    $obsPrompted = $false
    # Always work on the most severe open problem. A repair can uncover new problems
    # (re-scan after every repair), and those are picked up in priority order too.
    while (-not $stopAll) {
            foreach ($i in $Current) { if (-not $Tracker.Contains($i.Id)) { $Tracker[$i.Id] = $i } }
            $issue = Sort-Issues $Current | Where-Object { -not $attempted.ContainsKey($_.Id) } | Select-Object -First 1
            if (-not $issue) { break }
            $attempted[$issue.Id] = $true
            $t = $Tracker[$issue.Id]

            if ($issue.Priority -eq 'LOW') {
                # No cosmetic polish while major technical problems remain.
                $major = @($Current | Where-Object { $_.Priority -in 'CRITICAL', 'HIGH' })
                if ($major.Count -gt 0) { $t.Action = 'Deferred'; continue }
            }
            $gui = Test-GuiContext $Ctx
            if ($Ctx.ModeName -eq 'Manual' -and -not $gui) {
                $pending = @($Current | Where-Object { -not $attempted.ContainsKey($_.Id) }).Count
                Show-IssueCard -Issue $issue -Index ($attempted.Count) -Total ($attempted.Count + $pending)
            }
            if (-not $issue.Fix) {
                $t.Action = 'NoAutoFix'
                if ($Ctx.ModeName -eq 'Manual' -and $Ctx.Interactive) { [void](Read-Host '      Nothing to approve here. Press Enter to continue') }
                continue
            }
            if ($Ctx.ModeName -eq 'Auto' -and -not $issue.AutoSafe) { $t.Action = 'NeedsReview'; continue }
            if ($Ctx.ModeName -eq 'Manual' -and $gui) {
                # Decisions come from the GUI review screen. Problems that only appeared during
                # repairs were never shown to you, so they are not applied.
                if (-not $Ctx.GuiApprovals.ContainsKey($issue.Id)) {
                    $t.Action = 'Rejected'
                    if (-not $Ctx.GuiReviewed.ContainsKey($issue.Id)) { $t.ActionNote = 'Appeared during repairs; not reviewed yet. Run again to review it.' }
                    continue
                }
            } elseif ($Ctx.ModeName -eq 'Manual') {
                $c = Read-Choice -Prompt '      (A)pprove, (R)eject, (S)kip remaining, (Q)uit repairs' -Choices @('A', 'R', 'S', 'Q') -Default 'R'
                if ($c -eq 'R') { $t.Action = 'Rejected'; continue }
                if ($c -eq 'S' -or $c -eq 'Q') {
                    $t.Action = 'Skipped'
                    foreach ($x in $Current) { if (-not $attempted.ContainsKey($x.Id)) { $Tracker[$x.Id].Action = 'Skipped' } }
                    $stopAll = $true; break
                }
            }
            if ($issue.Permission -and -not (Test-Permission $Ctx $issue.Permission)) {
                if ($Ctx.ModeName -eq 'Manual' -and -not $gui -and -not $Ctx.Grants.ContainsKey($issue.Permission)) { [void](Request-Permissions -Ctx $Ctx -Keys @($issue.Permission)) }
                if (-not (Test-Permission $Ctx $issue.Permission)) { $t.Action = 'NeedsPermission'; continue }
            }
            if ($issue.Category -like 'OBS*' -and (Test-ObsRunning)) {
                if ($Ctx.Interactive -and -not $obsPrompted) {
                    $obsPrompted = $true
                    Write-Host '  OBS is running. Close OBS now (it overwrites its settings on exit), then press Enter.' -ForegroundColor Yellow
                    [void](Read-Host '  ')
                }
                if (Test-ObsRunning) { $t.Action = 'Blocked'; $t.ActionNote = 'OBS was running; close OBS and run again.'; continue }
            }
            if ($Ctx.DryRun) { $t.Action = 'WouldApply'; Write-Log "Dry run - would repair: $($issue.Title)"; continue }
            $Current = @(Invoke-OneRepair -Ctx $Ctx -Issue $issue -Tracked $t -Current $Current)
    }
    $Current
}

function Invoke-AudioTechnician {
    param($Ctx)
    $isAuto = $Ctx.ModeName -eq 'Auto'
    $keys = @('ReadAudioConfig', 'MicrophoneCapture', 'PlaybackTest')
    # Both repair modes ask up front, so the UAC prompt (if any) comes once at the start.
    # In Manual mode every individual repair still waits for your approval.
    if ($Ctx.ModeName -ne 'Scan') { $keys += 'ModifyUserAudioSettings', 'ModifyObsConfig', 'ModifySystemAudioSettings', 'RestartAudioServices', 'ResetAudioDevices', 'CreateRestorePoint' }
    $wantsElevation = Request-Permissions -Ctx $Ctx -Keys $keys
    if ($wantsElevation -and -not $Ctx.Elevated) {
        if (Invoke-Elevation -Ctx $Ctx -ScriptPath $Ctx.ScriptPath -Arguments $Ctx.RelaunchArgs) { return $null }
    }
    if (-not (Test-Permission $Ctx 'ReadAudioConfig')) { Write-Log 'Reading the audio configuration was not permitted; nothing to do.' 'WARN'; return $null }

    Write-Section 'SCAN & BASELINE'
    $Ctx.Ffmpeg = Get-FfmpegPath
    [void](Invoke-StaticScan -Ctx $Ctx)  # endpoints + defaults first, measurements reference them
    $baseline = Invoke-Measurements -Ctx $Ctx -When 'baseline'
    $current = @(Invoke-Scan -Ctx $Ctx)
    $penaltyBefore = Get-HealthPenalty $current
    $tracker = [ordered]@{}
    foreach ($i in $current) { $tracker[$i.Id] = $i }
    Write-Log ("Found {0} issue(s): {1}" -f $current.Count, (($current | Group-Object Priority | ForEach-Object { "$($_.Count) $($_.Name)" }) -join ', ')) 'STEP'

    if ($Ctx.ModeName -ne 'Scan') {
        Write-Section $(if ($isAuto) { 'AUTOMATIC REPAIR (critical -> high -> medium -> low)' } else { 'MANUAL REVIEW: approve or reject each repair' })
        $current = @(Invoke-RepairPass -Ctx $Ctx -Current $current -Tracker $tracker)
    } else {
        $n = 0
        foreach ($i in $current) { $n++; Show-IssueCard -Issue $i -Index $n -Total $current.Count; $i.Action = 'ScanOnly' }
    }

    Write-Section 'FINAL VERIFICATION'
    $final = Invoke-Measurements -Ctx $Ctx -When 'final'
    $finalIssues = @(Invoke-Scan -Ctx $Ctx)
    $penaltyAfter = Get-HealthPenalty $finalIssues
    Resolve-FinalStatus -Tracker $tracker -FinalIssues $finalIssues
    $report = New-RepairReport -Ctx $Ctx -Tracker $tracker -Baseline $baseline -Final $final -PenaltyBefore $penaltyBefore -PenaltyAfter $penaltyAfter

    Write-Section 'RESULT'
    foreach ($t in @($tracker.Values | Sort-Object @{ Expression = { $script:PriorityOrder[$_.Priority] } })) {
        $color = switch ($t.FinalStatus) { 'FIXED' { 'Green' } 'PARTIALLY FIXED' { 'Yellow' } default { 'Red' } }
        Write-Host ("  {0,-16} {1,-8} {2}" -f $t.FinalStatus, $t.Priority, $t.Title) -ForegroundColor $color
        if ($t.FinalStatus -ne 'FIXED') { Write-Host ("  {0,-16} {1,-8} -> {2}" -f '', '', $t.FinalNote) -ForegroundColor DarkGray }
    }
    Write-Host ''
    Write-Host ("  Health penalty: {0} -> {1}   FIXED {2} / PARTIALLY FIXED {3} / UNRESOLVED {4}" -f $penaltyBefore, $penaltyAfter, $report.Counts['FIXED'], $report.Counts['PARTIALLY FIXED'], $report.Counts['UNRESOLVED']) -ForegroundColor Cyan
    Write-Host "  Report: $($report.Markdown)" -ForegroundColor Cyan
    Write-Host "  Undo everything: .\AudioRepair.ps1 -Mode Rollback -Session $($Ctx.Session.Id)" -ForegroundColor Cyan
    $report
}
