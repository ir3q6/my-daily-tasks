<#
.SYNOPSIS
    Automatic audio diagnostics, repair and verification for Windows and OBS Studio.

.DESCRIPTION
    Workflow: request permissions -> scan everything -> diagnose -> back up ->
    repair (critical first) -> re-test after every repair (auto-revert on
    regression) -> final verification -> report with FIXED / PARTIALLY FIXED /
    UNRESOLVED for every problem.

    Modes
      Auto     Mode A. Repairs everything that is safe to repair automatically.
      Manual   Mode B. Shows each problem (cause, repair, improvement, risks,
               priority) and waits for your approve/reject.
      Scan     Diagnose and measure only; changes nothing.
      Rollback Undo every change of a session (newest session by default).

.EXAMPLE
    .\AudioRepair.ps1                     # menu
    .\AudioRepair.ps1 -Mode Auto
    .\AudioRepair.ps1 -Mode Manual
    .\AudioRepair.ps1 -Mode Auto -DryRun  # show what would be repaired
    .\AudioRepair.ps1 -Mode Rollback      # undo the last session
#>
[CmdletBinding()]
param(
    [ValidateSet('Auto', 'Manual', 'Scan', 'Rollback', '')]
    [string]$Mode = '',
    [string]$Session = '',            # Rollback: session id (folder name); default = newest
    [string]$OnlyIssue = '',          # Rollback: revert a single issue id
    [switch]$ApproveAll,              # pre-approve every permission request (you still get the UAC prompt)
    [switch]$DryRun,                  # diagnose and plan, change nothing
    [switch]$NoVoiceTest,             # skip the "speak for 6 seconds" tests
    [switch]$SkipTones,               # do not play test tones
    [switch]$ConfirmPlayback,         # ask whether you heard the tone
    [switch]$SkipObs,
    [switch]$NoRestorePoint,
    [switch]$NonInteractive,
    [switch]$ResetPermissions,
    [int]$PermissionDays = 30,        # how long an approval stays valid
    [string]$DataRoot = '',
    [switch]$Elevated                 # set internally after the UAC relaunch
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # no progress bars over the technician's output
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $here 'lib\Common.ps1')

if (-not (Test-IsWindowsHost)) {
    Write-Host 'This tool repairs Windows audio and must run on Windows (Windows PowerShell 5.1 or PowerShell 7).' -ForegroundColor Red
    exit 2
}

foreach ($f in 'Native', 'Windows', 'Obs', 'Measure', 'Report', 'Engine') { . (Join-Path $here "lib\$f.ps1") }

if (-not $DataRoot) { $DataRoot = Join-Path $env:LOCALAPPDATA 'AudioRepair' }
New-Item -ItemType Directory -Path $DataRoot -Force | Out-Null

if (-not $Mode) {
    if ($NonInteractive) { $Mode = 'Scan' }
    else {
        Write-Section 'AUDIO REPAIR - choose a mode'
        Write-Host '  A  Full automatic diagnostics & repair (Mode A)'
        Write-Host '  B  Manual diagnostics & controlled repair (Mode B)'
        Write-Host '  S  Scan and measure only (no changes)'
        Write-Host '  R  Roll back a previous session'
        $script:Ctx = [pscustomobject]@{ Interactive = $true; Quiet = $false; LogFile = $null }
        $Mode = switch (Read-Choice -Prompt '  Mode' -Choices @('A', 'B', 'S', 'R') -Default 'S') { 'A' { 'Auto' } 'B' { 'Manual' } 'S' { 'Scan' } 'R' { 'Rollback' } }
    }
}

if ($Mode -eq 'Rollback') {
    $sessions = Join-Path $DataRoot 'sessions'
    $dir = if ($Session) { Join-Path $sessions $Session } else { Get-ChildItem -LiteralPath $sessions -Directory -ErrorAction SilentlyContinue | Where-Object { Test-Path (Join-Path $_.FullName 'journal.json') } | Sort-Object Name -Descending | Select-Object -First 1 -ExpandProperty FullName }
    if (-not $dir -or -not (Test-Path -LiteralPath $dir)) { Write-Host 'No session with recorded changes was found.' -ForegroundColor Yellow; exit 1 }
    Write-Host "Rolling back $dir" -ForegroundColor Cyan
    foreach ($line in Invoke-Rollback -SessionDir $dir -Only $OnlyIssue) { Write-Host "  $line" }
    Write-Host 'Done. Full snapshots (registry exports, OBS folders) remain in the backup folder of that session.' -ForegroundColor Green
    exit 0
}

$sessionObj = New-Session -Root $DataRoot -Mode $Mode
$relaunch = @('-Mode', $Mode)
foreach ($k in 'ApproveAll', 'DryRun', 'NoVoiceTest', 'SkipTones', 'ConfirmPlayback', 'SkipObs', 'NoRestorePoint') { if ((Get-Variable $k -ValueOnly).IsPresent) { $relaunch += "-$k" } }
if ($PSBoundParameters.ContainsKey('PermissionDays')) { $relaunch += @('-PermissionDays', $PermissionDays) }
if ($PSBoundParameters.ContainsKey('DataRoot')) { $relaunch += @('-DataRoot', "`"$DataRoot`"") }

$script:Ctx = [pscustomobject]@{
    ModeName = $Mode; Session = $sessionObj; LogFile = (Join-Path $sessionObj.Dir 'session.log')
    Interactive = -not $NonInteractive; Quiet = $false; ApproveAll = [bool]$ApproveAll; DryRun = [bool]$DryRun
    NoVoiceTest = [bool]$NoVoiceTest; SkipTones = [bool]$SkipTones; ConfirmPlayback = [bool]$ConfirmPlayback
    SkipObs = [bool]$SkipObs; NoRestorePoint = [bool]$NoRestorePoint; Elevated = [bool]$Elevated
    IsAdmin = (Test-IsAdmin); PermissionFile = (Join-Path $DataRoot 'permissions.json'); PermissionDays = $PermissionDays; Grants = @{}
    ScriptPath = $MyInvocation.MyCommand.Path; RelaunchArgs = $relaunch
    Journal = @(); BackedUp = $false; Endpoints = @(); DefaultRender = $null; DefaultCapture = $null
    Obs = $null; ObsRunning = $false; Ffmpeg = $null; Inputs = @(); Outputs = @(); Speech = $null
    NoisyMic = $false; DropoutsSeen = $false; LastScanIds = @()
}
if ($ResetPermissions -and (Test-Path -LiteralPath $Ctx.PermissionFile)) { Remove-Item -LiteralPath $Ctx.PermissionFile -Force }
$Ctx.Grants = Get-PermissionStore -Ctx $Ctx

Write-Log "Audio Repair session $($sessionObj.Id), mode $Mode, administrator: $($Ctx.IsAdmin)" 'STEP'
try {
    $result = Invoke-AudioTechnician -Ctx $Ctx
    if ($result -and $Ctx.Interactive) {
        if ((Read-Choice -Prompt '  Open the report now?' -Choices @('Y', 'N') -Default 'Y') -eq 'Y') { Start-Process notepad.exe $result.Markdown }
    }
} catch {
    Write-Log "Stopped by an unexpected error: $($_.Exception.Message)" 'ERROR'
    Write-Log $_.ScriptStackTrace 'ERROR'
    if (@($Ctx.Journal).Count -gt 0) {
        Write-Log "Changes made so far are journaled. Undo with: .\AudioRepair.ps1 -Mode Rollback -Session $($sessionObj.Id)" 'WARN'
    }
    exit 1
}
