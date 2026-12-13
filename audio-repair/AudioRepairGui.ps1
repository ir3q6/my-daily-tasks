<#
.SYNOPSIS
    Audio Repair - graphical program.

.DESCRIPTION
    Starts the audio engine and opens the interface (ui/index.html) in its own
    window (Microsoft Edge app window, or your default browser). The interface
    talks to this process over http://localhost only, protected by a random
    token, so no other program or web page can drive it.

    The engine runs in a background runspace so the window stays responsive and
    shows live progress. Close the window (or this console) to quit.
#>
[CmdletBinding()]
param(
    [int]$Port = 0,
    [string]$Token = '',
    [switch]$NoBrowser,
    [switch]$Elevated,
    [string]$DataRoot = '',
    [string]$Preload = '',          # tests: script dot-sourced after the libraries (simulated PC)
    [switch]$AllowNonWindows,       # tests: run the server off Windows
    [int]$IdleExitSeconds = 180
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $here 'lib\Common.ps1')
if (-not (Test-IsWindowsHost) -and -not $AllowNonWindows) {
    Write-Host 'Audio Repair repairs Windows audio and must run on Windows.' -ForegroundColor Red
    exit 2
}
$libs = 'Native', 'Windows', 'Obs', 'Measure', 'Report', 'Engine', 'Gui'
foreach ($f in $libs) { . (Join-Path $here "lib\$f.ps1") }
if ($Preload) { . $Preload }

if (-not $DataRoot) { $DataRoot = Join-Path $(if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { [IO.Path]::GetTempPath() }) 'AudioRepair' }
New-Item -ItemType Directory -Path $DataRoot -Force | Out-Null
if (-not $Port) {
    $probe = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0); $probe.Start()
    $Port = $probe.LocalEndpoint.Port; $probe.Stop()
}
if (-not $Token) { $tb = New-Object byte[] 16; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($tb); $Token = -join ($tb | ForEach-Object { $_.ToString('x2') }) }
$uiFile = Join-Path (Join-Path $here 'ui') 'index.html'

# ------------------------------------------------------------------ state
$sync = [hashtable]::Synchronized(@{
        Phase = 'idle'; Busy = $false; Mode = $null; Error = $null; Voice = $null
        Log = [Collections.ArrayList]::Synchronized((New-Object Collections.ArrayList))
        Events = [Collections.ArrayList]::Synchronized((New-Object Collections.ArrayList))
        Issues = $null; Result = $null; ScoreBefore = $null; Baseline = $null
    })
$Ctx = [pscustomobject]@{
    ModeName = 'Scan'; Session = $null; LogFile = $null; Interactive = $false; Quiet = $true; ApproveAll = $false; DryRun = $false
    NoVoiceTest = $false; SkipTones = $false; ConfirmPlayback = $false; SkipObs = $false; NoRestorePoint = $false; Elevated = [bool]$Elevated
    IsAdmin = (Test-IsAdmin); PermissionFile = (Join-Path $DataRoot 'permissions.json'); PermissionDays = 30; Grants = @{}
    ScriptPath = $MyInvocation.MyCommand.Path; RelaunchArgs = @(); Journal = @(); BackedUp = $false; Endpoints = @(); DefaultRender = $null; DefaultCapture = $null
    Obs = $null; ObsRunning = $false; Ffmpeg = $null; Inputs = @(); Outputs = @(); Speech = $null; NoisyMic = $false; DropoutsSeen = $false; LastScanIds = @()
    Sync = $sync; GuiApprovals = $null; GuiReviewed = @{}; Current = @(); Tracker = $null; Baseline = $null; PenaltyBefore = 0; ScoreBefore = 100
}
$script:Ctx = $Ctx
$Ctx.Grants = Get-PermissionStore -Ctx $Ctx

# --------------------------------------------------------- engine runspace
$rs = [runspacefactory]::CreateRunspace()
$rs.Open()
$rs.SessionStateProxy.SetVariable('Ctx', $Ctx)
$init = [powershell]::Create(); $init.Runspace = $rs
$loader = "`$ErrorActionPreference='Stop'; `$ProgressPreference='SilentlyContinue'`n" +
((@('Common') + $libs | ForEach-Object { ". '$((Join-Path $here "lib\$_.ps1") -replace "'", "''")'" }) -join "`n") +
$(if ($Preload) { "`n. '$($Preload -replace "'", "''")'" } else { '' }) + "`n`$script:Ctx = `$Ctx"
[void]$init.AddScript($loader).Invoke()
if ($init.HadErrors) { throw "Engine failed to load: $($init.Streams.Error | Select-Object -First 1)" }
$init.Dispose()
$script:Worker = $null

function Start-EngineCommand {
    param([string]$Command)
    $sync.Busy = $true; $sync.Error = $null
    $ps = [powershell]::Create(); $ps.Runspace = $rs
    [void]$ps.AddScript(@"
try { $Command }
catch { `$Ctx.Sync.Error = `$_.Exception.Message; `$Ctx.Sync.Phase = 'error'; Write-Log ("Error: " + `$_.Exception.Message + " " + `$_.ScriptStackTrace) 'ERROR' }
finally { `$Ctx.Sync.Busy = `$false }
"@)
    $script:Worker = @{ PS = $ps; Handle = $ps.BeginInvoke() }
}

# --------------------------------------------------------------- helpers
function Get-StatePayload {
    $perms = foreach ($k in $script:PermissionCatalog.Keys) {
        $p = $script:PermissionCatalog[$k]
        $approved = $Ctx.Grants.ContainsKey($k) -and $Ctx.Grants[$k] -ge (Get-Date).AddDays(-$Ctx.PermissionDays)
        [pscustomobject]@{ Key = $k; Title = $p.Title; Why = $p.Why; Enables = $p.Enables; Admin = $p.Admin; Approved = $approved; Effective = (Test-Permission $Ctx $k) }
    }
    $devices = @()
    try {
        $defR = $null; $defC = $null
        try { $defR = [AudioRepair.CoreAudio]::GetDefaultId(0, 0); $defC = [AudioRepair.CoreAudio]::GetDefaultId(1, 0) } catch { }
        $devices = @(Get-AudioEndpoints | Where-Object { $_.State -eq 1 } | ForEach-Object {
                [pscustomobject]@{ Id = $_.Id; Flow = $_.Flow; Name = $_.Name; SampleRate = $_.SampleRate; Bits = $_.Bits; Channels = $_.Channels
                    Default = ($_.Id -eq "$defR".ToLowerInvariant() -or $_.Id -eq "$defC".ToLowerInvariant()) }
            })
    } catch { }
    $obs = $null
    try { $cfg = Get-ObsActiveConfig; if ($cfg) { $obs = [pscustomobject]@{ Profile = $cfg.ProfilePath; Collection = $cfg.CollectionPath; Running = (Test-ObsRunning) } } } catch { }
    [pscustomobject]@{
        Demo = $false; Computer = $env:COMPUTERNAME; IsAdmin = $Ctx.IsAdmin; Busy = $sync.Busy; Phase = $sync.Phase; Mode = $sync.Mode
        Permissions = @($perms); Devices = $devices; Obs = $obs; Ffmpeg = [bool](Get-FfmpegPath)
        Sessions = @(Get-GuiSessions -DataRoot $DataRoot); Version = '1.0'
    }
}

function Get-ProgressPayload {
    param([int]$LogFrom, [int]$EventFrom)
    $log = @(); $ev = @()
    $lc = $sync.Log.Count; $ec = $sync.Events.Count
    if ($LogFrom -lt $lc) { $log = @($sync.Log.GetRange($LogFrom, $lc - $LogFrom)) }
    if ($EventFrom -lt $ec) { $ev = @($sync.Events.GetRange($EventFrom, $ec - $EventFrom)) }
    [pscustomobject]@{
        Busy = $sync.Busy; Phase = $sync.Phase; Mode = $sync.Mode; Error = $sync.Error; Voice = $sync.Voice
        Log = $log; LogCount = $lc; Events = $ev; EventCount = $ec
        Issues = $sync.Issues; ScoreBefore = $sync.ScoreBefore; Baseline = $sync.Baseline; Result = $sync.Result
    }
}

function Send-Json {
    param($Response, $Object, [int]$Status = 200)
    $json = ConvertTo-Json -InputObject $Object -Depth 10 -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($json)
    $Response.StatusCode = $Status
    $Response.ContentType = 'application/json; charset=utf-8'
    $Response.Headers['Cache-Control'] = 'no-store'
    $Response.OutputStream.Write($bytes, 0, $bytes.Length)
    $Response.Close()
}

function Read-Body {
    param($Request)
    if (-not $Request.HasEntityBody) { return [pscustomobject]@{} }
    $r = New-Object IO.StreamReader($Request.InputStream, [Text.Encoding]::UTF8)
    $t = $r.ReadToEnd(); $r.Close()
    if ([string]::IsNullOrWhiteSpace($t)) { return [pscustomobject]@{} }
    $t | ConvertFrom-Json
}

function Start-NewRun {
    param([string]$Mode, $Body)
    $s = New-Session -Root $DataRoot -Mode $Mode
    $Ctx.ModeName = $Mode; $Ctx.Session = $s; $Ctx.LogFile = Join-Path $s.Dir 'session.log'
    $Ctx.Journal = @(); $Ctx.BackedUp = $false; $Ctx.GuiApprovals = $null; $Ctx.GuiReviewed = @{}
    $Ctx.NoVoiceTest = -not [bool]$Body.voice; $Ctx.SkipTones = -not [bool]$Body.tones; $Ctx.NoRestorePoint = -not [bool]$Body.restorePoint
    $Ctx.Inputs = @(); $Ctx.Outputs = @(); $Ctx.Speech = $null
    $sync.Mode = $Mode; $sync.Phase = 'starting'; $sync.Issues = $null; $sync.Result = $null; $sync.Baseline = $null; $sync.ScoreBefore = $null
    $sync.Log.Clear(); $sync.Events.Clear()
    Start-EngineCommand 'Invoke-GuiStart -Ctx $Ctx'
}

function Open-Browser {
    param([string]$Url)
    $edge = @("${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe", "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe") | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
    if ($edge) { Start-Process -FilePath $edge -ArgumentList "--app=$Url", '--window-size=1320,880' }
    else { Start-Process $Url }
}

# --------------------------------------------------------------- server
$listener = New-Object Net.HttpListener
$listener.Prefixes.Add("http://localhost:$Port/")
$started = $false
for ($try = 0; $try -lt 30 -and -not $started; $try++) {
    try { $listener.Start(); $started = $true } catch { Start-Sleep -Milliseconds 500 }   # elevated hand-off: wait for the old instance
}
if (-not $started) { throw "Could not open http://localhost:$Port/" }

$url = "http://localhost:$Port/#t=$Token"
Write-Host ''
Write-Host '  Audio Repair is running.' -ForegroundColor Cyan
Write-Host "  Window: $url" -ForegroundColor DarkGray
Write-Host '  Keep this console open while you use the program; closing it stops the program.' -ForegroundColor DarkGray
if (-not $NoBrowser) { Open-Browser $url }

$lastHit = Get-Date
$quit = $false
$pending = $listener.GetContextAsync()
while (-not $quit) {
    if (-not $pending.Wait(1000)) {
        if (-not $sync.Busy -and ((Get-Date) - $lastHit).TotalSeconds -gt $IdleExitSeconds) { Write-Host '  Window closed; stopping.'; break }
        continue
    }
    $hc = $pending.Result
    $pending = $listener.GetContextAsync()
    $req = $hc.Request; $res = $hc.Response
    try {
        $path = $req.Url.AbsolutePath
        if ($req.Headers['Host'] -notin @("localhost:$Port", "127.0.0.1:$Port")) { $res.StatusCode = 403; $res.Close(); continue }
        if ($path -eq '/' -or $path -eq '/index.html') {
            $bytes = [IO.File]::ReadAllBytes($uiFile)
            $res.ContentType = 'text/html; charset=utf-8'; $res.Headers['Cache-Control'] = 'no-store'
            $res.OutputStream.Write($bytes, 0, $bytes.Length); $res.Close(); continue
        }
        if (-not $path.StartsWith('/api/')) { $res.StatusCode = 404; $res.Close(); continue }
        if ($req.Headers['X-Token'] -ne $Token) { Send-Json $res @{ error = 'forbidden' } 403; continue }
        $lastHit = Get-Date
        $body = if ($req.HttpMethod -eq 'POST') { Read-Body $req } else { $null }
        switch ($path) {
            '/api/state' { Send-Json $res (Get-StatePayload) }
            '/api/progress' {
                $lf = [int]("0" + $req.QueryString['log']); $ef = [int]("0" + $req.QueryString['ev'])
                Send-Json $res (Get-ProgressPayload -LogFrom $lf -EventFrom $ef)
            }
            '/api/permissions' {
                $now = Get-Date
                foreach ($k in @($body.grant)) { if ($k -and $script:PermissionCatalog.Contains($k)) { $Ctx.Grants[$k] = $now } }
                foreach ($k in @($body.revoke)) { if ($k) { $Ctx.Grants.Remove($k) } }
                Save-PermissionStore -Ctx $Ctx
                Send-Json $res (Get-StatePayload)
            }
            '/api/elevate' {
                if ($Ctx.IsAdmin) { Send-Json $res @{ ok = $true; already = $true }; break }
                try {
                    $exe = (Get-Process -Id $PID).Path
                    $a = "-NoProfile -ExecutionPolicy Bypass -File `"$($MyInvocation.MyCommand.Path)`" -Port $Port -Token $Token -NoBrowser -Elevated"
                    if ($PSBoundParameters.ContainsKey('DataRoot')) { $a += " -DataRoot `"$DataRoot`"" }
                    Start-Process -FilePath $exe -ArgumentList $a -Verb RunAs | Out-Null
                    Send-Json $res @{ ok = $true }
                    $quit = $true
                } catch { Send-Json $res @{ ok = $false; error = 'Elevation was declined.' } }
            }
            '/api/start' {
                if ($sync.Busy) { Send-Json $res @{ error = 'busy' } 409; break }
                $mode = if ($body.mode -in 'Auto', 'Manual', 'Scan') { $body.mode } else { 'Scan' }
                Start-NewRun -Mode $mode -Body $body
                Send-Json $res @{ ok = $true; session = $Ctx.Session.Id }
            }
            '/api/apply' {
                if ($sync.Busy -or $sync.Phase -ne 'review') { Send-Json $res @{ error = 'not waiting for review' } 409; break }
                $Ctx.GuiApprovals = @{}
                $rs.SessionStateProxy.SetVariable('GuiApprove', [string[]]@($body.approve))
                Start-EngineCommand 'Invoke-GuiRepair -Ctx $Ctx -Approve $GuiApprove'
                Send-Json $res @{ ok = $true }
            }
            '/api/rollback' {
                if ($sync.Busy) { Send-Json $res @{ error = 'busy' } 409; break }
                $dir = Join-Path (Join-Path $DataRoot 'sessions') ([IO.Path]::GetFileName([string]$body.session))
                try { $lines = @(Invoke-Rollback -SessionDir $dir -Only ([string]$body.issue)); Send-Json $res @{ ok = $true; lines = $lines; state = (Get-StatePayload) } }
                catch { Send-Json $res @{ ok = $false; error = $_.Exception.Message } }
            }
            '/api/open' {
                $dir = if ($body.session) { Join-Path (Join-Path $DataRoot 'sessions') ([IO.Path]::GetFileName([string]$body.session)) } else { $DataRoot }
                switch ([string]$body.what) {
                    'report' { $f = Join-Path $dir 'repair-report.md'; if (Test-Path $f) { Start-Process notepad.exe $f } }
                    'backup' { Start-Process explorer.exe (Join-Path $dir 'backup') }
                    default { Start-Process explorer.exe $dir }
                }
                Send-Json $res @{ ok = $true }
            }
            '/api/quit' { Send-Json $res @{ ok = $true }; $quit = $true }
            default { Send-Json $res @{ error = 'unknown' } 404 }
        }
    } catch {
        try { Send-Json $res @{ error = $_.Exception.Message } 500 } catch { }
    }
}
$listener.Stop()
if ($script:Worker) { try { $script:Worker.PS.Stop() } catch { } }
$rs.Close()
