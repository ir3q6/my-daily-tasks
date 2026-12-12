# Human-like automated taps on iPhone, within iOS's rules

This guide shows how to make an iPhone tap automatically, with control over speed, tap count, timing randomness, and position spread. It needs no jailbreak, no sideloaded "auto-clicker" and no private APIs. Everything here uses features Apple ships: Accessibility features on the phone, or Apple's own UI-testing framework (XCUITest) driven from a Mac.

| Folder / file | What it is |
|---|---|
| `README.md` | This guide |
| `appium/human_tap.py` | Python script with full features (Appium + WebDriverAgent) |
| `appium/config.example.json` | Multi-step example (tap, wait, double tap, long press, swipe) |
| `appium/simple-tap.json` | Minimal example: one spot, tapped until you stop it |
| `xcuitest/HumanTapUITests.swift` | The same timing and position model as a pure Xcode UI test |
| `xcuitest/run-xcuitest.sh` | Runs that test from the terminal with a JSON config |

---

## 1. What iOS allows, and what needs developer tools

### The rule

iOS gives no public API that lets one app send touches into another app. Every app runs in a sandbox. So:

- **No App Store app can tap other apps for you.** An "auto clicker" in the App Store either only taps inside its own window (often a built-in browser) or doesn't work as advertised.
- **Shortcuts can't tap.** Shortcuts has no "tap at x,y" action. It can open apps, run actions that apps expose (App Intents), and toggle some settings, but it can't inject touches. It's useful *around* tapping (for example, opening the right app first), not *for* tapping.
- **Accessibility features can replay touches**, because the system performs them on your behalf. They replay *recorded* gestures. They can't randomize anything or loop on a timer.
- **Developer test automation (XCUITest, which Appium/WebDriverAgent builds on) can synthesize touches** at any coordinate, in any app, with exact timing. It needs a Mac running Xcode, a cable or Wi-Fi pairing, and Developer Mode on the phone. This is the only non-jailbreak route to programmable, randomized tapping.

### Capability matrix

| Capability | AssistiveTouch custom gesture | Switch Control recipe | Voice Control custom command | **XCUITest** (Swift) | **Appium + WDA** (Python) |
|---|---|---|---|---|---|
| Runs on the phone alone | ✅ | ✅ | ✅ | ❌ needs Mac | ❌ needs Mac |
| Set interval between taps | Only as recorded | Only as recorded | Only as recorded | ✅ | ✅ |
| Tap count / loop until stopped | ❌ one replay per trigger | ❌ one replay per trigger | ❌ one replay per command | ✅ | ✅ |
| Timing jitter / pauses / rhythm shifts | Only your natural recording, the same on every replay | Same | Same | ✅ | ✅ |
| Press-duration variation | Recorded | Recorded | Recorded | ✅ | ✅ |
| Fixed coordinates | ✅ where you place it | ✅ recorded spot | ✅ recorded spot | ✅ | ✅ |
| Named UI targets (accessibility id) | ❌ | ❌ | ✅ "Tap Next" | ✅ | ✅ |
| Coordinate spread and drift | ❌ | ❌ | ❌ | ✅ | ✅ |
| Long press, double tap, swipes | ✅ recorded | ✅ recorded | ✅ recorded | ✅ straight swipes | ✅ **curved, eased swipes** |
| Fastest reliable interval | As recorded | As recorded | n/a | ~300 ms | ~150–250 ms |
| Emergency stop | Stop tapping the button | Triple-click side button | "Stop listening" / triple-click | Home gesture, ⌘. | Home gesture, Ctrl+C, stop file |

**Pick one:**

- A short gesture you replay by hand now and then → **Part 2** (native, five minutes, no Mac).
- Hands-free loops with randomized timing and position → **Part 3** (Appium + Python, most features) or **Part 4** (XCUITest, Xcode only, no Node or Python).

> **Use this responsibly.** These tools are meant for testing your own apps, for accessibility, and for automating your own repetitive work. Many games and services forbid automated input in their terms. The randomization here exists to make UI tests realistic, not to slip past anti-automation rules. Don't use it to break those rules.

---

## 2. Native options (no Mac, no code)

### 2.0 Set up the emergency stop first

Do this before anything else. It gives you a hardware way to turn off whatever is replaying touches:

1. **Settings → Accessibility → Accessibility Shortcut** (at the very bottom).
2. Tick **Switch Control**, **AssistiveTouch** and **Voice Control** (whichever you'll use).
3. Now **triple-click the side button** (Home button on older models) at any time to toggle them. With more than one ticked, a menu appears: tap the one to turn off.

You can also say *"Hey Siri, turn off Switch Control"*.

### 2.1 AssistiveTouch custom gesture (easiest)

Record a pattern of taps once and replay it with one tap. Because you record it with your own finger, the rhythm and positions are naturally human, though every replay is identical.

1. **Settings → Accessibility → Touch → AssistiveTouch** → turn **AssistiveTouch** on. A floating button appears.
2. In the same screen: **Custom Gestures → Create New Gesture…**
3. Tap the pattern you want, at the pace you want. Vary it naturally, with slightly uneven gaps and positions. Multi-finger taps work too. The recording window is short, so keep each gesture brief and make several if needed.
4. Tap **Stop**, then **Play** to preview, then **Save** and give it a name (e.g. *Tap ×10*).
5. **To use it:** tap the floating button → **Custom** → your gesture. Grey circles appear. **Tap where you want it to play**, and the whole pattern replays there. Tap again to replay.
6. **Optional, one-tap trigger:** AssistiveTouch → **Custom Actions → Double-Tap** (or Long Press) → choose your gesture. Double-tapping the floating button now selects it.

**Stop:** just stop triggering it. Turn AssistiveTouch off with the triple-click.

### 2.2 Switch Control recipe ("tap anywhere to replay")

With a recipe active, a tap anywhere on the screen replays your recorded gesture **at its recorded position**. Useful when you can't easily reach the target.

1. **Settings → Accessibility → Switch Control → Recipes → Create New Recipe…** and name it (e.g. *Auto tap*).
2. **Assign a Switch… → Screen → Full Screen → Custom Gesture**, record the taps, then tap **Save**.
3. In the recipe, set **Timeout** (for example 1–5 minutes). The recipe ends by itself after that much inactivity. This is your built-in safety net.
4. Back in **Recipes → Launch Recipe**, choose your recipe.
5. Make sure Switch Control has a switch: **Switches → Add New Switch → Screen → Full Screen → Tap** (action: *Select Item*).
6. Turn Switch Control on with the **triple-click**. Every tap on the screen now replays the gesture.

> ⚠️ While Switch Control is on, normal touch is replaced by scanning. **Learn the triple-click before you turn it on.** It's the way back to normal touch. The recipe Timeout is a second way out.

Exact menu names vary slightly between iOS versions.

### 2.3 Voice Control custom command (hands-free trigger)

1. **Settings → Accessibility → Voice Control → Set Up Voice Control** (first time only), then turn it on.
2. **Commands → Create New Command…**
   - **Phrase:** e.g. *"Run taps"*
   - **Action → Run Custom Gesture** → record your taps → **Save**
   - **Application:** Any, or a specific app
3. Say *"Run taps"* to replay. Voice Control can also tap labelled elements (*"Tap Next"*) and grid squares (*"Show grid"*, then *"Tap 14"*).

**Stop:** say *"Stop listening"*, or triple-click to turn Voice Control off.

### Native limitations

- No randomization between replays, no interval setting, no loop counter.
- Replay length is limited by the recording window.
- Each replay needs a trigger (a tap, a switch or a voice command).

For anything more, go to Part 3 or 4.

---

## 3. Appium + Python (most capable)

Appium's XCUITest driver installs **WebDriverAgent** (an Apple XCUITest runner) on your iPhone. The Python script sends it W3C touch actions: finger down, wait, move along a path, finger up. That gives you full control of timing and position.

### 3.1 What you need

- A Mac with **Xcode** (from the App Store) and an **Apple ID**. A free account works, but its signing profile expires after 7 days, so you'll re-run the signing step then.
- **Node.js 18+**, and **Python 3.9+**.
- An iPhone with a cable (or paired for wireless debugging in Xcode).

### 3.2 One-time setup

**On the Mac:**

```bash
# 1. Xcode command-line tools, then open Xcode once to accept the license.
xcode-select --install
#    Xcode → Settings → Accounts → "+" → sign in with your Apple ID.

# 2. Appium 2 and the iOS driver.
npm install -g appium
appium driver install xcuitest
appium driver doctor xcuitest        # fix anything it marks as required

# 3. Python environment for the script.
cd ios-auto-tap/appium
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
```

**On the iPhone:**

1. Connect it to the Mac and tap **Trust This Computer**.
2. **Settings → Privacy & Security → Developer Mode → On** and restart. (On iOS 16+ this only shows after the phone has been connected to Xcode once: open Xcode → Window → Devices and Simulators.)
3. **Settings → Developer → Enable UI Automation → On.**
4. **Settings → Display & Brightness → Auto-Lock → Never** while you automate. A locked phone stops the run.

**Sign WebDriverAgent (real devices only):**

```bash
appium driver run xcuitest open-wda   # opens WebDriverAgent.xcodeproj in Xcode
```

In Xcode select the **WebDriverAgentRunner** target → **Signing & Capabilities** → tick *Automatically manage signing*, pick your **Team**, and change the bundle identifier to something unique (e.g. `com.yourname.WebDriverAgentRunner`). Choose your iPhone as the destination and press **⌘U** once. The first time, the phone asks you to trust the developer: **Settings → General → VPN & Device Management → your Apple ID → Trust**, then run ⌘U again. Stop it once it's running.

**Collect three values for the config:**

| Value | How to get it |
|---|---|
| `udid` | `xcrun xctrace list devices`, or Xcode → Devices and Simulators → Identifier |
| `xcode_org_id` | Xcode → Settings → Accounts → your team (10 characters), or developer.apple.com → Membership |
| `bundle_id` of the app to drive | `xcrun devicectl device info apps --device <udid>` (Xcode 15+) |

### 3.3 Find your tap targets

All coordinates are **points**, not pixels. A screenshot's pixel position divided by the screen scale gives points. Most iPhones are @3x, so pixel (585, 1800) is point (195, 600). Ways to set a target:

- `{"x": 195, "y": 600}`: exact point.
- `{"nx": 0.5, "ny": 0.71}`: fraction of screen width and height, so it works across iPhone sizes.
- `{"accessibility_id": "Next"}`: a named button. Taps are spread *inside* the element's frame. Find names with **Appium Inspector** (a free desktop app from Appium's GitHub releases).

### 3.4 Run it

```bash
# Terminal 1
appium

# Terminal 2 (in ios-auto-tap/appium with the venv active)
cp config.example.json config.json      # then edit udid, bundle_id, xcode_org_id, targets
python human_tap.py --config config.json --dry-run    # preview: no phone needed
python human_tap.py --config config.json             # real run, after a 3 s countdown
```

Quick overrides without editing the file:

```bash
python human_tap.py --config simple-tap.json --count 0 --interval-ms 450 --spread-pt 5 --max-duration-s 120
```

`--dry-run` prints every planned gesture with its time, position and press length, which is useful for tuning:

```
  t=  0.000s  tap        (202.7,602.0)  press   114 ms
  t=  0.742s  tap        (196.8,420.1)  press    88 ms
  t=  1.305s  tap        (198.8,338.2)  press    79 ms
  t=  1.503s  tap        (199.3,335.5)  press    78 ms
  t=  2.290s  long_press (96.6,664.3)  press   597 ms
  t=  3.497s  swipe      (194.2,629.5) -> (200.1,291.8)  press    24 ms
```

### 3.5 Stop and emergency abort

Any of these ends the run. The script then lifts the virtual finger (`release_actions`) and closes the session, so the phone is fully yours again:

| How | Where | Reaction time |
|---|---|---|
| **Swipe up to Home** (or switch apps) | On the iPhone | ≤ ~1 s (`app_check_s`) |
| **Ctrl+C** (twice to force) | Mac terminal | Immediate |
| `touch STOP` in the folder you started the script from | Mac (any terminal, another script, a remote shell) | ≤ 50 ms |
| `count` reached | Config | n/a |
| `max_duration_s` reached (always on; default 300 s) | Config | n/a |

The phone's own touch keeps working the whole time. Automation never blocks your finger, which is why the Home swipe works as a kill switch. If something is ever stuck, unplugging the cable or quitting Appium also ends it.

---

## 4. XCUITest only (Xcode, no Node or Python)

The same timing and position model, written as a native UI test. It uses the same JSON keys.

1. Xcode → **File → New → Project → iOS App**. Name it **TapRunner** and tick **Include Tests**. This creates a `TapRunnerUITests` target.
2. Drag `xcuitest/HumanTapUITests.swift` into the project and tick **only** the `TapRunnerUITests` target. You can delete the generated `TapRunnerUITests.swift`.
3. For **both** targets: **Signing & Capabilities** → your Team.
4. Edit `defaultConfigJSON` at the top of the file. Set `bundle_id` to the app to drive, plus your targets and timing.
5. Prepare the phone exactly as in 3.2 (Developer Mode, Enable UI Automation, Auto-Lock Never, trust the developer).
6. Pick your iPhone as the run destination and click the ◇ next to `testHumanTaps` (or **⌘U**).

**From the terminal, with a JSON file:**

```bash
cd ios-auto-tap/xcuitest
./run-xcuitest.sh ~/path/TapRunner.xcodeproj <udid> ../appium/simple-tap.json
```

**Stop:** swipe Home on the phone (checked about every second), **⌘.** in Xcode, or Ctrl+C in the terminal. `count` and `max_duration_s` also apply.

**XCUITest-specific limits:** each gesture has about 0.1–0.4 s of framework overhead, so intervals under ~300 ms aren't reliable. Swipes are straight lines. Double taps use XCUITest's built-in `doubleTap()` on a jittered point, because two separate presses are too slow to count as a double tap.

---

## 5. How the "human-like" model works (both scripts)

**Timing**

| Setting | Effect |
|---|---|
| `interval_ms` | Mean time from one tap's start to the next. Measured start-to-start, so the framework's round-trip time is absorbed instead of added. After a long press or swipe, the interval starts when the finger lifts. |
| `interval_jitter` | Gaussian spread as a fraction of the interval (0.18 = ±18 % std-dev). |
| `min_interval_ms` | Hard floor. Never faster than this. |
| `press_ms`, `press_jitter_ms`, `min_press_ms` | Finger-down time and its variation. Real taps are usually 60–130 ms. |
| `tempo_drift`, `tempo_range` | A slow random walk of the overall pace, so the rhythm wanders the way a person's does. |
| `pause_chance`, `pause_ms` | Each tap has a small chance of being followed by a "thinking" pause. |
| `rhythm_shift_every`, `rhythm_shift_range` | Every N taps (random in range), the base pace jumps a little faster or slower. |

**Position**

| Setting | Effect |
|---|---|
| `spread_pt` | Gaussian offset around the target (std-dev in points). Most taps land close, a few further out. |
| `max_radius_pt` | Offsets never exceed this radius. With accessibility-id targets, taps also stay inside the element. |
| `drift_step_pt`, `drift_max_pt` | The aim point itself wanders slowly between taps, like a resting thumb, within `drift_max_pt`. |
| *(automatic)* | Taps are clamped 2 pt inside the screen edges so they never trigger Control Center, Notification Center or the Home indicator. |

**Sequence steps** (repeated `count` times; `0` = until stopped)

```jsonc
{ "type": "tap",        "target": {...}, "spread_pt": 3 }            // spread_pt optional per step
{ "type": "double_tap", "target": {...} }
{ "type": "long_press", "target": {...}, "ms": 800, "jitter_ms": 120 }
{ "type": "swipe",      "from": {...}, "to": {...}, "ms": 300, "curve": 0.08 }  // curve: Appium only
{ "type": "wait",       "ms": 500 }  or  { "type": "wait", "ms_range": [300, 600] }
```

A `wait` replaces the normal interval. The gap is measured from the end of the previous gesture. Appium swipes follow a slightly curved path (random bend up to `curve` × length) with ease-in-out speed, sent as ten small finger moves.

`"seed": 42` makes a run exactly reproducible, which helps when a test finds a bug.

### Suggested presets

| Feel | `interval_ms` | `interval_jitter` | `press_ms` | `spread_pt` | `pause_chance` |
|---|---|---|---|---|---|
| Calm, deliberate | 900 | 0.25 | 110 | 5 | 0.08 |
| Normal | 600 | 0.18 | 85 | 4 | 0.04 |
| Fast | 300 | 0.12 | 60 | 3 | 0.01 |

---

## 6. Limitations on a non-jailbroken iPhone

- **A Mac is required** for any programmable, randomized tapping. Nothing on the phone alone can run a loop of synthetic taps, and Shortcuts can't start one.
- **The phone must stay unlocked, awake and connected** (cable or Xcode wireless pairing) for the whole run.
- **Secure system screens are off-limits**: passcode entry, Apple Pay and Face ID prompts, some permission sheets. This is by design.
- **Speed floor:** about 150–250 ms per gesture with Appium and about 300 ms with XCUITest, because each gesture is a round trip to the test runner.
- **Free Apple ID:** signing profiles expire after 7 days. Re-sign WebDriverAgent (or TapRunner) when that happens.
- **Notifications, calls and alerts** can cover the target. With `bundle_id` set, the script stops if the app loses the foreground.
- **Points, not pixels**, and portrait orientation are assumed for coordinates. Use `nx`/`ny` or accessibility ids to stay independent of device size.
- **Native replays** (Part 2) are fixed recordings with no randomization or looping.
