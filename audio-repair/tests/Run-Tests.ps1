# Cross-platform tests for the parts that do not need real audio hardware:
# DSP measurements, INI/JSON handling, OBS analysis and repairs, backups,
# rollback, regression detection, final statuses and the report.
#   pwsh -NoProfile -File tests/Run-Tests.ps1

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
foreach ($f in 'Common', 'Native', 'Obs', 'Measure', 'Report', 'Engine') { . (Join-Path $root "lib/$f.ps1") }

$script:Failures = 0; $script:Passes = 0
function Assert {
    param([bool]$Condition, [string]$Message)
    if ($Condition) { $script:Passes++; Write-Host "  ok   $Message" -ForegroundColor Green }
    else { $script:Failures++; Write-Host "  FAIL $Message" -ForegroundColor Red }
}
function Near { param([double]$a, [double]$b, [double]$tol) [math]::Abs($a - $b) -le $tol }

$tmp = Join-Path ([IO.Path]::GetTempPath()) ("audiorepair-tests-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
$session = [pscustomobject]@{ Id = 'test'; Dir = $tmp; Mode = 'Auto'; JournalFile = (Join-Path $tmp 'journal.json') }
New-Item -ItemType Directory -Path (Join-Path $tmp 'backup/files') -Force | Out-Null
$script:Ctx = [pscustomobject]@{ Session = $session; Journal = @(); Quiet = $true; LogFile = (Join-Path $tmp 'log.txt'); Interactive = $false; ModeName = 'Auto'; IsAdmin = $false; Ffmpeg = $null; Obs = $null; DryRun = $false }

try {
    Write-Host 'DSP'
    $rate = 48000
    $s = [AudioRepair.Dsp]::Analyze([AudioRepair.Dsp]::Sine($rate, 5, 1000, 0.1, 0), $rate)
    Assert (Near $s.PeakDbfs -20 0.05) "sine peak -20 dBFS ($('{0:N2}' -f $s.PeakDbfs))"
    Assert (Near $s.RmsDbfs -23.01 0.05) "sine RMS -23.01 dBFS ($('{0:N2}' -f $s.RmsDbfs))"
    Assert (Near $s.LoudnessLufs -23.0 0.15) "BS.1770 loudness of -20 dBFS 1 kHz sine = -23 LUFS mono ($('{0:N2}' -f $s.LoudnessLufs))"
    $ref = [AudioRepair.Dsp]::Loudness([AudioRepair.Dsp]::Sine($rate, 5, 997, 1.0, 0), $rate)
    Assert (Near $ref -3.01 0.05) "BS.1770 reference: full-scale 997 Hz sine = -3.01 LUFS ($('{0:N3}' -f $ref))"
    $ref44 = [AudioRepair.Dsp]::Loudness([AudioRepair.Dsp]::Sine(44100, 5, 997, 1.0, 0), 44100)
    Assert (Near $ref44 -3.01 0.05) "same reference at 44.1 kHz ($('{0:N3}' -f $ref44))"
    $isp = [AudioRepair.Dsp]::Sine($rate, 1, $rate / 4, 0.5, [math]::PI / 4)
    $st = [AudioRepair.Dsp]::Analyze($isp, $rate)
    Assert ((Near $st.PeakDbfs -9.03 0.1) -and (Near $st.TruePeakDbfs -6.02 0.2)) "true peak finds inter-sample peak (sample $('{0:N2}' -f $st.PeakDbfs), true $('{0:N2}' -f $st.TruePeakDbfs))"
    Assert (-not $s.DigitalSilence -and $s.ClipSamples -eq 0 -and $s.Dropouts -eq 0) 'clean sine: no silence, clipping or dropouts'

    $clipped = [AudioRepair.Dsp]::Sine($rate, 2, 300, 1.6, 0)
    for ($i = 0; $i -lt $clipped.Length; $i++) { $clipped[$i] = [math]::Max(-1, [math]::Min(1, $clipped[$i])) }
    $c = [AudioRepair.Dsp]::Analyze($clipped, $rate)
    Assert ($c.ClipSamples -gt 1000 -and $c.ClipPct -gt 10) "clipping detected ($($c.ClipSamples) samples, $('{0:N1}' -f $c.ClipPct)%)"

    $silent = New-Object float[] ($rate * 2)
    Assert ([AudioRepair.Dsp]::Analyze($silent, $rate).DigitalSilence) 'digital silence detected'

    $drop = [AudioRepair.Dsp]::Sine($rate, 3, 440, 0.3, 0)
    for ($i = 48000; $i -lt 49200; $i++) { $drop[$i] = 0 }      # 25 ms hole
    for ($i = 96000; $i -lt 96960; $i++) { $drop[$i] = 0 }      # 20 ms hole
    Assert ([AudioRepair.Dsp]::Analyze($drop, $rate).Dropouts -eq 2) 'two mid-signal dropouts counted'
    $gated = [AudioRepair.Dsp]::Sine($rate, 3, 440, 0.001, 0)  # very quiet (-60 dBFS) signal gated to zero
    for ($i = 48000; $i -lt 60000; $i++) { $gated[$i] = 0 }
    Assert ([AudioRepair.Dsp]::Analyze($gated, $rate).Dropouts -eq 0) 'noise gate closing on a quiet signal is not a dropout'

    $noisy = [AudioRepair.Dsp]::Sine($rate, 3, 120, 0.02, 0)   # -34 dBFS hum
    Assert ([AudioRepair.Dsp]::Analyze($noisy, $rate).NoiseFloorDbfs -gt -50) 'hum raises the measured noise floor above -50 dBFS'

    $wav = Join-Path $tmp 't.wav'
    [AudioRepair.Dsp]::WriteWav($wav, [AudioRepair.Dsp]::ToPcm16($drop), $rate)
    Assert ((Get-Item $wav).Length -eq 44 + $drop.Length * 2) 'WAV writer produces a valid-size PCM file'

    Write-Host 'INI'
    $ini = Join-Path $tmp 'basic.ini'
    $bom = [byte[]](0xEF, 0xBB, 0xBF) + [Text.Encoding]::UTF8.GetBytes("[General]`r`nName=Test`r`n`r`n[Audio]`r`nSampleRate=44100`r`nChannelSetup=Stereo`r`n`r`n[SimpleOutput]`r`nABitrate=96`r`n")
    [IO.File]::WriteAllBytes($ini, $bom)
    $p = Read-IniFile $ini
    Assert ($p['Audio']['SampleRate'] -eq '44100' -and $p['SimpleOutput']['ABitrate'] -eq '96') 'INI read'

    Write-Host 'OBS analysis'
    $mic = '{0.0.1.00000000}.{aaaaaaaa-0000-0000-0000-000000000001}'
    $spk = '{0.0.0.00000000}.{bbbbbbbb-0000-0000-0000-000000000002}'
    $gone = '{0.0.1.00000000}.{cccccccc-0000-0000-0000-000000000003}'
    $endpoints = @(
        [pscustomobject]@{ Id = $mic; Flow = 'Capture'; State = 1; Name = 'Mic'; SampleRate = 48000 },
        [pscustomobject]@{ Id = $spk; Flow = 'Render'; State = 1; Name = 'Speakers'; SampleRate = 48000 },
        [pscustomobject]@{ Id = $gone; Flow = 'Capture'; State = 4; Name = 'Old USB mic'; SampleRate = 44100 }
    )
    $collectionJson = @"
{
  "name": "Test", "current_scene": "Main",
  "DesktopAudioDevice1": { "id": "wasapi_output_capture", "name": "Desktop Audio", "settings": { "device_id": "default" }, "mixers": 255, "muted": false, "volume": 1.0, "monitoring_type": 2 },
  "AuxAudioDevice1": { "id": "wasapi_input_capture", "name": "Mic/Aux", "settings": { "device_id": "$mic" }, "mixers": 255, "muted": true, "volume": 0.01,
     "filters": [
        { "id": "compressor_filter", "name": "Compressor", "enabled": true, "settings": { "ratio": 3.0 } },
        { "id": "gain_filter", "name": "Gain", "enabled": true, "settings": { "db": 20.0 } },
        { "id": "noise_suppress_filter", "versioned_id": "noise_suppress_filter_v2", "name": "Noise", "enabled": true, "settings": { "method": "rnnoise" } }
     ] },
  "sources": [
    { "id": "scene", "name": "Main", "settings": { "items": [ { "name": "Old Mic" }, { "name": "Mic copy" }, { "name": "Unused-in-scene" } ] } },
    { "id": "wasapi_input_capture", "name": "Old Mic", "settings": { "device_id": "$gone" }, "mixers": 0, "muted": false, "volume": 1.0 },
    { "id": "wasapi_input_capture", "name": "Mic copy", "settings": { "device_id": "$mic" }, "mixers": 1, "muted": false, "volume": 1.0,
      "filters": [ { "id": "noise_suppress_filter", "name": "NS", "settings": {} }, { "id": "compressor_filter", "name": "C", "settings": {} }, { "id": "limiter_filter", "name": "L", "settings": {} } ] },
    { "id": "wasapi_input_capture", "name": "Not placed", "settings": { "device_id": "$gone" }, "mixers": 255, "muted": true }
  ]
}
"@
    $colPath = Join-Path $tmp 'Test.json'
    [IO.File]::WriteAllText($colPath, $collectionJson)
    $originalCollection = [IO.File]::ReadAllText($colPath)
    $originalIni = [IO.File]::ReadAllBytes($ini)

    $issues = @(Get-ObsIssuesFromData -ProfilePath $ini -Profile (Read-IniFile $ini) -CollectionPath $colPath -Collection (Read-ObsCollection $colPath) -Endpoints $endpoints)
    $ids = @($issues | ForEach-Object { $_.Id })
    $expect = @(
        'obs:samplerate', 'obs:bitrate', 'obs:monitor-loop:Desktop Audio', 'obs:muted:Mic/Aux', 'obs:mic-fader:Mic/Aux',
        'obs:gain:Mic/Aux:Gain', 'obs:no-limiter:Mic/Aux', 'obs:filter-order:Mic/Aux', 'obs:missing-device:Old Mic', 'obs:no-tracks:Old Mic',
        'obs:no-noise:Old Mic', 'obs:no-compressor:Old Mic', 'obs:no-limiter:Old Mic'
    )
    foreach ($e in $expect) { Assert ($ids -contains $e) "detects $e" }
    Assert (-not ($ids | Where-Object { $_ -like '*Not placed*' })) 'ignores audio sources that are in no scene'
    Assert (-not ($ids -contains 'obs:no-noise:Mic/Aux')) 'existing noise suppression is recognised'
    Assert (@($issues | Where-Object Id -eq 'obs:missing-device:Old Mic')[0].Priority -eq 'CRITICAL') 'missing device is CRITICAL'
    Assert (@($issues | Where-Object Id -eq 'obs:no-noise:Old Mic')[0].Priority -eq 'LOW') 'missing noise suppression is LOW on a quiet mic'
    $noisyIssues = @(Get-ObsIssuesFromData -CollectionPath $colPath -Collection (Read-ObsCollection $colPath) -Endpoints $endpoints -NoisyMic $true)
    Assert (@($noisyIssues | Where-Object Id -eq 'obs:no-noise:Old Mic')[0].Priority -eq 'HIGH') '... and HIGH when the measured noise floor is high'

    # Duplicate: muting Mic/Aux makes "Mic copy" the first audible capture of $mic, so add an audible duplicate.
    $dupCol = Read-ObsCollection $colPath
    $dupCol.AuxAudioDevice1.muted = $false
    $dupIssues = @(Get-ObsIssuesFromData -CollectionPath $colPath -Collection $dupCol -Endpoints $endpoints)
    $dup = @($dupIssues | Where-Object Id -eq 'obs:duplicate:Mic copy')
    Assert ($dup.Count -eq 1 -and -not $dup[0].AutoSafe) 'duplicate capture detected and left for manual review'

    Write-Host 'OBS repairs, verification and rollback'
    foreach ($i in (Sort-Issues $issues)) {
        if (-not $i.Fix -or -not $i.AutoSafe) { continue }
        $undo = & $i.Fix $i $Ctx
        $Ctx.Journal += [pscustomobject]@{ IssueId = $i.Id; Title = $i.Title; Time = (Get-Date).ToString('s'); Undo = $undo; Reverted = $false }
    }
    Save-Journal -Ctx $Ctx
    $after = @(Get-ObsIssuesFromData -ProfilePath $ini -Profile (Read-IniFile $ini) -CollectionPath $colPath -Collection (Read-ObsCollection $colPath) -Endpoints $endpoints)
    $left = @($after | ForEach-Object { $_.Id })
    # Unmuting Mic/Aux makes it a second audible capture of the same microphone as "Mic copy":
    # the re-scan must surface that, and it stays for manual review (not auto-safe).
    Assert (($left -join ',') -eq 'obs:duplicate:Mic copy') "automatic OBS repairs verified by re-scan; only the manual-review duplicate remains (left: $($left -join ', '))"
    $fixed = Read-ObsCollection $colPath
    $chain = @($fixed.AuxAudioDevice1.filters | ForEach-Object { $_.id })
    Assert (($chain -join ',') -eq 'noise_suppress_filter,gain_filter,compressor_filter,limiter_filter') "mic chain reordered with limiter last ($($chain -join ' > '))"
    Assert ($fixed.AuxAudioDevice1.filters[1].settings.db -eq 6) 'excessive gain reduced to +6 dB'
    $old = @($fixed.sources | Where-Object name -eq 'Old Mic')[0]
    Assert ($old.settings.device_id -eq 'default' -and $old.mixers -eq 1) 'missing device re-pointed to default and routed to track 1'
    Assert ((@($old.filters | ForEach-Object { $_.id }) -join ',') -eq 'noise_suppress_filter,compressor_filter,limiter_filter') 'new filter chain added in the right order'
    Assert ($fixed.DesktopAudioDevice1.monitoring_type -eq 0) 'desktop monitoring loop removed'
    $iniNow = Read-IniFile $ini
    Assert ($iniNow['Audio']['SampleRate'] -eq '48000' -and $iniNow['SimpleOutput']['ABitrate'] -eq '160' -and $iniNow['General']['Name'] -eq 'Test') 'profile sample rate and bitrate fixed, other keys kept'
    $b = [IO.File]::ReadAllBytes($ini)
    Assert ($b[0] -eq 0xEF -and $b[1] -eq 0xBB) 'INI keeps its UTF-8 BOM'

    $results = @(Invoke-Rollback -SessionDir $tmp)
    Assert ([IO.File]::ReadAllText($colPath) -eq $originalCollection) "rollback restores the scene collection byte for byte ($($results.Count) changes reverted)"
    Assert ([Convert]::ToBase64String([IO.File]::ReadAllBytes($ini)) -eq [Convert]::ToBase64String($originalIni)) 'rollback restores the profile byte for byte'
    $j = Get-Content (Join-Path $tmp 'journal.json') -Raw | ConvertFrom-Json
    Assert (@($j | Where-Object { -not $_.Reverted }).Count -eq 0) 'journal marks every change as reverted'
    Assert (@(Invoke-Rollback -SessionDir $tmp).Count -eq 0) 'a second rollback does nothing'

    Write-Host 'Engine logic'
    $mk = { param($id, $p) New-AudioIssue -Id $id -Priority $p -Category 'Test' -Title $id }
    $before = @((& $mk 'a' 'HIGH'), (& $mk 'b' 'LOW'))
    $afterBad = @((& $mk 'b' 'LOW'), (& $mk 'c' 'CRITICAL'))
    $afterGood = @((& $mk 'b' 'LOW'))
    Assert ($null -ne (Test-Regression -Issue $before[0] -Before $before -After $afterBad)) 'regression: a repair that creates a CRITICAL problem is flagged'
    Assert ($null -eq (Test-Regression -Issue $before[0] -Before $before -After $afterGood)) 'no regression when only the repaired issue disappears'
    $cb = [pscustomobject]@{ Error = 0; Stats = [AudioRepair.Dsp]::Analyze([AudioRepair.Dsp]::Sine($rate, 1, 440, 0.01, 0), $rate) }
    $ca = [pscustomobject]@{ Error = 0; Stats = [AudioRepair.Dsp]::Analyze((New-Object float[] $rate), $rate) }
    Assert ((Test-Regression -Issue $before[0] -Before $before -After $afterGood -CapBefore $cb -CapAfter $ca) -like '*silent*') 'regression: microphone going silent is flagged'
    Assert ((Get-HealthPenalty $before) -eq 101) 'health penalty weights'

    $tracker = [ordered]@{}
    $t1 = & $mk 'fixed' 'CRITICAL'; $t1.Action = 'Fixed'
    $t2 = & $mk 'partial' 'HIGH'; $t2.Action = 'NotVerified'
    $t3 = & $mk 'manual' 'HIGH'; $t3.Action = 'NoAutoFix'; $t3.ManualSteps = 'Do X.'
    $t4 = & $mk 'sidefx' 'HIGH'
    $t5 = New-AudioIssue -Id 'metric' -Priority HIGH -Category T -Title m -Metric 'NoiseFloorDbfs' -MetricValue -40 -MetricBetter lower; $t5.Action = 'NoAutoFix'
    foreach ($t in $t1, $t2, $t3, $t4, $t5) { $tracker[$t.Id] = $t }
    $finalIssues = @((& $mk 'partial' 'MEDIUM'), (& $mk 'manual' 'HIGH'), (New-AudioIssue -Id 'metric' -Priority HIGH -Category T -Title m -MetricValue -46), (& $mk 'brandnew' 'LOW'))
    Resolve-FinalStatus -Tracker $tracker -FinalIssues $finalIssues
    Assert ($tracker['fixed'].FinalStatus -eq 'FIXED') 'FIXED when gone after repair'
    Assert ($tracker['sidefx'].FinalStatus -eq 'FIXED' -and $tracker['sidefx'].FinalNote -like '*side effect*') 'FIXED (side effect) when another repair resolved it'
    Assert ($tracker['partial'].FinalStatus -eq 'PARTIALLY FIXED') 'PARTIALLY FIXED when priority dropped'
    Assert ($tracker['metric'].FinalStatus -eq 'PARTIALLY FIXED') 'PARTIALLY FIXED when the measured value improved'
    Assert ($tracker['manual'].FinalStatus -eq 'UNRESOLVED' -and $tracker['manual'].FinalNote -like '*Do X*') 'UNRESOLVED with manual steps'
    Assert ($tracker['brandnew'].FinalStatus -eq 'UNRESOLVED') 'issues first seen in final verification are reported'

    $Ctx | Add-Member -NotePropertyName Journal2 -NotePropertyValue $null -Force
    $rep = New-RepairReport -Ctx $Ctx -Tracker $tracker -Baseline (Get-MeasurementSummary -Inputs @([pscustomobject]@{ Name = 'Mic'; ErrorText = 'ok'; Stats = $s; Ffmpeg = $null; Wav = $null }) -Speech $null -Outputs @()) -Final $null -PenaltyBefore 1300 -PenaltyAfter 111
    $md = [IO.File]::ReadAllText($rep.Markdown)
    Assert ($md -match '\| 2 \| 2 \| 2 \| 1300 -> 111 \|') 'report summary counts'
    Assert ($md -match 'Baseline - Mic') 'report includes measurements'
    $null = Get-Content $rep.Json -Raw | ConvertFrom-Json
    Assert $true 'JSON report parses'
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ''
Write-Host "$script:Passes passed, $script:Failures failed" -ForegroundColor $(if ($script:Failures) { 'Red' } else { 'Green' })
exit $script:Failures
