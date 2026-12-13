# Commands the graphical interface runs on the engine. These execute in the
# background runspace of AudioRepairGui.ps1 and report through $Ctx.Sync, which
# the HTTP thread reads for /api/progress.

function Get-HealthScore {
    # 100 = nothing wrong. Each open problem costs points by priority.
    param([object[]]$Issues)
    $score = 100
    foreach ($i in $Issues) { $score -= switch ($i.Priority) { 'CRITICAL' { 30 } 'HIGH' { 12 } 'MEDIUM' { 4 } default { 1 } } }
    [math]::Max(0, $score)
}

function ConvertTo-GuiIssue {
    param($Issue)
    $p = if ($Issue.Permission) { $script:PermissionCatalog[$Issue.Permission] } else { $null }
    [pscustomobject]@{
        Id = $Issue.Id; Priority = $Issue.Priority; Category = $Issue.Category; Title = $Issue.Title; Target = $Issue.Target
        RootCause = $Issue.RootCause; Repair = $Issue.Repair; Improvement = $Issue.Improvement; Risks = $Issue.Risks
        Permission = $Issue.Permission; PermissionTitle = $(if ($p) { $p.Title } else { '' }); NeedsAdmin = [bool]($p -and $p.Admin)
        HasFix = [bool]$Issue.Fix; AutoSafe = [bool]$Issue.AutoSafe; ManualSteps = $Issue.ManualSteps; VerifyBy = $Issue.VerifyBy
        Action = $Issue.Action; ActionNote = $Issue.ActionNote; FinalStatus = $Issue.FinalStatus; FinalNote = $Issue.FinalNote
    }
}

function Set-GuiPhase { param($Ctx, [string]$Phase) $Ctx.Sync.Phase = $Phase }

function Invoke-GuiStart {
    # Scan + baseline. Auto continues straight into repair; Manual stops for review; Scan stops.
    param($Ctx)
    Write-Log "Audio Repair session $($Ctx.Session.Id), mode $($Ctx.ModeName), administrator: $($Ctx.IsAdmin)" 'STEP'
    Set-GuiPhase $Ctx 'scanning'
    $Ctx.Ffmpeg = Get-FfmpegPath
    [void](Invoke-StaticScan -Ctx $Ctx)
    Set-GuiPhase $Ctx 'measuring'
    $Ctx.Baseline = Invoke-Measurements -Ctx $Ctx -When 'baseline'
    Set-GuiPhase $Ctx 'analyzing'
    $current = @(Invoke-Scan -Ctx $Ctx)
    $Ctx.Current = $current
    $Ctx.PenaltyBefore = Get-HealthPenalty $current
    $Ctx.ScoreBefore = Get-HealthScore $current
    $Ctx.Tracker = [ordered]@{}
    foreach ($i in $current) { $Ctx.Tracker[$i.Id] = $i }
    $Ctx.Sync.Issues = @($current | ForEach-Object { ConvertTo-GuiIssue $_ })
    $Ctx.Sync.ScoreBefore = $Ctx.ScoreBefore
    $Ctx.Sync.Baseline = $Ctx.Baseline
    Write-Log ("Found {0} issue(s)" -f $current.Count) 'STEP'

    switch ($Ctx.ModeName) {
        'Auto' { Invoke-GuiRepair -Ctx $Ctx }
        'Manual' { Set-GuiPhase $Ctx 'review' }
        default {
            foreach ($i in $current) { $i.Action = 'ScanOnly' }
            $Ctx.Sync.Result = [pscustomobject]@{
                ScanOnly = $true; SessionId = $Ctx.Session.Id; ScoreBefore = $Ctx.ScoreBefore; ScoreAfter = $Ctx.ScoreBefore
                Items = @($current | ForEach-Object { ConvertTo-GuiIssue $_ }); Baseline = $Ctx.Baseline; Final = $null; Journal = @()
                Report = $null; BackupDir = $null
            }
            Set-GuiPhase $Ctx 'done'
        }
    }
}

function Invoke-GuiRepair {
    # Repairs (Auto, or Manual with your approvals), final verification and report.
    param($Ctx, [string[]]$Approve = @())
    if ($Ctx.ModeName -eq 'Manual') {
        $Ctx.GuiApprovals = @{}; foreach ($id in $Approve) { $Ctx.GuiApprovals[$id] = $true }
        $Ctx.GuiReviewed = @{}; foreach ($i in $Ctx.Current) { $Ctx.GuiReviewed[$i.Id] = $true }
    }
    Set-GuiPhase $Ctx 'repairing'
    $current = @(Invoke-RepairPass -Ctx $Ctx -Current $Ctx.Current -Tracker $Ctx.Tracker)
    Set-GuiPhase $Ctx 'verifying'
    $final = Invoke-Measurements -Ctx $Ctx -When 'final'
    $finalIssues = @(Invoke-Scan -Ctx $Ctx)
    $penaltyAfter = Get-HealthPenalty $finalIssues
    Resolve-FinalStatus -Tracker $Ctx.Tracker -FinalIssues $finalIssues
    $report = New-RepairReport -Ctx $Ctx -Tracker $Ctx.Tracker -Baseline $Ctx.Baseline -Final $final -PenaltyBefore $Ctx.PenaltyBefore -PenaltyAfter $penaltyAfter
    $items = @($Ctx.Tracker.Values | Sort-Object @{ Expression = { $script:PriorityOrder[$_.Priority] } }, Id | ForEach-Object { ConvertTo-GuiIssue $_ })
    $Ctx.Sync.Result = [pscustomobject]@{
        ScanOnly = $false; SessionId = $Ctx.Session.Id; Counts = $report.Counts
        ScoreBefore = $Ctx.ScoreBefore; ScoreAfter = (Get-HealthScore $finalIssues)
        PenaltyBefore = $Ctx.PenaltyBefore; PenaltyAfter = $penaltyAfter
        Items = $items; Baseline = $Ctx.Baseline; Final = $final
        Journal = @($Ctx.Journal | ForEach-Object { [pscustomobject]@{ IssueId = $_.IssueId; Title = $_.Title; Time = $_.Time; Reverted = $_.Reverted } })
        Report = $report.Markdown; BackupDir = (Join-Path $Ctx.Session.Dir 'backup')
    }
    Write-Log ("Done: FIXED {0}, PARTIALLY FIXED {1}, UNRESOLVED {2}" -f $report.Counts['FIXED'], $report.Counts['PARTIALLY FIXED'], $report.Counts['UNRESOLVED']) 'OK'
    Set-GuiPhase $Ctx 'done'
}

function Get-GuiSessions {
    param([string]$DataRoot)
    $dir = Join-Path $DataRoot 'sessions'
    if (-not (Test-Path -LiteralPath $dir)) { return @() }
    @(Get-ChildItem -LiteralPath $dir -Directory | Sort-Object Name -Descending | Select-Object -First 30 | ForEach-Object {
            $j = Join-Path $_.FullName 'journal.json'
            $entries = if (Test-Path -LiteralPath $j) { @(Get-Content -LiteralPath $j -Raw -Encoding UTF8 | ConvertFrom-Json) } else { @() }
            if ($entries.Count -eq 0 -and -not (Test-Path (Join-Path $_.FullName 'repair-report.md'))) { return }
            [pscustomobject]@{
                Id = $_.Name; Changes = @($entries | ForEach-Object { [pscustomobject]@{ IssueId = $_.IssueId; Title = $_.Title; Time = $_.Time; Reverted = [bool]$_.Reverted } })
                HasReport = (Test-Path (Join-Path $_.FullName 'repair-report.md')); Dir = $_.FullName
            }
        })
}
