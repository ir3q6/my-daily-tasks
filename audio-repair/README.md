# Audio Repair: an automatic audio technician for Windows and OBS

`AudioRepair.ps1` scans your Windows audio system and OBS Studio, measures the real
signal, repairs what can safely be repaired, re-tests after every repair, rolls back
anything that makes audio worse, and writes a report.

```
REQUEST PERMISSIONS → SCAN → DIAGNOSE → BACK UP → REPAIR (critical first)
   → RE-TEST AFTER EACH REPAIR (auto-revert on regression) → FINAL VERIFICATION → REPORT
```

Requirements: Windows 10 or 11, the built-in Windows PowerShell 5.1 (or PowerShell 7).
Nothing to install. If `ffmpeg` is on your PATH, loudness and true peak are also
measured with ffmpeg's EBU R128 meter; without it, the tool's own BS.1770 meter is used.

## Run it: the program window

Copy the `audio-repair` folder to your PC and double-click **`Audio Repair.cmd`**. The program opens in its own window (Microsoft
Edge app mode, no tabs or address bar); a minimized console runs the engine behind it.

- **Home:** health score, the three modes (automatic, manual review, scan only) with
  voice test / tones / restore point switches, your devices, OBS and system status.
- **Scan & repair:** permission request, a step tracker, a live timeline of each repair
  (repairing → verified, or reverted on regression), the live log, and a countdown when
  it is time to speak for the voice test.
- **Manual review:** every issue as a card (root cause, repair, expected improvement,
  risks, priority, permission) with an approve switch. Apply runs only what you approved.
- **Results:** fixed / partially fixed / unresolved with next steps, before and after
  measurements (bullet chart or table), the report and the backup folder.
- **Rollback:** every change of every session, undone one at a time or all at once.
- **Permissions:** approve or revoke each permission; "Run as administrator" relaunches the
  program through the normal Windows UAC prompt.
- **Themes:** Midnight, Light, Studio, Emerald, Sunset, or follow Windows, plus a larger
  text size. The choice is remembered.

The window only talks to `http://localhost` with a random per-launch token, so other
programs and web pages cannot drive it. Options: `-Port`, `-NoBrowser` (print the URL
instead), `-DataRoot`.

Opening `ui/index.html` directly in any browser (phone included) runs the same interface
in **demo mode** on a simulated PC, so you can try every screen without touching anything.

## The console version

Double-click `Run-AudioRepair.cmd` for the text-mode version, or in PowerShell:

```powershell
cd path\to\audio-repair
Unblock-File -Path .\AudioRepair.ps1, .\lib\*.ps1   # only needed for downloaded files
.\AudioRepair.ps1                  # menu
.\AudioRepair.ps1 -Mode Auto       # Mode A: full automatic diagnostics & repair
.\AudioRepair.ps1 -Mode Manual     # Mode B: approve or reject each repair
.\AudioRepair.ps1 -Mode Scan       # diagnose and measure only, no changes
.\AudioRepair.ps1 -Mode Auto -DryRun   # show what Mode A would do
.\AudioRepair.ps1 -Mode Rollback   # undo every change of the last session
```

Close OBS before a repair run. OBS rewrites its settings when it exits, so it
would overwrite the repairs. The tool asks you to close it if it is open.

| Option | Effect |
|---|---|
| `-ApproveAll` | Pre-approves every permission request. Windows still shows its UAC prompt. |
| `-NoVoiceTest` | Skips the two "speak for 6 seconds" tests (baseline and final). |
| `-SkipTones` | Does not play test tones on the outputs. |
| `-ConfirmPlayback` | Asks whether you heard the tone. This catches a wrong default output. |
| `-SkipObs`, `-NoRestorePoint` | Skips the OBS checks / the System Restore point. |
| `-PermissionDays 30` | How long your approvals stay valid before you are asked again. |
| `-ResetPermissions` | Forgets every approval. |
| `-Mode Rollback -Session <id> [-OnlyIssue <id>]` | Undoes a specific session, or one repair in it. |

## The two modes

**Mode A, Auto.** Repairs every issue that has a safe automatic fix, most severe first.
After each repair it re-scans, and re-records the microphone when the repair touched
capture. If the repair fixed nothing, it says so. If the repair made anything worse
(a new problem, the mic going silent, more dropouts, a noise floor more than 6 dB
higher), it reverts that repair at once. Some repairs could undo a deliberate choice:
enabling a disabled device, muting a duplicate source, or turning off headphone
monitoring of the mic. Mode A lists those for review and does not apply them.

**Mode B, Manual.** Shows a card for each issue: detected problem, root cause,
recommended repair, expected improvement, risks and priority. You answer
**A**pprove, **R**eject, **S**kip the rest, or **Q**uit. Approved repairs go through
the same verify-and-revert steps as Mode A.

**Priority.** CRITICAL means audio failure or no device. HIGH means noise, clipping,
broken routing or a muted mic. MEDIUM means configuration, latency or uneven levels.
LOW means polish. The tool always works on the most severe open issue, including new
ones that a repair uncovers. LOW items are deferred while any CRITICAL or HIGH issue
is still open.

## Permissions

Before anything happens the tool shows each permission: why it is needed, what it
enables, and whether it needs administrator rights. Nothing proceeds without your
answer. Approvals are stored in `%LOCALAPPDATA%\AudioRepair\permissions.json`, so you
are not asked again while they are valid. An approval only counts when Windows really
grants it: administrator permissions also need an elevated process. The tool never
bypasses UAC. When you approve an administrator permission, it relaunches itself
through the normal UAC prompt. If you decline the prompt, it carries on without admin
rights, and the repairs that need them are reported as UNRESOLVED.

| Permission | Admin | Used for |
|---|---|---|
| Read audio configuration | no | Services, devices, endpoints, privacy, OBS files |
| Record microphone test samples | no | Level, clipping, noise floor, dropouts, LUFS, true peak (recordings stay on your PC) |
| Play test tones | no | Checking every output device |
| Change your own audio settings | no | Mute/level of endpoints, your mic privacy switch, communications ducking |
| Change OBS configuration | no | Routing, monitoring, devices, sample rate, bitrate, mic filter chain |
| Change system-wide audio settings | yes | Audio service start type, machine-wide mic privacy, USB selective suspend |
| Start/restart Windows Audio services | yes | Audiosrv / AudioEndpointBuilder |
| Reset audio devices | yes | Disable + enable a device in an error state (code 10/43 and similar) |
| Create a System Restore point | yes | Extra safety net before system-level repairs |

## What it checks and repairs

| Area | Detects | Automatic repair |
|---|---|---|
| Services | Audiosrv / AudioEndpointBuilder stopped, missing or not set to Automatic | Start them; set Automatic |
| Devices & drivers | Device Manager error codes, disabled devices, no input/output at all | Restart the device driver (codes 10, 14, 24, 31, 37, 43); enable a device (Manual mode) |
| Endpoints | Default input/output muted or at almost 0%, no default device, mic/speaker sample-rate mismatch | Unmute; set a usable level |
| Privacy | Microphone blocked for the PC, your account, or desktop apps such as OBS | Allow access |
| Levels | Clipping voice (true peak ≥ -0.5 dBTP), very quiet voice, communications ducking | Lower/raise the Windows input level by the measured amount; turn ducking off |
| Signal tests | Digital silence, dropouts, DC offset, high noise floor, devices that fail to open or play | USB selective suspend off when USB audio drops out |
| OBS routing | Source bound to a missing device, same device captured twice, no audio track, desktop-audio monitoring loop, mic monitoring | Re-point to the default device, assign track 1, monitoring off; mute a duplicate (Manual mode) |
| OBS filters | No noise suppression, compressor or limiter on the mic; +12 dB or more of gain; wrong filter order | Adds RNNoise, a 4:1 compressor and a -1.5 dB limiter in the right order; reduces gain to +6 dB |
| OBS output | OBS sample rate differs from the devices; audio bitrate under 128 kbps | Set the device rate; 160 kbps |

**Not repaired automatically.** These are reported with exact manual steps. Windows
offers no supported, documented way to change them, or they need hardware or driver
installs:

- choosing the default device
- changing a device's sample format
- installing or rolling back drivers
- turning off exclusive mode
- Microphone Boost
- cables and hardware mute buttons

## Backups and rollback

Before the first change, the tool saves the following to
`%LOCALAPPDATA%\AudioRepair\sessions\<id>\backup`:

- registry exports of the audio and microphone-privacy keys and of all endpoint settings
- service states, endpoint levels and mute states
- audio driver versions (for a manual roll back in Device Manager)
- copies of the OBS profiles and scene collections

With permission, it also requests a System Restore point.

Every change goes into `journal.json` with the information needed to undo it.
`-Mode Rollback` replays the journal backwards, either for a whole session or for
one issue with `-OnlyIssue`. Undoing service or system changes needs an elevated
PowerShell.

## Report

Each session writes `repair-report.md` and `repair-report.json`. They contain:

- **FIXED**, **PARTIALLY FIXED** or **UNRESOLVED** for every detected problem, with the reason and what to do next
- baseline vs final measurements: peak, true peak, noise floor, voice level, LUFS, clipping, dropouts
- the result of every output-device test
- a health score before and after
- the change journal

## Tests

The DSP, OBS analysis and repairs, backup/rollback, regression detection, statuses
and report run on any OS with PowerShell 7:

```
pwsh -NoProfile -File tests/Run-Tests.ps1         # 58 unit checks
pwsh -NoProfile -File tests/Simulate-Engine.ps1   # end-to-end Auto run against a simulated PC
```

The loudness meter is checked against the BS.1770 reference: a full-scale 997 Hz
sine reads -3.01 LUFS at 44.1 and 48 kHz.
