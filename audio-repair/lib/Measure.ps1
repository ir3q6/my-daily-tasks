# Measurements: record every input, analyze the signal, play a tone on every
# output, and turn the numbers into issues.

$script:Rate = 48000

function Get-FfmpegPath {
    $cmd = Get-Command ffmpeg.exe, ffmpeg -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) { return $cmd.Source }
    $null
}

function Get-FfmpegLoudness {
    # Integrated loudness and true peak from ffmpeg's EBU R128 meter, when ffmpeg is installed.
    param([string]$Ffmpeg, [string]$Wav)
    if (-not $Ffmpeg) { return $null }
    $out = (& $Ffmpeg -hide_banner -nostats -i $Wav -af 'ebur128=peak=true' -f null - 2>&1) -join "`n"
    $sum = $out.Substring([math]::Max(0, $out.LastIndexOf('Summary:')))
    $i = [regex]::Match($sum, 'I:\s+(-?[\d.]+|-inf)\s+LUFS')
    $p = [regex]::Match($sum, 'True peak:\s+Peak:\s+(-?[\d.]+|-inf)\s+dBFS')
    if (-not $i.Success) { return $null }
    $num = { param($s) if ($s -eq '-inf') { -120.0 } else { [double]::Parse($s, [Globalization.CultureInfo]::InvariantCulture) } }
    [pscustomobject]@{ Lufs = (& $num $i.Groups[1].Value); TruePeak = if ($p.Success) { & $num $p.Groups[1].Value } else { $null } }
}

function Measure-Input {
    param($Ctx, [int]$Device = -1, [string]$Name = 'Default input', [double]$Seconds = 3, [string]$Tag = 'ambient')
    $samples = $null
    $rc = [AudioRepair.Wave]::Record($Device, $Seconds, $script:Rate, [ref]$samples)
    $r = [pscustomobject]@{ Device = $Device; Name = $Name; Tag = $Tag; Error = $rc; ErrorText = [AudioRepair.Wave]::ErrorText($rc); Stats = $null; Wav = $null; Ffmpeg = $null }
    if ($samples -and $samples.Length -gt 0) {
        $r.Stats = [AudioRepair.Dsp]::Analyze([AudioRepair.Dsp]::ToFloat($samples), $script:Rate)
        $safe = ($Name -replace '[^\w\-]+', '_')
        $r.Wav = Join-Path $Ctx.Session.Dir ("recordings\{0}-{1}-{2:HHmmss}.wav" -f $Tag, $safe, (Get-Date))
        [AudioRepair.Dsp]::WriteWav($r.Wav, $samples, $script:Rate)
        $r.Ffmpeg = Get-FfmpegLoudness -Ffmpeg $Ctx.Ffmpeg -Wav $r.Wav
    }
    $r
}

function Invoke-InputSurvey {
    param($Ctx, [double]$Seconds = 3)
    if (-not (Test-Permission $Ctx 'MicrophoneCapture')) { Write-Log 'Microphone capture not permitted; skipping input tests.' 'WARN'; return @() }
    $results = @()
    $results += Measure-Input -Ctx $Ctx -Device -1 -Name 'Default input' -Seconds $Seconds
    foreach ($d in [AudioRepair.Wave]::InputDevices()) {
        $results += Measure-Input -Ctx $Ctx -Device $d.Index -Name $d.Name -Seconds ([math]::Min($Seconds, 2))
    }
    $results
}

function Invoke-SpeechTest {
    param($Ctx, [string]$When)
    if (-not (Test-Permission $Ctx 'MicrophoneCapture') -or $Ctx.NoVoiceTest) { return $null }
    if (Test-GuiContext $Ctx) {
        # The GUI shows a 3-second countdown, then "speak now" while we record.
        $Ctx.Sync.Voice = [pscustomobject]@{ When = $When; Stage = 'ready'; Until = (Get-Date).AddSeconds(3).ToString('o') }
        Start-Sleep -Seconds 3
        $Ctx.Sync.Voice = [pscustomobject]@{ When = $When; Stage = 'recording'; Until = (Get-Date).AddSeconds(6).ToString('o') }
        try { return Measure-Input -Ctx $Ctx -Device -1 -Name 'Default input' -Seconds 6 -Tag "speech-$When" }
        finally { $Ctx.Sync.Voice = $null }
    }
    if (-not $Ctx.Interactive) { return $null }
    Write-Host ''
    Write-Host "  VOICE TEST ($When): when you press Enter, speak normally for 6 seconds," -ForegroundColor White
    Write-Host '  the way you talk on stream (include one louder laugh or word).' -ForegroundColor White
    [void](Read-Host '  Press Enter to start')
    Write-Host '  Recording...' -ForegroundColor Green
    $r = Measure-Input -Ctx $Ctx -Device -1 -Name 'Default input' -Seconds 6 -Tag "speech-$When"
    Write-Host '  Done.' -ForegroundColor Green
    $r
}

function Invoke-OutputSurvey {
    param($Ctx)
    if (-not (Test-Permission $Ctx 'PlaybackTest') -or $Ctx.SkipTones) { return @() }
    $tone = [AudioRepair.Dsp]::ToPcm16([AudioRepair.Dsp]::Sine($script:Rate, 0.4, 1000, 0.063, 0)) # -24 dBFS
    $results = @()
    $all = @([pscustomobject]@{ Index = -1; Name = 'Default output' }) + @([AudioRepair.Wave]::OutputDevices())
    foreach ($d in $all) {
        $rc = [AudioRepair.Wave]::Play($d.Index, $tone, $script:Rate)
        $results += [pscustomobject]@{ Device = $d.Index; Name = $d.Name; Error = $rc; ErrorText = [AudioRepair.Wave]::ErrorText($rc); Heard = $null }
    }
    if ($Ctx.Interactive -and $Ctx.ConfirmPlayback) {
        $c = Read-Choice -Prompt '  Did you hear the test tones on your speakers/headphones?' -Choices @('Y', 'N') -Default 'Y'
        $results[0].Heard = ($c -eq 'Y')
    }
    $results
}

function Format-Db { param($v) if ($null -eq $v) { 'n/a' } else { '{0:N1}' -f [double]$v } }

function Get-MeasurementIssues {
    param($Ctx, [object[]]$Inputs, $Speech, [object[]]$Outputs)
    $issues = @()
    $Ctx.NoisyMic = $false; $Ctx.DropoutsSeen = $false
    $privacyDenied = @($Ctx.LastScanIds | Where-Object { $_ -like 'privacy:*' }).Count -gt 0

    foreach ($m in $Inputs) {
        $label = "'$($m.Name)'"
        $idTag = if ($m.Device -eq -1) { 'default' } else { "$($m.Device)" }
        if ($m.Error -ne 0) {
            $busy = $m.Error -eq 4
            $issues += New-AudioIssue -Id "meas:input-error:$($m.Name)" -Priority $(if ($m.Device -eq -1) { 'CRITICAL' } else { 'HIGH' }) -Category 'Signal tests' -Target $label `
                -Title "$label could not be recorded: $($m.ErrorText)" `
                -RootCause $(if ($busy) { 'Another application holds the device in exclusive mode, so nothing else (including OBS) can use it.' } else { 'The driver refused to open the device for recording.' }) `
                -ManualSteps $(if ($busy) { 'Close the app that owns it, or untick "Allow applications to take exclusive control" in Control Panel > Sound > Recording > device > Advanced.' } else { 'See the device/driver items in this report; reconnect the device.' })
            continue
        }
        $s = $m.Stats
        if (-not $s) { continue }
        if ($s.DigitalSilence) {
            $cause = if ($privacyDenied) { 'Windows microphone privacy is blocking access (see the privacy item); blocked apps receive pure digital zeros.' } else { 'The device delivers pure digital zeros: it is muted in hardware or the driver, the wrong input jack/channel is selected, or a privacy/driver block is active.' }
            $issues += New-AudioIssue -Id "meas:silent:$idTag" -Priority $(if ($m.Device -eq -1) { 'CRITICAL' } else { 'MEDIUM' }) -Category 'Signal tests' -Target $label `
                -Title "$label records complete digital silence" -RootCause $cause `
                -ManualSteps 'Check the hardware mute button on the microphone/headset, the cable/jack, and Sound > Recording > device > Levels.' `
                -Metric 'PeakDbfs' -MetricValue $s.PeakDbfs -MetricBetter 'higher'
            continue
        }
        if ($s.Dropouts -gt 0) {
            $Ctx.DropoutsSeen = $true
            $issues += New-AudioIssue -Id "meas:dropouts:$idTag" -Priority HIGH -Category 'Dropouts' -Target $label `
                -Title "$label dropped audio $($s.Dropouts) time(s) in $([math]::Round($s.Seconds,1)) s" `
                -RootCause 'The signal was cut to digital zero mid-stream: buffer underruns from USB power saving, a busy DPC/driver, or a loose connection.' `
                -ManualSteps 'If a USB device: use a rear USB port directly on the PC (no hub). Update chipset and audio drivers. LatencyMon can identify a misbehaving driver.' `
                -Metric 'Dropouts' -MetricValue $s.Dropouts -MetricBetter 'lower'
        }
        if ($s.DcOffsetPct -gt 2) {
            $issues += New-AudioIssue -Id "meas:dc:$idTag" -Priority MEDIUM -Category 'Signal tests' -Target $label `
                -Title ("$label has a DC offset of {0:N1}%" -f $s.DcOffsetPct) -RootCause 'A constant voltage on the input (faulty preamp, ground problem or driver bug) reduces headroom and causes clicks when audio starts/stops.' `
                -ManualSteps 'Try another USB port or cable; update the device driver/firmware. OBS can mask it with a high-pass (EQ) filter.' -Metric 'DcOffsetPct' -MetricValue $s.DcOffsetPct -MetricBetter 'lower'
        }
        if ($m.Device -eq -1 -and $m.Tag -eq 'ambient' -and $s.NoiseFloorDbfs -gt -50) {
            $Ctx.NoisyMic = $true
            $issues += New-AudioIssue -Id 'meas:noise:default' -Priority HIGH -Category 'Noise' -Target $label `
                -Title ("Microphone noise floor is high: {0} dBFS while you are quiet" -f (Format-Db $s.NoiseFloorDbfs)) `
                -RootCause 'Hiss, hum or room noise is louder than -50 dBFS. Usual causes: input level/boost set too high, a ground loop, a noisy fan near the microphone.' `
                -ManualSteps 'Lower "Microphone Boost" in Sound > Recording > device > Levels if present; move the microphone closer to your mouth and away from fans. Noise suppression in OBS is added by this tool.' `
                -Metric 'NoiseFloorDbfs' -MetricValue $s.NoiseFloorDbfs -MetricBetter 'lower'
        }
    }

    if ($Speech -and $Speech.Stats -and -not $Speech.Stats.DigitalSilence) {
        $s = $Speech.Stats
        $tp = if ($Speech.Ffmpeg -and $null -ne $Speech.Ffmpeg.TruePeak) { $Speech.Ffmpeg.TruePeak } else { $s.TruePeakDbfs }
        $id = $Ctx.DefaultCapture
        $levelFix = {
            param($Issue, $Ctx)
            $v = [AudioRepair.CoreAudio]::Get($Issue.Data.Id)
            $undo = @{ Kind = 'volume'; EndpointId = $Issue.Data.Id; Muted = $v.Muted; Scalar = $v.Scalar }
            if ($v.MaxDb - $v.MinDb -gt 1) { [AudioRepair.CoreAudio]::SetLevelDb($Issue.Data.Id, $v.LevelDb + $Issue.Data.ChangeDb) }
            else { [AudioRepair.CoreAudio]::SetScalar($Issue.Data.Id, $v.Scalar * [math]::Pow(10, $Issue.Data.ChangeDb / 20)) }
            $undo
        }
        if ($s.ClipSamples -gt 0 -or $tp -gt -0.5) {
            $change = if ($s.ClipPct -gt 0.1) { -12 } else { [math]::Min(-3, -9 - $s.PeakDbfs - 3) }
            $issues += New-AudioIssue -Id 'meas:clipping' -Priority HIGH -Category 'Clipping' -Target 'Default input' `
                -Title ("Your voice clips: {0} samples at full scale, true peak {1} dBTP" -f $s.ClipSamples, (Format-Db $tp)) `
                -RootCause 'The Windows input level is too high for how loud you speak; peaks hit 0 dBFS and are flattened into harsh distortion before OBS can do anything.' `
                -Repair ("Lower the Windows input level by {0:N0} dB." -f (-$change)) -Improvement 'Clean peaks with headroom; the OBS limiter then only catches rare spikes.' `
                -Risks 'The voice gets quieter in other apps too.' -Permission 'ModifyUserAudioSettings' -VerifyBy 'speech' -AffectsCapture $true `
                -Data @{ Id = $id; ChangeDb = $change } -Fix $(if ($id) { $levelFix } else { $null }) `
                -Metric 'TruePeakDbfs' -MetricValue $tp -MetricBetter 'lower'
        } elseif ($s.ActiveLevelDbfs -lt -35) {
            $change = [math]::Min(20, -20 - $s.ActiveLevelDbfs)
            $issues += New-AudioIssue -Id 'meas:quiet' -Priority MEDIUM -Category 'Levels' -Target 'Default input' `
                -Title ("Your voice is very quiet: speech level {0} dBFS, peak {1} dBFS" -f (Format-Db $s.ActiveLevelDbfs), (Format-Db $s.PeakDbfs)) `
                -RootCause 'The input level is low, so OBS gain or viewers'' volume must make up for it and noise rises with it.' `
                -Repair ("Raise the Windows input level by {0:N0} dB." -f $change) -Improvement 'Voice at a healthy level (-20 dBFS speech, peaks well below 0).' `
                -Risks 'Background noise rises by the same amount; noise suppression handles it.' -Permission 'ModifyUserAudioSettings' -VerifyBy 'speech' -AffectsCapture $true `
                -Data @{ Id = $id; ChangeDb = $change } -Fix $(if ($id) { $levelFix } else { $null }) `
                -Metric 'ActiveLevelDbfs' -MetricValue $s.ActiveLevelDbfs -MetricBetter 'higher'
        }
    }

    foreach ($o in $Outputs) {
        if ($o.Error -ne 0) {
            $issues += New-AudioIssue -Id "meas:output-error:$($o.Name)" -Priority $(if ($o.Device -eq -1) { 'CRITICAL' } else { 'HIGH' }) -Category 'Signal tests' -Target "'$($o.Name)'" `
                -Title "'$($o.Name)' failed to play the test tone: $($o.ErrorText)" -RootCause 'The output device rejected or stalled the audio stream (driver fault, exclusive use, or the device disappeared).' `
                -ManualSteps 'Reconnect the device; see the device/driver items in this report.'
        } elseif ($o.Device -eq -1 -and $o.Heard -eq $false) {
            $issues += New-AudioIssue -Id 'meas:not-heard' -Priority HIGH -Category 'Signal tests' -Target 'Default output' `
                -Title 'Test tone played without error but you did not hear it' -RootCause 'The default output is probably a device you are not listening to (for example a monitor''s speakers or a disconnected HDMI output).' `
                -ManualSteps 'Choose the right device in Settings > System > Sound > Output.'
        }
    }
    $issues
}

function Get-MeasurementSummary {
    param($Inputs, $Speech, $Outputs)
    [pscustomobject]@{
        Inputs = @($Inputs | ForEach-Object { [pscustomobject]@{ Name = $_.Name; Error = $_.ErrorText; Stats = $_.Stats; Ffmpeg = $_.Ffmpeg; Wav = $_.Wav } })
        Speech = if ($Speech) { [pscustomobject]@{ Stats = $Speech.Stats; Ffmpeg = $Speech.Ffmpeg; Wav = $Speech.Wav } } else { $null }
        Outputs = @($Outputs | ForEach-Object { [pscustomobject]@{ Name = $_.Name; Error = $_.ErrorText; Heard = $_.Heard } })
    }
}
