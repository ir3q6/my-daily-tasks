# OBS Studio: locate the active profile and scene collection, analyze audio
# routing / filters / format, and repair them. The analysis works on plain data
# so it can be tested without OBS installed.

$script:ObsMicKinds = @('wasapi_input_capture', 'coreaudio_input_capture', 'pulse_input_capture')
$script:ObsDesktopKinds = @('wasapi_output_capture', 'coreaudio_output_capture', 'pulse_output_capture')
$script:ObsAppKinds = @('wasapi_process_output_capture')

# ------------------------------------------------------------------ INI

function Read-IniFile {
    param([string]$Path)
    $result = [ordered]@{}
    $section = ''
    foreach ($line in [IO.File]::ReadAllLines($Path)) {
        $t = $line.Trim().TrimStart([char]0xFEFF)
        if ($t -match '^\[(.+)\]$') { $section = $Matches[1]; if (-not $result.Contains($section)) { $result[$section] = [ordered]@{} }; continue }
        if ($section -and $t -match '^([^=;#]+)=(.*)$') { $result[$section][$Matches[1].Trim()] = $Matches[2] }
    }
    $result
}

function Set-IniValue {
    # Changes one key in place, keeping every other line and the file's BOM as they were.
    param([string]$Path, [string]$Section, [string]$Key, [string]$Value)
    $bytes = [IO.File]::ReadAllBytes($Path)
    $hasBom = $bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF
    $lines = New-Object System.Collections.Generic.List[string]
    $lines.AddRange([string[]][IO.File]::ReadAllLines($Path))
    $current = ''; $sectionEnd = -1; $done = $false
    for ($i = 0; $i -lt $lines.Count; $i++) {
        $t = $lines[$i].Trim().TrimStart([char]0xFEFF)
        if ($t -match '^\[(.+)\]$') { $current = $Matches[1]; if ($current -eq $Section) { $sectionEnd = $i + 1 }; continue }
        if ($current -eq $Section) {
            if ($t -ne '') { $sectionEnd = $i + 1 }
            if ($t -match '^([^=;#]+)=' -and $Matches[1].Trim() -eq $Key) { $lines[$i] = "$Key=$Value"; $done = $true; break }
        }
    }
    if (-not $done) {
        if ($sectionEnd -lt 0) { $lines.Add(''); $lines.Add("[$Section]"); $lines.Add("$Key=$Value") }
        else { $lines.Insert($sectionEnd, "$Key=$Value") }
    }
    [IO.File]::WriteAllText($Path, (($lines -join "`r`n") + "`r`n"), (New-Object Text.UTF8Encoding($hasBom)))
}

# --------------------------------------------------------------- locating

function Get-ObsRoot { Join-Path $env:APPDATA 'obs-studio' }

function Test-ObsRunning {
    @(Get-Process -Name obs64, obs32, obs -ErrorAction SilentlyContinue).Count -gt 0
}

function Get-ObsActiveConfig {
    # Returns the active profile ini and scene collection json paths (OBS 27 - 31).
    param([string]$Root = (Get-ObsRoot))
    if (-not (Test-Path -LiteralPath $Root)) { return $null }
    $profileDir = $null; $collectionFile = $null
    foreach ($name in 'user.ini', 'global.ini') {
        $f = Join-Path $Root $name
        if (-not (Test-Path -LiteralPath $f)) { continue }
        $ini = Read-IniFile $f
        if ($ini.Contains('Basic')) {
            if (-not $profileDir -and $ini['Basic']['ProfileDir']) { $profileDir = $ini['Basic']['ProfileDir'] }
            if (-not $collectionFile -and $ini['Basic']['SceneCollectionFile']) { $collectionFile = $ini['Basic']['SceneCollectionFile'] }
        }
    }
    $profiles = Join-Path $Root 'basic\profiles'
    $scenes = Join-Path $Root 'basic\scenes'
    $profilePath = if ($profileDir) { Join-Path $profiles "$profileDir\basic.ini" } else { $null }
    if (-not $profilePath -or -not (Test-Path -LiteralPath $profilePath)) {
        $profilePath = Get-ChildItem -Path $profiles -Filter basic.ini -Recurse -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName
    }
    $collectionPath = if ($collectionFile) { Join-Path $scenes "$collectionFile.json" } else { $null }
    if (-not $collectionPath -or -not (Test-Path -LiteralPath $collectionPath)) {
        $collectionPath = Get-ChildItem -Path $scenes -Filter *.json -ErrorAction SilentlyContinue | Where-Object { $_.Name -notmatch '\.bak' } | Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName
    }
    [pscustomobject]@{ Root = $Root; ProfilePath = $profilePath; CollectionPath = $collectionPath }
}

# ----------------------------------------------------------- scene JSON

function Read-ObsCollection { param([string]$Path) Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json }

function Save-ObsCollection { param([string]$Path, $Collection) Write-Utf8NoBom -Path $Path -Text (ConvertTo-Json -InputObject $Collection -Depth 100) }

function Get-ObsAudioSources {
    # Every audio source OBS will actually play: the global devices from
    # Settings > Audio, plus audio sources placed in at least one scene.
    param($Collection)
    $used = @{}
    foreach ($s in @($Collection.sources)) {
        if ($s.id -in 'scene', 'group' -and $s.settings -and $s.settings.items) {
            foreach ($it in @($s.settings.items)) { if ($it.name) { $used[$it.name] = $true } }
        }
    }
    $kinds = $script:ObsMicKinds + $script:ObsDesktopKinds + $script:ObsAppKinds
    $out = @()
    foreach ($p in $Collection.PSObject.Properties) {
        if ($p.Name -match '^(DesktopAudioDevice|AuxAudioDevice)\d$' -and $p.Value -and $p.Value.id -in $kinds) {
            $out += [pscustomobject]@{ Name = $p.Value.name; GlobalKey = $p.Name; Source = $p.Value }
        }
    }
    foreach ($s in @($Collection.sources)) {
        if ($s.id -in $kinds -and $used.ContainsKey($s.name)) {
            $out += [pscustomobject]@{ Name = $s.name; GlobalKey = ''; Source = $s }
        }
    }
    $out
}

function Find-ObsSource {
    param($Collection, [string]$Name, [string]$GlobalKey)
    if ($GlobalKey) { return $Collection.$GlobalKey }
    @($Collection.sources) | Where-Object { $_.name -eq $Name } | Select-Object -First 1
}

function Set-ObsProp {
    param($Object, [string]$Name, $Value)
    if ($Object.PSObject.Properties[$Name]) { $Object.$Name = $Value }
    else { $Object | Add-Member -NotePropertyName $Name -NotePropertyValue $Value }
}

function Get-ObsFilters { param($Source) if ($Source.PSObject.Properties['filters'] -and $Source.filters) { @($Source.filters) } else { @() } }

function New-ObsFilter {
    param([string]$Kind)
    $def = switch ($Kind) {
        'noise' { @{ id = 'noise_suppress_filter'; vid = 'noise_suppress_filter_v2'; name = 'Noise Suppression (Audio Repair)'; settings = [ordered]@{ method = 'rnnoise'; suppress_level = -30 } } }
        'compressor' { @{ id = 'compressor_filter'; vid = 'compressor_filter'; name = 'Compressor (Audio Repair)'; settings = [ordered]@{ ratio = 4.0; threshold = -18.0; attack_time = 6; release_time = 60; output_gain = 0.0; sidechain_source = 'none' } } }
        'limiter' { @{ id = 'limiter_filter'; vid = 'limiter_filter'; name = 'Limiter (Audio Repair)'; settings = [ordered]@{ threshold = -1.5; release_time = 60 } } }
    }
    [pscustomobject][ordered]@{
        prev_ver = 0; name = $def.name; uuid = [guid]::NewGuid().ToString(); id = $def.id; versioned_id = $def.vid
        settings = [pscustomobject]$def.settings; mixers = 0; sync = 0; flags = 0; volume = 1.0; balance = 0.5
        enabled = $true; muted = $false; 'push-to-mute' = $false; 'push-to-talk' = $false
        private_settings = [pscustomobject]@{}
    }
}

function Get-ObsChainRank {
    # Recommended order: cleanup -> gain staging -> dynamics -> limiter last.
    param([string]$FilterId)
    switch -Regex ($FilterId) {
        '^noise_suppress' { 0 } '^noise_gate' { 1 } '^gain_filter' { 2 } '^(eq|basic_eq|3band)' { 3 }
        '^(compressor|expander|upward_compressor)' { 4 } '^limiter' { 9 } default { 5 }
    }
}

function Get-SortedObsFilters {
    param([object[]]$Filters)
    $i = 0
    @($Filters | ForEach-Object { [pscustomobject]@{ F = $_; R = (Get-ObsChainRank $_.id); I = $i++ } } | Sort-Object R, I | ForEach-Object { $_.F })
}

# ------------------------------------------------------------- analysis

function Get-ObsIssuesFromData {
    param(
        [string]$ProfilePath, $Profile,
        [string]$CollectionPath, $Collection,
        [object[]]$Endpoints = @(),       # from Get-AudioEndpoints: Id, Flow, State, Name, SampleRate
        [bool]$NoisyMic = $false,
        [bool]$ObsRunning = $false
    )
    $issues = @()
    $perm = 'ModifyObsConfig'
    $closedNote = if ($ObsRunning) { ' OBS must be closed first (it rewrites its files on exit).' } else { '' }

    # ---- profile: sample rate / bitrate
    if ($Profile) {
        $obsRate = 48000
        if ($Profile.Contains('Audio') -and $Profile['Audio']['SampleRate']) { $obsRate = [int]$Profile['Audio']['SampleRate'] }
        $rates = @($Endpoints | Where-Object { $_.State -eq 1 -and $_.SampleRate } | ForEach-Object { [int]$_.SampleRate })
        $common = if ($rates.Count) { ($rates | Group-Object | Sort-Object Count -Descending | Select-Object -First 1).Name } else { $null }
        if ($common -and [int]$common -ne $obsRate) {
            $issues += New-AudioIssue -Id 'obs:samplerate' -Priority MEDIUM -Category 'OBS' -Target $ProfilePath `
                -Title "OBS runs at $obsRate Hz but most devices run at $common Hz" `
                -RootCause 'Every device whose rate differs from OBS is resampled in real time, which adds latency, CPU load and can cause crackle or drift on long recordings.' `
                -Repair "Set OBS Settings > Audio > Sample Rate to $common Hz.$closedNote" -Improvement 'No resampling between Windows and OBS; lower latency and fewer artefacts.' `
                -Risks 'Takes effect the next time OBS starts.' -Permission $perm -Data @{ Path = $ProfilePath; Rate = [int]$common } `
                -Fix { param($Issue, $Ctx) $u = Backup-FileForUndo -Ctx $Ctx -Path $Issue.Data.Path; Set-IniValue -Path $Issue.Data.Path -Section 'Audio' -Key 'SampleRate' -Value $Issue.Data.Rate; $u }
        }
        $outMode = if ($Profile.Contains('Output') -and $Profile['Output']['Mode']) { $Profile['Output']['Mode'] } else { 'Simple' }
        $section = if ($outMode -eq 'Advanced') { 'AdvOut' } else { 'SimpleOutput' }
        $key = if ($outMode -eq 'Advanced') { 'Track1Bitrate' } else { 'ABitrate' }
        if ($Profile.Contains($section) -and $Profile[$section][$key] -and [int]$Profile[$section][$key] -lt 128) {
            $br = [int]$Profile[$section][$key]
            $issues += New-AudioIssue -Id 'obs:bitrate' -Priority LOW -Category 'OBS' -Target $ProfilePath `
                -Title "Audio bitrate is only $br kbps" -RootCause 'AAC below 128 kbps audibly smears voice and music.' `
                -Repair "Raise the audio bitrate to 160 kbps.$closedNote" -Improvement 'Cleaner encoded audio in streams and recordings.' `
                -Risks 'About 0.03 Mbps more upload.' -Permission $perm -Data @{ Path = $ProfilePath; Section = $section; Key = $key } `
                -Fix { param($Issue, $Ctx) $u = Backup-FileForUndo -Ctx $Ctx -Path $Issue.Data.Path; Set-IniValue -Path $Issue.Data.Path -Section $Issue.Data.Section -Key $Issue.Data.Key -Value '160'; $u }
        }
    }

    if (-not $Collection) { return $issues }

    $active = @{}
    foreach ($e in $Endpoints) { if ($e.State -eq 1) { $active[$e.Id.ToLowerInvariant()] = $e } }
    $sources = @(Get-ObsAudioSources $Collection)
    $fixSource = {
        # Shared repair body: load the collection, change one source, save.
        param($Issue, $Ctx, [scriptblock]$Change)
        $u = Backup-FileForUndo -Ctx $Ctx -Path $Issue.Data.Path
        $col = Read-ObsCollection $Issue.Data.Path
        $src = Find-ObsSource -Collection $col -Name $Issue.Data.Source -GlobalKey $Issue.Data.GlobalKey
        if (-not $src) { throw "Source '$($Issue.Data.Source)' not found" }
        & $Change $src
        Save-ObsCollection -Path $Issue.Data.Path -Collection $col
        $u
    }

    $seenDevices = @{}
    foreach ($s in $sources) {
        $src = $s.Source
        $isMic = $src.id -in $script:ObsMicKinds
        $isDesktop = $src.id -in $script:ObsDesktopKinds
        $label = "'$($s.Name)'"
        $base = @{ Path = $CollectionPath; Source = $s.Name; GlobalKey = $s.GlobalKey; FixSource = $fixSource }
        $deviceId = if ($src.settings -and $src.settings.device_id) { [string]$src.settings.device_id } else { 'default' }

        # Missing device: OBS silently outputs nothing.
        if (($isMic -or $isDesktop) -and $deviceId -ne 'default' -and $Endpoints.Count -gt 0 -and -not $active.ContainsKey($deviceId.ToLowerInvariant())) {
            $issues += New-AudioIssue -Id "obs:missing-device:$($s.Name)" -Priority CRITICAL -Category 'OBS routing' -Target $label `
                -Title "$label captures a device that is disconnected or disabled" `
                -RootCause "The source is bound to endpoint $deviceId, which Windows does not report as active (unplugged, disabled, or its driver was reinstalled and got a new ID). OBS records silence from it." `
                -Repair "Point $label at the Windows default $(if ($isMic) { 'microphone' } else { 'output' }).$closedNote" -Improvement 'Audio from this source comes back.' `
                -Risks 'If you deliberately use a non-default device, pick it again in the source properties.' -Permission $perm -Data $base -AffectsCapture $true `
                -Fix { param($Issue, $Ctx) & $Issue.Data.FixSource $Issue $Ctx { param($x) Set-ObsProp $x.settings 'device_id' 'default' } }
        }

        # Same device captured twice: doubled, phasey audio.
        if ($isMic -or $isDesktop) {
            $devKey = "$($src.id)|$($deviceId.ToLowerInvariant())"
            $audible = -not $src.muted -and ($src.mixers -ne 0)
            if ($audible) {
                if ($seenDevices.ContainsKey($devKey)) {
                    $issues += New-AudioIssue -Id "obs:duplicate:$($s.Name)" -Priority HIGH -Category 'OBS routing' -Target $label `
                        -Title "$label captures the same device as '$($seenDevices[$devKey])'" `
                        -RootCause 'Two sources capture one device, so it is mixed in twice: +6 dB louder, comb-filtered/echoey, and more likely to clip.' `
                        -Repair "Mute $label.$closedNote" -Improvement 'Single, clean copy of the device in the mix.' `
                        -Risks 'If the two sources sit in different scenes that are never live together this is harmless; review before approving.' `
                        -Permission $perm -AutoSafe $false -Data $base `
                        -Fix { param($Issue, $Ctx) & $Issue.Data.FixSource $Issue $Ctx { param($x) Set-ObsProp $x 'muted' $true } }
                } else { $seenDevices[$devKey] = $s.Name }
            }
        }

        if ($src.muted -and $isMic) {
            $issues += New-AudioIssue -Id "obs:muted:$($s.Name)" -Priority HIGH -Category 'OBS mixer' -Target $label `
                -Title "Microphone source $label is muted in OBS" -RootCause 'The source is muted in the OBS mixer, so your voice is missing from streams and recordings.' `
                -Repair "Unmute $label.$closedNote" -Improvement 'Your microphone is heard.' -Risks 'If you muted it on purpose, mute it again in OBS.' `
                -Permission $perm -Data $base -Fix { param($Issue, $Ctx) & $Issue.Data.FixSource $Issue $Ctx { param($x) Set-ObsProp $x 'muted' $false } }
        }

        if ($src.PSObject.Properties['mixers'] -and [int]$src.mixers -eq 0 -and -not $src.muted) {
            $issues += New-AudioIssue -Id "obs:no-tracks:$($s.Name)" -Priority HIGH -Category 'OBS routing' -Target $label `
                -Title "$label is not assigned to any audio track" -RootCause 'Advanced Audio Properties has every track unticked, so the source is never encoded.' `
                -Repair "Assign $label to track 1.$closedNote" -Improvement 'The source appears in streams and recordings.' `
                -Permission $perm -Data $base -Fix { param($Issue, $Ctx) & $Issue.Data.FixSource $Issue $Ctx { param($x) Set-ObsProp $x 'mixers' 1 } }
        }

        $mon = if ($src.PSObject.Properties['monitoring_type']) { [int]$src.monitoring_type } else { 0 }
        if ($isDesktop -and $mon -ne 0) {
            $issues += New-AudioIssue -Id "obs:monitor-loop:$($s.Name)" -Priority HIGH -Category 'OBS routing' -Target $label `
                -Title "Desktop audio $label is monitored back to the desktop" `
                -RootCause 'Monitoring a desktop-capture source plays it to an output device that the same source captures again: echo or a howling feedback loop.' `
                -Repair "Set monitoring for $label to Monitor Off.$closedNote" -Improvement 'No echo or feedback from desktop audio.' `
                -Permission $perm -Data $base -Fix { param($Issue, $Ctx) & $Issue.Data.FixSource $Issue $Ctx { param($x) Set-ObsProp $x 'monitoring_type' 0 } }
        } elseif ($isMic -and $mon -ne 0) {
            $issues += New-AudioIssue -Id "obs:mic-monitor:$($s.Name)" -Priority MEDIUM -Category 'OBS routing' -Target $label `
                -Title "Microphone $label is monitored" -RootCause 'If monitoring goes to speakers instead of headphones, the microphone picks it up again (echo), and the monitor path adds latency you hear as a delay.' `
                -Repair "Set monitoring for $label to Monitor Off.$closedNote" -Improvement 'No self-echo; no distracting delay.' `
                -Risks 'If you monitor on headphones on purpose, reject this.' -Permission $perm -AutoSafe $false -Data $base `
                -Fix { param($Issue, $Ctx) & $Issue.Data.FixSource $Issue $Ctx { param($x) Set-ObsProp $x 'monitoring_type' 0 } }
        }

        if ($isMic -and $src.PSObject.Properties['volume'] -and [double]$src.volume -lt 0.0316) {
            $db = [math]::Round(20 * [math]::Log10([math]::Max([double]$src.volume, 1e-6)), 1)
            $issues += New-AudioIssue -Id "obs:mic-fader:$($s.Name)" -Priority MEDIUM -Category 'OBS mixer' -Target $label `
                -Title "Microphone fader for $label is at $db dB" -RootCause 'The OBS fader is pulled almost all the way down, so the voice is far quieter than the rest of the mix.' `
                -Repair "Set the fader to 0 dB (the limiter added by this tool protects against peaks).$closedNote" -Improvement 'Voice sits at a normal level in the mix.' `
                -Permission $perm -Data $base -Fix { param($Issue, $Ctx) & $Issue.Data.FixSource $Issue $Ctx { param($x) Set-ObsProp $x 'volume' 1.0 } }
        }

        if (-not $isMic) { continue }

        # ---- microphone filter chain
        $filters = Get-ObsFilters $src
        $enabled = @($filters | Where-Object { $_.enabled -ne $false })
        foreach ($g in @($enabled | Where-Object { $_.id -eq 'gain_filter' })) {
            $gdb = if ($g.settings -and $null -ne $g.settings.db) { [double]$g.settings.db } else { 0 }
            if ($gdb -gt 12) {
                $issues += New-AudioIssue -Id "obs:gain:$($s.Name):$($g.name)" -Priority HIGH -Category 'OBS filters' -Target "$label / $($g.name)" `
                    -Title "Gain filter adds +$gdb dB to $label" -RootCause 'Large digital gain amplifies room noise as much as the voice and pushes peaks into clipping.' `
                    -Repair "Reduce the gain filter to +6 dB and raise the Windows input level instead if needed.$closedNote" -Improvement 'Lower noise floor and no digital clipping.' `
                    -Risks 'The voice may get quieter; the level check and limiter compensate.' -Permission $perm -Data ($base + @{ Filter = $g.name }) -AffectsCapture $true `
                    -Fix { param($Issue, $Ctx) & $Issue.Data.FixSource $Issue $Ctx { param($x) $f = @($x.filters) | Where-Object { $_.name -eq $Issue.Data.Filter } | Select-Object -First 1; Set-ObsProp $f.settings 'db' 6.0 } }
            }
        }

        $hasNoise = @($enabled | Where-Object { $_.id -like 'noise_suppress*' }).Count -gt 0
        $hasComp = @($enabled | Where-Object { $_.id -in 'compressor_filter', 'upward_compressor_filter' }).Count -gt 0
        $hasLimiter = @($enabled | Where-Object { $_.id -eq 'limiter_filter' }).Count -gt 0

        if (-not $hasNoise) {
            $pri = if ($NoisyMic) { 'HIGH' } else { 'LOW' }
            $why = if ($NoisyMic) { 'The microphone test measured a high noise floor (fan, hum or hiss) and nothing in OBS removes it.' } else { 'No noise suppression on the microphone: fans, keyboard and hiss go straight to the audience.' }
            $issues += New-AudioIssue -Id "obs:no-noise:$($s.Name)" -Priority $pri -Category 'OBS filters' -Target $label `
                -Title "No noise suppression on $label" -RootCause $why `
                -Repair "Add RNNoise noise suppression as the first filter.$closedNote" -Improvement 'Background noise reduced by roughly 20-30 dB.' `
                -Risks 'Very slight CPU use; a heavily processed voice can sound a little thinner.' -Permission $perm -Data $base -AffectsCapture $true `
                -Fix { param($Issue, $Ctx) & $Issue.Data.FixSource $Issue $Ctx { param($x) Set-ObsProp $x 'filters' (Get-SortedObsFilters (@(Get-ObsFilters $x) + (New-ObsFilter 'noise'))) } }
        }
        if (-not $hasComp) {
            $issues += New-AudioIssue -Id "obs:no-compressor:$($s.Name)" -Priority LOW -Category 'OBS filters' -Target $label `
                -Title "No compressor on $label" -RootCause 'Without compression, quiet and loud speech differ by 20 dB or more, so viewers keep adjusting volume.' `
                -Repair "Add a gentle compressor (4:1, -18 dB threshold, 6/60 ms).$closedNote" -Improvement 'More even voice level.' `
                -Permission $perm -Data $base `
                -Fix { param($Issue, $Ctx) & $Issue.Data.FixSource $Issue $Ctx { param($x) Set-ObsProp $x 'filters' (Get-SortedObsFilters (@(Get-ObsFilters $x) + (New-ObsFilter 'compressor'))) } }
        }
        if (-not $hasLimiter) {
            $issues += New-AudioIssue -Id "obs:no-limiter:$($s.Name)" -Priority MEDIUM -Category 'OBS filters' -Target $label `
                -Title "No limiter protects $label from clipping" -RootCause 'Laughs, shouts and plosives exceed 0 dBFS and clip in the stream; nothing catches them.' `
                -Repair "Add a limiter at -1.5 dB as the last filter.$closedNote" -Improvement 'Peaks capped below -1 dBTP; no harsh digital distortion.' `
                -Permission $perm -Data $base -AffectsCapture $true `
                -Fix { param($Issue, $Ctx) & $Issue.Data.FixSource $Issue $Ctx { param($x) Set-ObsProp $x 'filters' (Get-SortedObsFilters (@(Get-ObsFilters $x) + (New-ObsFilter 'limiter'))) } }
        }

        if ($filters.Count -gt 1) {
            $order = @($filters | ForEach-Object { $_.name })
            $want = @(Get-SortedObsFilters $filters | ForEach-Object { $_.name })
            if (($order -join "`n") -ne ($want -join "`n")) {
                $issues += New-AudioIssue -Id "obs:filter-order:$($s.Name)" -Priority MEDIUM -Category 'OBS filters' -Target $label `
                    -Title "Filters on $label are in a problematic order" `
                    -RootCause "Current order: $($order -join ' > '). A compressor before noise suppression raises the noise it is then asked to remove, and anything after the limiter can push peaks past it again." `
                    -Repair "Reorder to: $($want -join ' > ').$closedNote" -Improvement 'Less pumping noise and reliable peak protection.' `
                    -Permission $perm -Data $base -AffectsCapture $true `
                    -Fix { param($Issue, $Ctx) & $Issue.Data.FixSource $Issue $Ctx { param($x) Set-ObsProp $x 'filters' (Get-SortedObsFilters (Get-ObsFilters $x)) } }
            }
        }
    }
    $issues
}

function Get-ObsIssues {
    param($Ctx)
    $cfg = Get-ObsActiveConfig
    if (-not $cfg) { Write-Log 'OBS Studio configuration not found; skipping OBS checks.'; return @() }
    $Ctx.Obs = $cfg
    $profile = $null; $collection = $null; $issues = @()
    if ($cfg.ProfilePath) { $profile = Read-IniFile $cfg.ProfilePath }
    if ($cfg.CollectionPath) {
        try { $collection = Read-ObsCollection $cfg.CollectionPath }
        catch {
            $issues += New-AudioIssue -Id 'obs:collection-unreadable' -Priority MEDIUM -Category 'OBS' -Target $cfg.CollectionPath `
                -Title 'The OBS scene collection could not be read' -RootCause "JSON parse failed: $($_.Exception.Message)" -Fix $null `
                -ManualSteps 'Open OBS; it repairs or recreates the file. If it does not, restore one of the .bak files in the same folder.'
        }
    }
    $Ctx.ObsRunning = Test-ObsRunning
    $issues + @(Get-ObsIssuesFromData -ProfilePath $cfg.ProfilePath -Profile $profile -CollectionPath $cfg.CollectionPath -Collection $collection `
            -Endpoints $Ctx.Endpoints -NoisyMic ([bool]$Ctx.NoisyMic) -ObsRunning $Ctx.ObsRunning)
}
