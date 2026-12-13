# Shared plumbing: console output, the issue model, the permission system,
# backups, the change journal and rollback.

$script:PriorityOrder = @{ CRITICAL = 0; HIGH = 1; MEDIUM = 2; LOW = 3 }
$script:PriorityWeight = @{ CRITICAL = 1000; HIGH = 100; MEDIUM = 10; LOW = 1 }
$script:PriorityColor = @{ CRITICAL = 'Red'; HIGH = 'Yellow'; MEDIUM = 'Cyan'; LOW = 'Gray' }

function Test-IsWindowsHost {
    if ($PSVersionTable.PSEdition -eq 'Desktop') { return $true }
    return [bool]$IsWindows
}

function Write-Log {
    param([Parameter(Mandatory)][string]$Message, [string]$Level = 'INFO', $Ctx = $script:Ctx)
    $line = '{0:HH:mm:ss} [{1}] {2}' -f (Get-Date), $Level, $Message
    if ($Ctx -and $Ctx.LogFile) { Add-Content -LiteralPath $Ctx.LogFile -Value $line -Encoding UTF8 }
    if (Test-GuiContext $Ctx) { [void]$Ctx.Sync.Log.Add([pscustomobject]@{ Time = (Get-Date).ToString('HH:mm:ss'); Level = $Level; Text = $Message }) }
    if ($Ctx -and $Ctx.Quiet) { return }
    $color = switch ($Level) { 'ERROR' { 'Red' } 'WARN' { 'Yellow' } 'OK' { 'Green' } 'STEP' { 'Magenta' } default { 'Gray' } }
    Write-Host $line -ForegroundColor $color
}

function Test-GuiContext {
    # True when the engine is driven by the graphical interface (AudioRepairGui.ps1).
    param($Ctx)
    [bool]($Ctx -and $Ctx.PSObject.Properties['Sync'] -and $Ctx.Sync)
}

function Add-GuiEvent {
    # Structured progress for the GUI: one entry per repair step.
    param($Ctx, [string]$Id, [string]$Title, [string]$State, [string]$Note)
    if (Test-GuiContext $Ctx) { [void]$Ctx.Sync.Events.Add([pscustomobject]@{ Id = $Id; Title = $Title; State = $State; Note = $Note; Time = (Get-Date).ToString('HH:mm:ss') }) }
}

function Write-Section {
    param([string]$Title)
    if ($script:Ctx -and $script:Ctx.Quiet) { return }
    Write-Host ''
    Write-Host ('=' * 72) -ForegroundColor DarkCyan
    Write-Host ('  ' + $Title) -ForegroundColor Cyan
    Write-Host ('=' * 72) -ForegroundColor DarkCyan
}

function Read-Choice {
    # Asks a question with single-letter answers. Non-interactive runs return the default.
    param([string]$Prompt, [string[]]$Choices, [string]$Default)
    if (-not $script:Ctx.Interactive) { return $Default }
    while ($true) {
        $answer = Read-Host "$Prompt [$($Choices -join '/')]"
        if ([string]::IsNullOrWhiteSpace($answer)) { return $Default }
        $a = $answer.Trim().Substring(0, 1).ToUpperInvariant()
        if ($Choices -contains $a) { return $a }
        Write-Host "  Please answer one of: $($Choices -join ', ')" -ForegroundColor Yellow
    }
}

# ------------------------------------------------------------------ issues

function New-AudioIssue {
    param(
        [Parameter(Mandatory)][string]$Id,
        [Parameter(Mandatory)][ValidateSet('CRITICAL', 'HIGH', 'MEDIUM', 'LOW')][string]$Priority,
        [Parameter(Mandatory)][string]$Category,
        [Parameter(Mandatory)][string]$Title,
        [string]$Target = '',
        [string]$RootCause = '',
        [string]$Repair = '',
        [string]$Improvement = '',
        [string]$Risks = 'None expected.',
        [string]$Permission = '',
        [bool]$AutoSafe = $true,
        [scriptblock]$Fix = $null,
        [string]$ManualSteps = '',
        [hashtable]$Data = @{},
        [bool]$AffectsCapture = $false,
        [ValidateSet('scan', 'speech', 'playback')][string]$VerifyBy = 'scan',
        [string]$Metric = '',
        [double]$MetricValue = [double]::NaN,
        [ValidateSet('', 'lower', 'higher')][string]$MetricBetter = ''
    )
    [pscustomobject]@{
        Id = $Id; Priority = $Priority; Category = $Category; Title = $Title; Target = $Target
        RootCause = $RootCause; Repair = $Repair; Improvement = $Improvement; Risks = $Risks
        Permission = $Permission; AutoSafe = $AutoSafe; Fix = $Fix; ManualSteps = $ManualSteps
        Data = $Data; AffectsCapture = $AffectsCapture; VerifyBy = $VerifyBy
        Metric = $Metric; MetricValue = $MetricValue; MetricBetter = $MetricBetter
        # filled in while repairing
        Action = 'NotAttempted'; ActionNote = ''; FinalStatus = ''; FinalNote = ''
    }
}

function Sort-Issues {
    param([object[]]$Issues)
    @($Issues | Sort-Object @{ Expression = { $script:PriorityOrder[$_.Priority] } }, Category, Id)
}

function Get-HealthPenalty {
    # One number for "how broken is the system": lower is better.
    param([object[]]$Issues)
    $sum = 0
    foreach ($i in $Issues) { $sum += $script:PriorityWeight[$i.Priority] }
    $sum
}

# ------------------------------------------------------------- permissions

$script:PermissionCatalog = [ordered]@{
    ReadAudioConfig = @{
        Title = 'Read audio configuration'
        Why = 'To scan audio services, devices, drivers, endpoint formats, privacy settings and OBS profiles/scene collections.'
        Enables = 'Read-only access to the registry keys under MMDevices and CapabilityAccessManager, Plug and Play device status, the Windows Audio services and %APPDATA%\obs-studio.'
        Admin = $false
    }
    MicrophoneCapture = @{
        Title = 'Record short microphone test samples'
        Why = 'To measure level, clipping, noise floor, dropouts, loudness (LUFS) and true peak from real signal.'
        Enables = 'Recording 3-6 second clips from each input device. Clips stay in the session folder on this PC and are never uploaded.'
        Admin = $false
    }
    PlaybackTest = @{
        Title = 'Play short test tones'
        Why = 'To verify that every output device accepts and plays audio.'
        Enables = 'A quiet 1 kHz tone (0.4 s, -24 dBFS) on each output device.'
        Admin = $false
    }
    ModifyUserAudioSettings = @{
        Title = 'Change your own audio settings'
        Why = 'To unmute devices, correct input/output levels, allow microphone access for desktop apps (your account) and turn off communication ducking.'
        Enables = 'Writing endpoint volume/mute through Core Audio and values under HKCU only. Every change is journaled and can be rolled back.'
        Admin = $false
    }
    ModifyObsConfig = @{
        Title = 'Change OBS Studio audio configuration'
        Why = 'To fix routing, monitoring loops, missing devices, sample rate, bitrate and the microphone filter chain (noise suppression, compressor, limiter).'
        Enables = 'Editing the active OBS profile (basic.ini) and scene collection (.json) while OBS is closed. The files are copied to the backup first.'
        Admin = $false
    }
    ModifySystemAudioSettings = @{
        Title = 'Change system-wide audio settings'
        Why = 'To repair the startup type of the Windows Audio services, the machine-wide microphone privacy switch and USB power saving that causes dropouts.'
        Enables = 'Set-Service startup type, HKLM CapabilityAccessManager values and the USB selective-suspend power setting.'
        Admin = $true
    }
    RestartAudioServices = @{
        Title = 'Start or restart the Windows Audio services'
        Why = 'Stopped or hung Audiosrv / AudioEndpointBuilder services make every device silent.'
        Enables = 'Start-Service / Restart-Service for Audiosrv and AudioEndpointBuilder. Audio stops for about 2 seconds.'
        Admin = $true
    }
    ResetAudioDevices = @{
        Title = 'Reset audio devices'
        Why = 'A device in an error state (Code 10/43 and similar) often recovers after the driver is restarted.'
        Enables = 'Disable-PnpDevice then Enable-PnpDevice on the failing audio device only. No driver is installed or removed.'
        Admin = $true
    }
    CreateRestorePoint = @{
        Title = 'Create a System Restore point'
        Why = 'A full safety net on top of the per-change backups, before system-level repairs.'
        Enables = 'Checkpoint-Computer. Windows may skip it if another restore point was made in the last 24 hours.'
        Admin = $true
    }
}

function Test-IsAdmin {
    if (-not (Test-IsWindowsHost)) { return $false }
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    ([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-PermissionStore {
    param($Ctx)
    $grants = @{}
    if (Test-Path -LiteralPath $Ctx.PermissionFile) {
        try {
            $raw = Get-Content -LiteralPath $Ctx.PermissionFile -Raw -Encoding UTF8 | ConvertFrom-Json
            foreach ($p in $raw.PSObject.Properties) { $grants[$p.Name] = [datetime]$p.Value }
        } catch { Write-Log "Permission file unreadable, starting fresh: $_" 'WARN' }
    }
    $grants
}

function Save-PermissionStore {
    param($Ctx)
    $out = [ordered]@{}
    foreach ($k in $Ctx.Grants.Keys) { $out[$k] = $Ctx.Grants[$k].ToString('o') }
    $dir = Split-Path -Parent $Ctx.PermissionFile
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    [IO.File]::WriteAllText($Ctx.PermissionFile, ($out | ConvertTo-Json), (New-Object Text.UTF8Encoding($false)))
}

function Test-Permission {
    # True when you approved it (and it has not expired) AND the OS actually grants it
    # (administrator permissions need this process to be elevated).
    param($Ctx, [string]$Key)
    if ([string]::IsNullOrEmpty($Key)) { return $true }
    if (-not $Ctx.Grants.ContainsKey($Key)) { return $false }
    if ($Ctx.Grants[$Key] -lt (Get-Date).AddDays(-$Ctx.PermissionDays)) { return $false }
    if ($script:PermissionCatalog[$Key].Admin -and -not $Ctx.IsAdmin) { return $false }
    $true
}

function Show-PermissionCard {
    param([string]$Key, [int]$Number = 0)
    $p = $script:PermissionCatalog[$Key]
    $head = if ($Number) { "[$Number] $($p.Title)" } else { $p.Title }
    Write-Host ''
    Write-Host "  $head" -ForegroundColor White
    Write-Host "      Why:      $($p.Why)"
    Write-Host "      Enables:  $($p.Enables)"
    $adminText = if ($p.Admin) { 'YES - Windows will show a User Account Control prompt' } else { 'No' }
    Write-Host "      Admin:    $adminText" -ForegroundColor $(if ($p.Admin) { 'Yellow' } else { 'Gray' })
}

function Request-Permissions {
    # Shows every permission that is not yet granted, explains it and waits for your answer.
    # Returns $true if an administrator permission was approved but this process is not elevated.
    param($Ctx, [string[]]$Keys)
    $pending = @($Keys | Where-Object { -not $Ctx.Grants.ContainsKey($_) -or $Ctx.Grants[$_] -lt (Get-Date).AddDays(-$Ctx.PermissionDays) })
    $now = Get-Date
    if ($pending.Count -gt 0) {
        Write-Section 'PERMISSION REQUEST'
        Write-Host '  The audio technician needs the permissions below. Nothing is changed until you answer.'
        $n = 0
        foreach ($k in $pending) { $n++; Show-PermissionCard -Key $k -Number $n }
        Write-Host ''
        if ($Ctx.ApproveAll) {
            Write-Log 'All listed permissions pre-approved with -ApproveAll.' 'OK'
            foreach ($k in $pending) { $Ctx.Grants[$k] = $now }
        } elseif (-not $Ctx.Interactive) {
            Write-Log 'Non-interactive run without -ApproveAll: permissions not granted.' 'WARN'
        } else {
            $c = Read-Choice -Prompt '  Approve (A)ll, choose (I)ndividually, or (N)one?' -Choices @('A', 'I', 'N') -Default 'N'
            if ($c -eq 'A') {
                foreach ($k in $pending) { $Ctx.Grants[$k] = $now }
            } elseif ($c -eq 'I') {
                foreach ($k in $pending) {
                    $one = Read-Choice -Prompt "  Approve '$($script:PermissionCatalog[$k].Title)'?" -Choices @('Y', 'N') -Default 'N'
                    if ($one -eq 'Y') { $Ctx.Grants[$k] = $now }
                }
            }
        }
        Save-PermissionStore -Ctx $Ctx
    }
    foreach ($k in $Keys) {
        $state = if (Test-Permission -Ctx $Ctx -Key $k) { 'granted' } elseif ($Ctx.Grants.ContainsKey($k)) { 'approved, needs elevation' } else { 'not granted' }
        Write-Log ("Permission {0}: {1}" -f $k, $state)
    }
    $needsElevation = @($Keys | Where-Object { $Ctx.Grants.ContainsKey($_) -and $script:PermissionCatalog[$_].Admin }).Count -gt 0
    $needsElevation -and -not $Ctx.IsAdmin
}

function Invoke-Elevation {
    # Relaunches this script through the normal UAC prompt. Windows decides; nothing is bypassed.
    param($Ctx, [string]$ScriptPath, [string[]]$Arguments)
    if (-not $Ctx.Interactive -and -not $Ctx.ApproveAll) { return $false }
    $c = if ($Ctx.ApproveAll) { 'Y' } else { Read-Choice -Prompt '  Administrator permissions were approved. Relaunch with a UAC prompt now? (No = continue without them)' -Choices @('Y', 'N') -Default 'Y' }
    if ($c -ne 'Y') { return $false }
    $exe = (Get-Process -Id $PID).Path
    $argLine = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$ScriptPath`"") + $Arguments + @('-Elevated')
    try {
        Start-Process -FilePath $exe -ArgumentList ($argLine -join ' ') -Verb RunAs | Out-Null
        Write-Log 'Elevated window launched. This window will close; continue in the new one.' 'OK'
        return $true
    } catch {
        Write-Log 'Elevation was declined or failed. Continuing with standard permissions; admin repairs will be reported as UNRESOLVED.' 'WARN'
        return $false
    }
}

# ------------------------------------------------------- backup & journal

function New-Session {
    param([string]$Root, [string]$Mode)
    $id = Get-Date -Format 'yyyyMMdd-HHmmss'
    $dir = Join-Path $Root "sessions\$id"
    New-Item -ItemType Directory -Path (Join-Path $dir 'backup\files') -Force | Out-Null
    New-Item -ItemType Directory -Path (Join-Path $dir 'recordings') -Force | Out-Null
    [pscustomobject]@{ Id = $id; Dir = $dir; Mode = $Mode; JournalFile = (Join-Path $dir 'journal.json') }
}

function Save-Journal {
    param($Ctx)
    $json = ConvertTo-Json -InputObject @($Ctx.Journal) -Depth 10
    [IO.File]::WriteAllText($Ctx.Session.JournalFile, $json, (New-Object Text.UTF8Encoding($false)))
}

function Backup-FileForUndo {
    # Copies a file into the session backup before it is changed; returns the undo record.
    param($Ctx, [string]$Path)
    $n = @($Ctx.Journal).Count + (Get-Random -Maximum 100000)
    $copy = Join-Path (Join-Path (Join-Path $Ctx.Session.Dir 'backup') 'files') ("{0:D6}-{1}" -f $n, (Split-Path -Leaf $Path))
    Copy-Item -LiteralPath $Path -Destination $copy -Force
    @{ Kind = 'file'; Path = $Path; Copy = $copy }
}

function Get-RegistryValueForUndo {
    param([string]$Path, [string]$Name)
    $exists = $false; $value = $null; $kind = 'String'
    if (Test-Path -LiteralPath $Path) {
        $key = Get-Item -LiteralPath $Path
        if ($key.GetValueNames() -contains $Name) {
            $exists = $true
            $value = $key.GetValue($Name, $null, 'DoNotExpandEnvironmentNames')
            $kind = $key.GetValueKind($Name).ToString()
        }
    }
    @{ Kind = 'registry'; Path = $Path; Name = $Name; Existed = $exists; Value = $value; ValueKind = $kind }
}

function Set-RegistryValueJournaled {
    param([string]$Path, [string]$Name, $Value, [string]$Type = 'String')
    $undo = Get-RegistryValueForUndo -Path $Path -Name $Name
    if (-not (Test-Path -LiteralPath $Path)) { New-Item -Path $Path -Force | Out-Null }
    New-ItemProperty -LiteralPath $Path -Name $Name -Value $Value -PropertyType $Type -Force | Out-Null
    $undo
}

function Invoke-Undo {
    param($Record)
    switch ($Record.Kind) {
        'file' { Copy-Item -LiteralPath $Record.Copy -Destination $Record.Path -Force }
        'registry' {
            if ($Record.Existed) { New-ItemProperty -LiteralPath $Record.Path -Name $Record.Name -Value $Record.Value -PropertyType $Record.ValueKind -Force | Out-Null }
            elseif (Test-Path -LiteralPath $Record.Path) { Remove-ItemProperty -LiteralPath $Record.Path -Name $Record.Name -ErrorAction SilentlyContinue }
        }
        'service' {
            Set-Service -Name $Record.Name -StartupType $Record.StartType
            if (-not $Record.WasRunning) { Stop-Service -Name $Record.Name -Force -ErrorAction SilentlyContinue }
        }
        'volume' {
            [AudioRepair.CoreAudio]::SetMute($Record.EndpointId, [bool]$Record.Muted)
            [AudioRepair.CoreAudio]::SetScalar($Record.EndpointId, [double]$Record.Scalar)
        }
        'powercfg' {
            & powercfg.exe /setacvalueindex SCHEME_CURRENT $Record.Subgroup $Record.Setting $Record.Ac | Out-Null
            & powercfg.exe /setdcvalueindex SCHEME_CURRENT $Record.Subgroup $Record.Setting $Record.Dc | Out-Null
            & powercfg.exe /setactive SCHEME_CURRENT | Out-Null
        }
        'multi' { foreach ($r in @($Record.Records)[($Record.Records.Count - 1)..0]) { Invoke-Undo -Record $r } }
        'none' { }
        default { throw "Unknown undo kind '$($Record.Kind)'" }
    }
}

function Invoke-Rollback {
    # Undoes every journaled change of a session, newest first.
    param([string]$SessionDir, [string]$Only = '')
    $file = Join-Path $SessionDir 'journal.json'
    if (-not (Test-Path -LiteralPath $file)) { throw "No journal in $SessionDir" }
    $entries = @(Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json)
    [array]::Reverse($entries)
    $results = @()
    foreach ($e in $entries) {
        if ($e.Reverted) { continue }
        if ($Only -and $e.IssueId -ne $Only) { continue }
        try {
            Invoke-Undo -Record (ConvertTo-Hashtable $e.Undo)
            $e.Reverted = $true
            $results += "Reverted: $($e.Title)"
        } catch { $results += "FAILED to revert $($e.Title): $_" }
    }
    [array]::Reverse($entries)
    [IO.File]::WriteAllText($file, (ConvertTo-Json -InputObject $entries -Depth 10), (New-Object Text.UTF8Encoding($false)))
    $results
}

function ConvertTo-Hashtable {
    # ConvertFrom-Json gives PSCustomObjects; undo records are hashtables.
    param($Object)
    if ($null -eq $Object) { return $null }
    if ($Object -is [hashtable]) { return $Object }
    if ($Object -is [System.Collections.IEnumerable] -and $Object -isnot [string]) { return @($Object | ForEach-Object { ConvertTo-Hashtable $_ }) }
    if ($Object -is [pscustomobject]) {
        $h = @{}
        foreach ($p in $Object.PSObject.Properties) { $h[$p.Name] = ConvertTo-Hashtable $p.Value }
        return $h
    }
    $Object
}

function Write-Utf8NoBom {
    param([string]$Path, [string]$Text)
    [IO.File]::WriteAllText($Path, $Text, (New-Object Text.UTF8Encoding($false)))
}
