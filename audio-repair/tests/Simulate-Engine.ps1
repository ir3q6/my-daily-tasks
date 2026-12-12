# End-to-end run of the Auto engine against a simulated PC: Windows checks and
# recordings are replaced by fakes, OBS files are real (in a temp APPDATA).
# Checks priority order, deferral, permissions, verification, automatic
# revert of a harmful repair, final statuses and the report.
#   pwsh -NoProfile -File tests/Simulate-Engine.ps1

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
foreach ($f in 'Common', 'Native', 'Windows', 'Obs', 'Measure', 'Report', 'Engine') { . (Join-Path $root "lib/$f.ps1") }

$fail = 0
function Check { param([bool]$c, [string]$m) if ($c) { Write-Host "  ok   $m" -ForegroundColor Green } else { $script:fail++; Write-Host "  FAIL $m" -ForegroundColor Red } }

$tmp = Join-Path ([IO.Path]::GetTempPath()) ("audiorepair-sim-" + [guid]::NewGuid().ToString('N'))
$env:APPDATA = Join-Path $tmp 'appdata'
$obs = Join-Path $env:APPDATA 'obs-studio'
New-Item -ItemType Directory -Force -Path (Join-Path $obs 'basic/profiles/Main'), (Join-Path $obs 'basic/scenes') | Out-Null
[IO.File]::WriteAllText((Join-Path $obs 'user.ini'), "[Basic]`r`nProfileDir=Main`r`nSceneCollectionFile=Stream`r`n")
[IO.File]::WriteAllText((Join-Path $obs 'basic/profiles/Main/basic.ini'), "[Audio]`r`nSampleRate=48000`r`n")
$mic = '{0.0.1.00000000}.{aaaaaaaa-0000-0000-0000-000000000001}'
[IO.File]::WriteAllText((Join-Path $obs 'basic/scenes/Stream.json'), @"
{ "name": "Stream",
  "DesktopAudioDevice1": { "id": "wasapi_output_capture", "name": "Desktop Audio", "settings": { "device_id": "default" }, "mixers": 255, "monitoring_type": 2 },
  "AuxAudioDevice1": { "id": "wasapi_input_capture", "name": "Mic/Aux", "settings": { "device_id": "$mic" }, "mixers": 255, "muted": true },
  "sources": [] }
"@)

# ---- simulated machine state
$flag = Join-Path $tmp 'driver-state.txt'
[IO.File]::WriteAllText($flag, 'ok')
$script:SimMuted = $true
$script:SimAudiosrvStopped = $true

function Get-AudioEndpoints { @([pscustomobject]@{ Id = $mic; Flow = 'Capture'; State = 1; Name = 'Mic'; SampleRate = 48000 }) }
function Get-ServiceIssues {
    if (-not $script:SimAudiosrvStopped) { return @() }
    @(New-AudioIssue -Id 'svc:Audiosrv:stopped' -Priority CRITICAL -Category 'Windows services' -Title 'Audiosrv is Stopped' -Repair 'Start it' `
            -Permission 'RestartAudioServices' -Fix { param($i, $c) $script:SimAudiosrvStopped = $false; @{ Kind = 'none' } })
}
function Get-DeviceIssues {
    if ([IO.File]::ReadAllText($flag) -eq 'broken') { return @(New-AudioIssue -Id 'dev:error:sim' -Priority CRITICAL -Category 'Devices & drivers' -Title 'Simulated driver crash (code 43)') }
    @()
}
function Get-EndpointIssues {
    param($Ctx)
    $Ctx.DefaultCapture = $mic
    $out = @()
    if ($script:SimMuted) {
        $out += New-AudioIssue -Id 'ep:muted:Capture' -Priority HIGH -Category 'Levels' -Title 'Default microphone is muted' -Repair 'Unmute' `
            -Permission 'ModifyUserAudioSettings' -AffectsCapture $true -Fix { param($i, $c) $script:SimMuted = $false; @{ Kind = 'none' } }
    }
    $out += New-AudioIssue -Id 'ep:rate-mismatch' -Priority MEDIUM -Category 'Formats' -Title 'Rate mismatch' -ManualSteps 'Set both to 48000 Hz.'
    if ([IO.File]::ReadAllText($flag) -eq 'ok') {
        $out += New-AudioIssue -Id 'sim:harmful' -Priority MEDIUM -Category 'Devices & drivers' -Title 'Enhancement that crashes the driver' -Repair 'Toggle it' `
            -Permission 'ModifyUserAudioSettings' -Fix { param($i, $c) $u = Backup-FileForUndo -Ctx $c -Path $flag; [IO.File]::WriteAllText($flag, 'broken'); $u }
    }
    $out
}
function Get-PrivacyIssues { @() }
function Get-DuckingIssues { if ($script:Ducked) { return @() }; @(New-AudioIssue -Id 'win:ducking' -Priority MEDIUM -Category 'Levels' -Title 'Ducking on' -Permission 'ModifyUserAudioSettings' -Fix { param($i, $c) $script:Ducked = $true; @{ Kind = 'none' } }) }
function Invoke-Backup { param($Ctx) $Ctx.BackedUp = $true }
function Measure-Input {
    param($Ctx, [int]$Device = -1, [string]$Name = 'Default input', [double]$Seconds = 3, [string]$Tag = 'ambient')
    $x = if ($script:SimMuted -or $script:SimAudiosrvStopped) { New-Object float[] 48000 } else { [AudioRepair.Dsp]::Sine(48000, 1, 200, 0.001, 0) }
    [pscustomobject]@{ Device = $Device; Name = $Name; Tag = $Tag; Error = 0; ErrorText = 'ok'; Stats = [AudioRepair.Dsp]::Analyze($x, 48000); Wav = $null; Ffmpeg = $null }
}
function Invoke-InputSurvey { param($Ctx, [double]$Seconds) @(Measure-Input -Ctx $Ctx) }
function Invoke-OutputSurvey { param($Ctx) @([pscustomobject]@{ Device = -1; Name = 'Default output'; Error = 0; ErrorText = 'ok'; Heard = $null }) }
function Invoke-SpeechTest { param($Ctx, $When) $null }

$session = New-Session -Root $tmp -Mode Auto
$script:Ctx = [pscustomobject]@{
    ModeName = 'Auto'; Session = $session; LogFile = (Join-Path $session.Dir 'session.log'); Interactive = $false; Quiet = $true
    ApproveAll = $true; DryRun = $false; NoVoiceTest = $true; SkipTones = $false; ConfirmPlayback = $false; SkipObs = $false; NoRestorePoint = $true
    Elevated = $true; IsAdmin = $false; PermissionFile = (Join-Path $tmp 'permissions.json'); PermissionDays = 30; Grants = @{}
    ScriptPath = ''; RelaunchArgs = @(); Journal = @(); BackedUp = $false; Endpoints = @(); DefaultRender = $null; DefaultCapture = $null
    Obs = $null; ObsRunning = $false; Ffmpeg = $null; Inputs = @(); Outputs = @(); Speech = $null; NoisyMic = $false; DropoutsSeen = $false; LastScanIds = @()
}

try {
    $report = Invoke-AudioTechnician -Ctx $Ctx
    $json = Get-Content $report.Json -Raw | ConvertFrom-Json
    $by = @{}; foreach ($i in $json.Issues) { $by[$i.Id] = $i }
    Write-Host 'Final statuses:'
    foreach ($i in $json.Issues) { Write-Host ("    {0,-16} {1,-9} {2,-40} {3}" -f $i.FinalStatus, $i.Priority, $i.Id, $i.Action) }

    Check ($by['svc:Audiosrv:stopped'].FinalStatus -eq 'UNRESOLVED' -and $by['svc:Audiosrv:stopped'].Action -eq 'NeedsPermission') 'admin repair without elevation -> UNRESOLVED (needs permission)'
    Check ($by['ep:muted:Capture'].FinalStatus -eq 'FIXED') 'muted microphone -> FIXED'
    Check ($by['meas:silent:default'].Priority -eq 'CRITICAL') 'silent microphone measured as CRITICAL in the baseline'
    Check ($by['sim:harmful'].Action -eq 'Reverted' -and $by['sim:harmful'].FinalStatus -eq 'UNRESOLVED') 'harmful repair detected and reverted automatically'
    Check ([IO.File]::ReadAllText($flag) -eq 'ok') 'reverted repair left the system as it was'
    Check (-not $by.ContainsKey('dev:error:sim') -or $by['dev:error:sim'].FinalStatus -eq 'FIXED') 'the crash introduced by the harmful repair is gone at the end'
    Check ($by['ep:rate-mismatch'].FinalStatus -eq 'UNRESOLVED' -and $by['ep:rate-mismatch'].Action -eq 'NoAutoFix') 'manual-only item -> UNRESOLVED with steps'
    Check ($by['obs:monitor-loop:Desktop Audio'].FinalStatus -eq 'FIXED') 'OBS monitoring loop fixed in the real scene file'
    Check ($by['obs:muted:Mic/Aux'].FinalStatus -eq 'FIXED') 'OBS muted microphone fixed'
    Check ($by['obs:no-limiter:Mic/Aux'].FinalStatus -eq 'FIXED') 'OBS limiter added (MEDIUM)'
    Check ($by['obs:no-compressor:Mic/Aux'].Action -eq 'Deferred' -and $by['obs:no-noise:Mic/Aux'].Action -eq 'Deferred') 'LOW polish deferred while CRITICAL problems remain (audio service down, mic silent)'
    Check ($by['win:ducking'].FinalStatus -eq 'FIXED') 'MEDIUM ducking fixed'
    $journal = @(Get-Content $session.JournalFile -Raw | ConvertFrom-Json)
    Check (@($journal | Where-Object Reverted).Count -eq 1) 'journal records the reverted change'
    $order = @($journal | ForEach-Object { $_.IssueId })
    Check ($order.IndexOf('ep:muted:Capture') -lt $order.IndexOf('sim:harmful')) "HIGH repaired before MEDIUM ($($order -join ' > '))"
    Check ($json.PenaltyAfter -lt $json.PenaltyBefore) "health penalty improved ($($json.PenaltyBefore) -> $($json.PenaltyAfter))"

    $rb = @(Invoke-Rollback -SessionDir $session.Dir)
    $col = Get-Content (Join-Path $obs 'basic/scenes/Stream.json') -Raw | ConvertFrom-Json
    Check ($col.DesktopAudioDevice1.monitoring_type -eq 2 -and $col.AuxAudioDevice1.muted -eq $true) "full rollback restores the original OBS scene file ($($rb.Count) changes)"
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
if ($fail) { Write-Host "$fail check(s) failed" -ForegroundColor Red } else { Write-Host 'Simulation passed' -ForegroundColor Green }
exit $fail
