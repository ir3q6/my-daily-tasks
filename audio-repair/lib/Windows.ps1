# Windows checks: audio services, devices and drivers, endpoints (state, format,
# default, mute, level), microphone privacy, communications ducking, USB power.

$script:MMDevicesRoot = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio'
$script:PKeyName = '{a45c254e-df1c-4efd-8020-67d146a850e0},2'
$script:PKeyAdapter = '{b3f8fa53-0004-438e-9003-51a46e139bfc},6'
$script:PKeyFormat = '{f19f064d-082c-4e27-bc73-6882a1bb8e4c},0'

function ConvertFrom-DeviceFormatBlob {
    # PKEY_AudioEngine_DeviceFormat: 8-byte PROPVARIANT header, then WAVEFORMATEX(TENSIBLE).
    param([byte[]]$Blob)
    if (-not $Blob -or $Blob.Length -lt 24) { return $null }
    [pscustomobject]@{
        Channels = [BitConverter]::ToUInt16($Blob, 10)
        SampleRate = [BitConverter]::ToUInt32($Blob, 12)
        Bits = [BitConverter]::ToUInt16($Blob, 22)
    }
}

function Get-AudioEndpoints {
    $list = @()
    foreach ($flow in 'Render', 'Capture') {
        $root = Join-Path $script:MMDevicesRoot $flow
        if (-not (Test-Path -LiteralPath $root)) { continue }
        foreach ($k in Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue) {
            $state = [int](Get-ItemProperty -LiteralPath $k.PSPath -Name DeviceState -ErrorAction SilentlyContinue).DeviceState
            $props = Get-ItemProperty -LiteralPath (Join-Path $k.PSPath 'Properties') -ErrorAction SilentlyContinue
            $fmt = if ($props) { ConvertFrom-DeviceFormatBlob $props.$($script:PKeyFormat) } else { $null }
            $prefix = if ($flow -eq 'Render') { '{0.0.0.00000000}' } else { '{0.0.1.00000000}' }
            $name = if ($props) { "$($props.$($script:PKeyName)) ($($props.$($script:PKeyAdapter)))" } else { $k.PSChildName }
            $list += [pscustomobject]@{
                Id = "$prefix.$($k.PSChildName)".ToLowerInvariant(); Flow = $flow; State = ($state -band 0xF); Name = $name
                SampleRate = if ($fmt) { $fmt.SampleRate } else { $null }; Bits = if ($fmt) { $fmt.Bits } else { $null }; Channels = if ($fmt) { $fmt.Channels } else { $null }
            }
        }
    }
    $list
}

function Get-ServiceIssues {
    $issues = @()
    foreach ($name in 'AudioEndpointBuilder', 'Audiosrv') {
        $svc = Get-Service -Name $name -ErrorAction SilentlyContinue
        if (-not $svc) {
            $issues += New-AudioIssue -Id "svc:${name}:missing" -Priority CRITICAL -Category 'Windows services' -Target $name `
                -Title "Service $name is missing" -RootCause 'A core Windows audio service is not registered; Windows cannot play or record anything.' `
                -ManualSteps 'Run "sfc /scannow" and "DISM /Online /Cleanup-Image /RestoreHealth" from an administrator prompt, then reboot.'
            continue
        }
        if ($svc.StartType -ne 'Automatic') {
            $issues += New-AudioIssue -Id "svc:${name}:starttype" -Priority HIGH -Category 'Windows services' -Target $name `
                -Title "$name starts as '$($svc.StartType)' instead of Automatic" `
                -RootCause 'After the next reboot audio will be unavailable until something starts the service by hand.' `
                -Repair "Set $name to start automatically." -Improvement 'Audio works after every reboot.' `
                -Permission 'ModifySystemAudioSettings' -Data @{ Name = $name } `
                -Fix { param($Issue, $Ctx)
                    $s = Get-Service -Name $Issue.Data.Name
                    $undo = @{ Kind = 'service'; Name = $s.Name; StartType = $s.StartType.ToString(); WasRunning = ($s.Status -eq 'Running') }
                    Set-Service -Name $Issue.Data.Name -StartupType Automatic; $undo }
        }
        if ($svc.Status -ne 'Running') {
            $issues += New-AudioIssue -Id "svc:${name}:stopped" -Priority CRITICAL -Category 'Windows services' -Target $name `
                -Title "$name is $($svc.Status)" -RootCause 'With this service stopped, every audio device is silent and apps report "no audio device".' `
                -Repair "Start $name (and its dependants)." -Improvement 'Audio playback and recording return.' -Risks 'None; audio is already down.' `
                -Permission 'RestartAudioServices' -Data @{ Name = $name } -AffectsCapture $true `
                -Fix { param($Issue, $Ctx) Start-Service -Name $Issue.Data.Name; if ($Issue.Data.Name -eq 'AudioEndpointBuilder') { Start-Service Audiosrv -ErrorAction SilentlyContinue }; @{ Kind = 'none' } }
        }
    }
    $issues
}

$script:CmErrorText = @{
    1 = 'device is not configured correctly'; 3 = 'driver may be corrupted or low on memory'; 10 = 'device cannot start'
    12 = 'not enough free resources'; 14 = 'needs a restart'; 18 = 'drivers need to be reinstalled'; 19 = 'registry configuration is damaged'
    21 = 'Windows is removing the device'; 22 = 'device is disabled'; 24 = 'device is not present or not working'
    28 = 'drivers are not installed'; 31 = 'driver could not be loaded'; 37 = 'driver returned a failure'
    39 = 'driver is corrupted or missing'; 43 = 'Windows stopped the device because it reported problems'
    45 = 'device is not connected'; 52 = 'driver signature could not be verified'
}

function Get-DeviceIssues {
    $issues = @()
    $devs = @(Get-CimInstance -ClassName Win32_PnPEntity -Filter "PNPClass='MEDIA' OR PNPClass='AudioEndpoint' OR PNPClass='AudioProcessingObject'" -ErrorAction SilentlyContinue)
    foreach ($d in $devs) {
        $code = [int]$d.ConfigManagerErrorCode
        if ($code -eq 0 -or $code -eq 45) { continue } # 45 = unplugged, which is normal
        $text = if ($script:CmErrorText.ContainsKey($code)) { $script:CmErrorText[$code] } else { "Device Manager error code $code" }
        $isController = $d.PNPClass -eq 'MEDIA'
        if ($code -eq 22) {
            $issues += New-AudioIssue -Id "dev:disabled:$($d.PNPDeviceID)" -Priority $(if ($isController) { 'HIGH' } else { 'LOW' }) -Category 'Devices & drivers' -Target $d.Name `
                -Title "$($d.Name) is disabled in Device Manager" -RootCause 'The device was disabled, so none of its inputs or outputs exist for Windows or OBS.' `
                -Repair 'Enable the device.' -Improvement 'Its inputs and outputs become available.' -Risks 'If you disabled it on purpose (for example an unused monitor speaker), reject this.' `
                -Permission 'ResetAudioDevices' -AutoSafe $false -Data @{ InstanceId = $d.PNPDeviceID } `
                -Fix { param($Issue, $Ctx) Enable-PnpDevice -InstanceId $Issue.Data.InstanceId -Confirm:$false; @{ Kind = 'none' } }
            continue
        }
        $fixable = $code -in 10, 14, 24, 31, 37, 43
        $manual = switch ($code) {
            28 { 'Install the driver from the PC or motherboard maker (or Windows Update > Optional updates).' }
            { $_ -in 18, 39 } { 'Device Manager > right-click the device > Uninstall device (keep the driver), then Action > Scan for hardware changes. If it persists, reinstall the maker''s driver.' }
            52 { 'Install a signed driver from the device maker.' }
            default { 'Device Manager > right-click > Properties > Driver > Roll Back Driver if the problem started after an update; otherwise reinstall the maker''s driver.' }
        }
        $issues += New-AudioIssue -Id "dev:error:$($d.PNPDeviceID)" -Priority CRITICAL -Category 'Devices & drivers' -Target $d.Name `
            -Title "$($d.Name): $text (code $code)" -RootCause "Windows reports Device Manager code $code ($text). The device produces no audio in this state." `
            -Repair $(if ($fixable) { 'Restart the device driver (disable, then enable the device).' } else { 'Needs a driver action that this tool does not perform automatically.' }) `
            -Improvement 'Device returns to a working state.' -Risks 'Audio on this device stops for a few seconds.' `
            -Permission $(if ($fixable) { 'ResetAudioDevices' } else { '' }) -ManualSteps $manual -AffectsCapture $true -Data @{ InstanceId = $d.PNPDeviceID } `
            -Fix $(if ($fixable) { { param($Issue, $Ctx) Disable-PnpDevice -InstanceId $Issue.Data.InstanceId -Confirm:$false; Start-Sleep -Seconds 2; Enable-PnpDevice -InstanceId $Issue.Data.InstanceId -Confirm:$false; Start-Sleep -Seconds 3; @{ Kind = 'none' } } } else { $null })
    }
    $issues
}

function Get-EndpointIssues {
    param($Ctx)
    $issues = @()
    $eps = @($Ctx.Endpoints)
    foreach ($flow in 'Render', 'Capture') {
        $word = if ($flow -eq 'Render') { 'output (speakers/headphones)' } else { 'input (microphone)' }
        $activeEps = @($eps | Where-Object { $_.Flow -eq $flow -and $_.State -eq 1 })
        if ($activeEps.Count -eq 0) {
            $disabled = @($eps | Where-Object { $_.Flow -eq $flow -and $_.State -eq 2 })
            $hint = if ($disabled.Count) { "These $word devices are disabled in Sound settings: $(($disabled | ForEach-Object { $_.Name }) -join '; '). Enable one in Settings > System > Sound > All sound devices." } else { 'Check the cable/USB connection and that the device driver is installed.' }
            $issues += New-AudioIssue -Id "ep:none:$flow" -Priority CRITICAL -Category 'Devices & drivers' -Target $flow `
                -Title "No working $word device" -RootCause 'Windows has no active endpoint of this type, so nothing can play or record.' -ManualSteps $hint
            continue
        }
        $flowIdx = if ($flow -eq 'Render') { 0 } else { 1 }
        $defId = $null
        try { $defId = [AudioRepair.CoreAudio]::GetDefaultId($flowIdx, 0) } catch { Write-Log "Default $flow lookup failed: $_" 'WARN' }
        if (-not $defId) {
            $issues += New-AudioIssue -Id "ep:nodefault:$flow" -Priority HIGH -Category 'Devices & drivers' -Target $flow `
                -Title "No default $word device is set" -RootCause 'Apps that use the default device (most of them) have nowhere to send or take audio.' `
                -ManualSteps 'Open Settings > System > Sound and choose the device under Output / Input. (Windows offers no supported API to set it automatically.)'
            continue
        }
        if ($flow -eq 'Render') { $Ctx.DefaultRender = $defId.ToLowerInvariant() } else { $Ctx.DefaultCapture = $defId.ToLowerInvariant() }
        $vol = $null
        try { $vol = [AudioRepair.CoreAudio]::Get($defId) } catch { Write-Log "Volume read failed for $defId : $_" 'WARN'; continue }
        $ep = $eps | Where-Object { $_.Id -eq $defId.ToLowerInvariant() } | Select-Object -First 1
        $name = if ($ep) { $ep.Name } else { $defId }
        $volUndo = { param($id) $v = [AudioRepair.CoreAudio]::Get($id); @{ Kind = 'volume'; EndpointId = $id; Muted = $v.Muted; Scalar = $v.Scalar } }
        if ($vol.Muted) {
            $issues += New-AudioIssue -Id "ep:muted:$flow" -Priority HIGH -Category 'Levels' -Target $name `
                -Title "Default $word '$name' is muted in Windows" -RootCause 'The endpoint mute switch is on, so it is silent for every app.' `
                -Repair 'Unmute it.' -Improvement 'Audio is heard/recorded again.' -Permission 'ModifyUserAudioSettings' -AffectsCapture ($flow -eq 'Capture') `
                -Data @{ Id = $defId; Undo = $volUndo } `
                -Fix { param($Issue, $Ctx) $u = & $Issue.Data.Undo $Issue.Data.Id; [AudioRepair.CoreAudio]::SetMute($Issue.Data.Id, $false); $u }
        }
        $min = if ($flow -eq 'Render') { 0.05 } else { 0.10 }
        $target = if ($flow -eq 'Render') { 0.5 } else { 0.75 }
        if ($vol.Scalar -lt $min) {
            $pct = [math]::Round($vol.Scalar * 100)
            $issues += New-AudioIssue -Id "ep:level:$flow" -Priority HIGH -Category 'Levels' -Target $name `
                -Title "Default $word '$name' level is $pct%" -RootCause 'The Windows level is so low that the signal is inaudible or buried in noise.' `
                -Repair "Set the level to $([math]::Round($target * 100))%." -Improvement 'Usable level restored.' -Risks 'Output may be louder than you are used to.' `
                -Permission 'ModifyUserAudioSettings' -AffectsCapture ($flow -eq 'Capture') -Data @{ Id = $defId; Target = $target; Undo = $volUndo } `
                -Fix { param($Issue, $Ctx) $u = & $Issue.Data.Undo $Issue.Data.Id; [AudioRepair.CoreAudio]::SetScalar($Issue.Data.Id, $Issue.Data.Target); $u }
        }
    }

    # Sample-rate mismatch between the default devices.
    $r = $eps | Where-Object { $_.Id -eq $Ctx.DefaultRender } | Select-Object -First 1
    $c = $eps | Where-Object { $_.Id -eq $Ctx.DefaultCapture } | Select-Object -First 1
    if ($r -and $c -and $r.SampleRate -and $c.SampleRate -and $r.SampleRate -ne $c.SampleRate) {
        $issues += New-AudioIssue -Id 'ep:rate-mismatch' -Priority MEDIUM -Category 'Formats' -Target "$($c.Name) / $($r.Name)" `
            -Title "Microphone runs at $($c.SampleRate) Hz but output at $($r.SampleRate) Hz" `
            -RootCause 'Mixed rates force resampling in Windows and OBS; on some USB devices this causes crackle or slow drift.' `
            -ManualSteps 'Control Panel > Sound > (each device) > Properties > Advanced: choose 48000 Hz for both. (Windows has no supported API to change it automatically.)'
    }
    $issues
}

function Get-PrivacyIssues {
    $issues = @()
    $hkcu = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone'
    $hklm = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone'
    $checks = @(
        @{ Path = $hklm; Name = 'Value'; Perm = 'ModifySystemAudioSettings'; What = 'Microphone access is turned off for this whole PC' },
        @{ Path = $hkcu; Name = 'Value'; Perm = 'ModifyUserAudioSettings'; What = 'Microphone access is turned off for your account' },
        @{ Path = "$hkcu\NonPackaged"; Name = 'Value'; Perm = 'ModifyUserAudioSettings'; What = 'Desktop apps (OBS, Discord, games) are not allowed to use the microphone' }
    )
    foreach ($c in $checks) {
        $v = (Get-ItemProperty -LiteralPath $c.Path -Name $c.Name -ErrorAction SilentlyContinue).$($c.Name)
        if ($v -eq 'Deny') {
            $issues += New-AudioIssue -Id "privacy:$($c.Path)" -Priority CRITICAL -Category 'Privacy' -Target 'Microphone privacy' `
                -Title $c.What -RootCause 'Windows privacy settings hand affected apps pure digital silence instead of the microphone signal.' `
                -Repair 'Allow microphone access (Settings > Privacy & security > Microphone).' -Improvement 'Apps receive the real microphone signal.' `
                -Risks 'Apps you allow can record when they run; per-app switches still apply.' -Permission $c.Perm -AffectsCapture $true `
                -Data @{ Path = $c.Path; Name = $c.Name } `
                -Fix { param($Issue, $Ctx) Set-RegistryValueJournaled -Path $Issue.Data.Path -Name $Issue.Data.Name -Value 'Allow' -Type String }
        }
    }
    $issues
}

function Get-DuckingIssues {
    $path = 'HKCU:\Software\Microsoft\Multimedia\Audio'
    $v = (Get-ItemProperty -LiteralPath $path -Name UserDuckingPreference -ErrorAction SilentlyContinue).UserDuckingPreference
    if ($v -eq 3) { return @() }
    $now = switch ($v) { 0 { 'mute all other sounds' } 1 { 'reduce other sounds by 80%' } 2 { 'reduce other sounds by 50%' } default { 'reduce other sounds by 80% (Windows default)' } }
    @(New-AudioIssue -Id 'win:ducking' -Priority MEDIUM -Category 'Levels' -Target 'Communications activity' `
            -Title "Windows ducks other audio during calls ($now)" `
            -RootCause 'When Discord, Teams or any voice app opens the microphone, Windows lowers every other sound: game/music level in your stream suddenly drops.' `
            -Repair "Set Sound > Communications to 'Do nothing'." -Improvement 'Consistent desktop audio level while you talk.' `
            -Permission 'ModifyUserAudioSettings' `
            -Fix { param($Issue, $Ctx) Set-RegistryValueJournaled -Path 'HKCU:\Software\Microsoft\Multimedia\Audio' -Name 'UserDuckingPreference' -Value 3 -Type DWord })
}

$script:UsbSuspendSub = '2a737441-1930-4402-8d77-b2bebba308a3'
$script:UsbSuspendSetting = '48e6b7a6-50f5-4782-a5d4-53bb8f07e226'

function Get-UsbSuspendIssue {
    # Only reported when dropouts were measured and a USB audio device is present.
    param($Ctx)
    if (-not $Ctx.DropoutsSeen) { return @() }
    $usb = @(Get-CimInstance Win32_PnPEntity -Filter "PNPClass='MEDIA'" -ErrorAction SilentlyContinue | Where-Object { $_.PNPDeviceID -like 'USB*' })
    if ($usb.Count -eq 0) { return @() }
    $q = (& powercfg.exe /q SCHEME_CURRENT $script:UsbSuspendSub $script:UsbSuspendSetting 2>$null) -join "`n"
    $hex = [regex]::Matches($q, '0x[0-9a-fA-F]{8}') | ForEach-Object { $_.Value }
    if ($hex.Count -lt 2) { return @() }
    $ac = [Convert]::ToInt32($hex[-2], 16); $dc = [Convert]::ToInt32($hex[-1], 16)
    if ($ac -eq 0 -and $dc -eq 0) { return @() }
    @(New-AudioIssue -Id 'power:usb-suspend' -Priority HIGH -Category 'Dropouts' -Target ($usb.Name -join ', ') `
            -Title 'USB selective suspend is on while a USB audio device drops out' `
            -RootCause 'Windows may power down the USB port between bursts of activity; USB microphones and interfaces then lose samples (clicks, gaps).' `
            -Repair 'Disable USB selective suspend in the current power plan.' -Improvement 'Fewer or no dropouts on USB audio.' -Risks 'Slightly higher idle power use on laptops.' `
            -Permission 'ModifySystemAudioSettings' -AffectsCapture $true -Data @{ Ac = $ac; Dc = $dc } `
            -Fix { param($Issue, $Ctx)
                & powercfg.exe /setacvalueindex SCHEME_CURRENT $script:UsbSuspendSub $script:UsbSuspendSetting 0 | Out-Null
                & powercfg.exe /setdcvalueindex SCHEME_CURRENT $script:UsbSuspendSub $script:UsbSuspendSetting 0 | Out-Null
                & powercfg.exe /setactive SCHEME_CURRENT | Out-Null
                @{ Kind = 'powercfg'; Subgroup = $script:UsbSuspendSub; Setting = $script:UsbSuspendSetting; Ac = $Issue.Data.Ac; Dc = $Issue.Data.Dc } })
}
