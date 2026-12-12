#!/usr/bin/env python3
"""
human_tap.py - human-like automated taps on a real iPhone via Appium + XCUITest
(WebDriverAgent). No jailbreak, no private APIs: this drives the phone the same
way Apple's own UI-testing framework does, from a Mac connected to the phone.

Features
  * Interval between taps, tap count (or loop until stopped), press duration
  * Gaussian timing jitter, slow tempo drift, occasional "thinking" pauses
  * Coordinate spread around each target + slow drift of the aim point
  * Targets as points, normalized screen fractions, or accessibility ids
  * Multi-step sequences: tap, double tap, long press, curved swipe, wait
  * Five independent ways to stop (see STOP CONDITIONS below)
  * --dry-run prints the exact plan without a phone or Appium installed

STOP CONDITIONS (any one ends the run and lifts the virtual finger)
  1. Ctrl+C in the terminal (press twice to force-quit immediately)
  2. Create the stop file:            touch STOP     (path set by --stop-file)
  3. On the phone: swipe up to go Home / switch apps -> the target app leaves
     the foreground and the script aborts within ~1 s
  4. max_taps reached (count)        5. max_duration_s reached (hard cap)

Usage
  python human_tap.py --config config.example.json --dry-run
  python human_tap.py --config config.example.json
  python human_tap.py --config config.example.json --count 50 --interval-ms 400
"""

from __future__ import annotations

import argparse
import json
import math
import os
import random
import signal
import sys
import time
from dataclasses import dataclass, field
from typing import Any

# --------------------------------------------------------------------------
# Configuration
# --------------------------------------------------------------------------

DEFAULTS: dict[str, Any] = {
    # --- connection (ignored in --dry-run) ---
    "appium_url": "http://127.0.0.1:4723",
    "udid": "",                     # from `xcrun xctrace list devices`
    "bundle_id": "",                # app to drive, e.g. "com.example.myapp"
    "xcode_org_id": "",             # your Apple Developer Team ID
    "xcode_signing_id": "Apple Development",
    "dry_run_screen": [390, 844],   # points (iPhone 15/16 size) for --dry-run

    # --- how many / how long ---
    "count": 20,                    # number of sequence repetitions; 0 = until stopped
    "max_duration_s": 300,          # hard safety cap, always enforced
    "start_delay_s": 3,             # countdown before the first tap

    # --- timing (milliseconds) ---
    "interval_ms": 600,             # mean time from one tap start to the next
    "interval_jitter": 0.18,        # std-dev as a fraction of interval_ms
    "min_interval_ms": 120,         # never faster than this
    "press_ms": 85,                 # mean finger-down time of a tap
    "press_jitter_ms": 20,          # std-dev of finger-down time
    "min_press_ms": 35,

    # --- rhythm (makes longer runs non-mechanical) ---
    "tempo_drift": 0.03,            # random-walk step of a tempo multiplier
    "tempo_range": [0.85, 1.20],    # bounds of that multiplier
    "pause_chance": 0.04,           # per tap: chance of a short "thinking" pause
    "pause_ms": [700, 2200],        # range of such a pause
    "rhythm_shift_every": [25, 60], # every N taps (random in range) the base pace shifts
    "rhythm_shift_range": [0.9, 1.12],

    # --- position (points, not pixels) ---
    "spread_pt": 4.0,               # std-dev of the offset around the target
    "max_radius_pt": 10.0,          # offsets are clamped to this radius
    "drift_step_pt": 0.6,           # random walk of the aim point between taps
    "drift_max_pt": 6.0,

    # --- what to do: a list of steps, repeated `count` times ---
    "sequence": [
        {"type": "tap", "target": {"nx": 0.5, "ny": 0.5}}
    ],

    "seed": None,                   # integer for a reproducible run
    "app_check_s": 1.0,             # how often to check the app is still in front
}


@dataclass
class Event:
    """One planned gesture, already randomized, ready to send."""
    kind: str                       # tap | long_press | swipe | wait
    t: float                        # planned start (seconds since run start)
    points: list[tuple[float, float]] = field(default_factory=list)
    durations_ms: list[float] = field(default_factory=list)  # per move segment
    press_ms: float = 0.0


def load_config(path: str | None, overrides: dict[str, Any]) -> dict[str, Any]:
    cfg = dict(DEFAULTS)
    if path:
        with open(path, encoding="utf-8") as fh:
            user = json.load(fh)
        unknown = set(user) - set(DEFAULTS) - {"_comment"}
        if unknown:
            sys.exit(f"Unknown config keys: {', '.join(sorted(unknown))}")
        cfg.update({k: v for k, v in user.items() if k != "_comment"})
    cfg.update({k: v for k, v in overrides.items() if v is not None})
    return cfg


# --------------------------------------------------------------------------
# Human-like randomness
# --------------------------------------------------------------------------

class Humanizer:
    """Produces timing and positions with natural, bounded variation."""

    def __init__(self, cfg: dict[str, Any], screen: tuple[float, float]):
        self.cfg = cfg
        self.rng = random.Random(cfg["seed"])
        self.screen = screen
        self.tempo = 1.0            # slow random walk
        self.base = 1.0             # occasional step change ("rhythm shift")
        self.next_shift = self._pick_shift()
        self.drift = (0.0, 0.0)     # slow wander of the aim point
        self.taps = 0

    # ---- timing ----
    def _pick_shift(self) -> int:
        lo, hi = self.cfg["rhythm_shift_every"]
        return self.rng.randint(int(lo), int(hi))

    def _gauss_clamped(self, mean: float, sd: float, lo: float) -> float:
        # Truncated normal: resample a few times, then clamp.
        for _ in range(6):
            v = self.rng.gauss(mean, sd)
            if v >= lo:
                return v
        return max(lo, mean)

    def next_interval_ms(self) -> float:
        c = self.cfg
        self.taps += 1
        # Tempo random walk, kept inside tempo_range.
        lo, hi = c["tempo_range"]
        self.tempo = min(hi, max(lo, self.tempo + self.rng.gauss(0, c["tempo_drift"])))
        # Rhythm shift: a new base pace every N taps.
        if self.taps >= self.next_shift:
            self.base = self.rng.uniform(*c["rhythm_shift_range"])
            self.next_shift = self.taps + self._pick_shift()
        mean = c["interval_ms"] * self.tempo * self.base
        ms = self._gauss_clamped(mean, mean * c["interval_jitter"], c["min_interval_ms"])
        # Occasional longer pause.
        if self.rng.random() < c["pause_chance"]:
            ms += self.rng.uniform(*c["pause_ms"])
        return ms

    def press_ms(self, mean: float | None = None, sd: float | None = None) -> float:
        c = self.cfg
        return self._gauss_clamped(
            mean if mean is not None else c["press_ms"],
            sd if sd is not None else c["press_jitter_ms"],
            c["min_press_ms"],
        )

    # ---- position ----
    def _step_drift(self) -> None:
        c = self.cfg
        dx = self.drift[0] + self.rng.gauss(0, c["drift_step_pt"])
        dy = self.drift[1] + self.rng.gauss(0, c["drift_step_pt"])
        r = math.hypot(dx, dy)
        if r > c["drift_max_pt"] > 0:
            dx, dy = dx * c["drift_max_pt"] / r, dy * c["drift_max_pt"] / r
        self.drift = (dx, dy)

    def jitter_point(self, p: tuple[float, float], spread: float | None = None,
                     bounds: tuple[float, float, float, float] | None = None
                     ) -> tuple[float, float]:
        """Offset p by drift + gaussian spread, clamped to a radius and bounds."""
        c = self.cfg
        self._step_drift()
        sd = c["spread_pt"] if spread is None else spread
        ox, oy = self.rng.gauss(0, sd), self.rng.gauss(0, sd)
        r = math.hypot(ox, oy)
        if r > c["max_radius_pt"] > 0:
            ox, oy = ox * c["max_radius_pt"] / r, oy * c["max_radius_pt"] / r
        x, y = p[0] + self.drift[0] + ox, p[1] + self.drift[1] + oy
        # Stay inside the element (if known) and always inside the screen,
        # 2 pt away from the edges so we never trigger an edge gesture.
        x0, y0, x1, y1 = bounds or (0, 0, self.screen[0], self.screen[1])
        x0, y0 = max(x0, 2), max(y0, 2)
        x1, y1 = min(x1, self.screen[0] - 2), min(y1, self.screen[1] - 2)
        return (min(x1, max(x0, x)), min(y1, max(y0, y)))

    # ---- swipes ----
    def swipe_path(self, a: tuple[float, float], b: tuple[float, float], ms: float,
                   curve: float = 0.08, steps: int = 10
                   ) -> tuple[list[tuple[float, float]], list[float]]:
        """A slightly curved path with ease-in-out speed, like a real thumb."""
        dx, dy = b[0] - a[0], b[1] - a[1]
        length = math.hypot(dx, dy) or 1.0
        # Control point pushed sideways by a random fraction of the length.
        bend = self.rng.uniform(-curve, curve) * length
        mx, my = (a[0] + b[0]) / 2 - dy / length * bend, (a[1] + b[1]) / 2 + dx / length * bend
        total = ms * self.rng.uniform(0.9, 1.1)
        pts, durs, prev = [], [], 0.0
        for i in range(1, steps + 1):
            u = i / steps
            s = 0.5 - 0.5 * math.cos(math.pi * u)         # ease-in-out
            x = (1 - s) ** 2 * a[0] + 2 * (1 - s) * s * mx + s ** 2 * b[0]
            y = (1 - s) ** 2 * a[1] + 2 * (1 - s) * s * my + s ** 2 * b[1]
            pts.append((x, y))
            durs.append(total * (u - prev))
            prev = u
        return pts, durs


# --------------------------------------------------------------------------
# Targets
# --------------------------------------------------------------------------

class TargetResolver:
    """Turns a target spec into a centre point and optional bounds (points)."""

    def __init__(self, screen: tuple[float, float], driver: Any = None):
        self.screen = screen
        self.driver = driver
        self.cache: dict[str, tuple[tuple[float, float], tuple | None]] = {}

    def resolve(self, spec: dict[str, Any]) -> tuple[tuple[float, float], tuple | None]:
        key = json.dumps(spec, sort_keys=True)
        if key in self.cache:
            return self.cache[key]
        if "x" in spec and "y" in spec:                       # absolute points
            out = ((float(spec["x"]), float(spec["y"])), None)
        elif "nx" in spec and "ny" in spec:                   # fraction of screen
            out = ((spec["nx"] * self.screen[0], spec["ny"] * self.screen[1]), None)
        elif "accessibility_id" in spec:                      # a named UI element
            if self.driver is None:                           # dry run: pretend centre
                out = ((self.screen[0] / 2, self.screen[1] / 2), None)
            else:
                from appium.webdriver.common.appiumby import AppiumBy
                el = self.driver.find_element(AppiumBy.ACCESSIBILITY_ID, spec["accessibility_id"])
                r = el.rect
                pad = 3  # keep taps a little inside the element's edges
                out = ((r["x"] + r["width"] / 2, r["y"] + r["height"] / 2),
                       (r["x"] + pad, r["y"] + pad,
                        r["x"] + r["width"] - pad, r["y"] + r["height"] - pad))
        else:
            sys.exit(f"Bad target {spec}: use x/y, nx/ny or accessibility_id")
        self.cache[key] = out
        return out


# --------------------------------------------------------------------------
# Planning: sequence step -> randomized events
# --------------------------------------------------------------------------

def plan_step(step: dict[str, Any], h: Humanizer, tr: TargetResolver) -> list[Event]:
    kind = step.get("type", "tap")
    spread = step.get("spread_pt")
    if kind in ("tap", "double_tap", "long_press"):
        centre, bounds = tr.resolve(step["target"])
        if kind == "long_press":
            ms = h.press_ms(step.get("ms", 800), step.get("jitter_ms", 120))
            return [Event("long_press", 0, [h.jitter_point(centre, spread, bounds)], press_ms=ms)]
        ev = [Event("tap", 0, [h.jitter_point(centre, spread, bounds)], press_ms=h.press_ms())]
        if kind == "double_tap":
            # Second tap lands very close to the first, ~90-160 ms later.
            p = ev[0].points[0]
            ev.append(Event("wait", 0, press_ms=h.rng.uniform(90, 160)))
            ev.append(Event("tap", 0, [h.jitter_point(p, 1.2, bounds)], press_ms=h.press_ms()))
        return ev
    if kind == "swipe":
        a = h.jitter_point(tr.resolve(step["from"])[0], spread)
        b = h.jitter_point(tr.resolve(step["to"])[0], spread)
        pts, durs = h.swipe_path(a, b, step.get("ms", 300), step.get("curve", 0.08))
        return [Event("swipe", 0, [a] + pts, durs, press_ms=h.rng.uniform(15, 40))]
    if kind == "wait":
        lo, hi = step.get("ms_range", [step.get("ms", 500)] * 2)
        return [Event("wait", 0, press_ms=h.rng.uniform(lo, hi))]
    sys.exit(f"Unknown step type: {kind}")


# --------------------------------------------------------------------------
# Sending gestures to the phone (W3C touch actions -> WebDriverAgent)
# --------------------------------------------------------------------------

def send_event(driver: Any, ev: Event) -> None:
    from selenium.webdriver.common.actions import interaction
    from selenium.webdriver.common.actions.action_builder import ActionBuilder
    from selenium.webdriver.common.actions.pointer_input import PointerInput

    finger = PointerInput(interaction.POINTER_TOUCH, "finger")
    ab = ActionBuilder(driver, mouse=finger)
    x0, y0 = ev.points[0]
    finger.create_pointer_move(duration=0, x=round(x0), y=round(y0), origin="viewport")
    finger.create_pointer_down(button=0)
    finger.create_pause(ev.press_ms / 1000)          # finger-down time
    if ev.kind == "swipe":
        for (x, y), d in zip(ev.points[1:], ev.durations_ms):
            finger.create_pointer_move(duration=max(1, int(d)), x=round(x), y=round(y),
                                       origin="viewport")
    finger.create_pointer_up(button=0)
    ab.perform()


def connect(cfg: dict[str, Any]) -> Any:
    from appium import webdriver
    from appium.options.ios import XCUITestOptions

    opts = XCUITestOptions()
    opts.platform_name = "iOS"
    opts.automation_name = "XCUITest"
    if cfg["udid"]:
        opts.udid = cfg["udid"]
    if cfg["bundle_id"]:
        opts.bundle_id = cfg["bundle_id"]
    opts.no_reset = True                    # never wipe the app's data
    if cfg["xcode_org_id"]:                 # needed to sign WebDriverAgent on a real device
        opts.set_capability("appium:xcodeOrgId", cfg["xcode_org_id"])
        opts.set_capability("appium:xcodeSigningId", cfg["xcode_signing_id"])
    # Turn off WDA's own waits so our timing is what the phone sees.
    opts.set_capability("appium:waitForIdleTimeout", 0)
    opts.set_capability("appium:waitForQuiescence", False)
    return webdriver.Remote(cfg["appium_url"], options=opts)


# --------------------------------------------------------------------------
# Run loop with stop conditions
# --------------------------------------------------------------------------

class Stopper:
    def __init__(self, cfg: dict[str, Any], stop_file: str, driver: Any = None):
        self.cfg, self.stop_file, self.driver = cfg, stop_file, driver
        self.reason = ""
        self.t0 = time.monotonic()
        self.last_app_check = 0.0
        signal.signal(signal.SIGINT, self._on_sigint)

    def _on_sigint(self, *_: Any) -> None:
        if self.reason:                      # second Ctrl+C: quit right now
            raise KeyboardInterrupt
        self.reason = "Ctrl+C"
        print("\nStopping... (Ctrl+C again to force)", file=sys.stderr)

    def check(self) -> bool:
        """True when the run must stop. Cheap enough to call often."""
        if self.reason:
            return True
        if os.path.exists(self.stop_file):
            self.reason = f"stop file '{self.stop_file}' found"
        elif time.monotonic() - self.t0 > self.cfg["max_duration_s"]:
            self.reason = f"max_duration_s ({self.cfg['max_duration_s']} s) reached"
        elif self.driver is not None and self.cfg["bundle_id"]:
            now = time.monotonic()
            if now - self.last_app_check >= self.cfg["app_check_s"]:
                self.last_app_check = now
                # 4 = running in foreground. Going Home on the phone ends the run.
                if self.driver.query_app_state(self.cfg["bundle_id"]) != 4:
                    self.reason = "target app left the foreground (Home gesture)"
        return bool(self.reason)

    def sleep(self, seconds: float) -> bool:
        """Sleep in small slices so every stop condition reacts quickly."""
        end = time.monotonic() + seconds
        while (left := end - time.monotonic()) > 0:
            if self.check():
                return False
            time.sleep(min(0.05, left))
        return not self.check()


def run(cfg: dict[str, Any], dry_run: bool, stop_file: str) -> int:
    driver = None
    if dry_run:
        screen = tuple(cfg["dry_run_screen"])
    else:
        driver = connect(cfg)
        size = driver.get_window_size()
        screen = (size["width"], size["height"])
    h = Humanizer(cfg, screen)
    tr = TargetResolver(screen, driver)
    stopper = Stopper(cfg, stop_file, driver)
    if os.path.exists(stop_file):
        sys.exit(f"Remove the stop file '{stop_file}' first.")

    total = cfg["count"] or math.inf
    print(f"Screen {screen[0]:.0f}x{screen[1]:.0f} pt | repetitions: "
          f"{'until stopped' if total == math.inf else int(total)} | cap {cfg['max_duration_s']} s")
    print(f"Stop: Ctrl+C, `touch {stop_file}`, or swipe Home on the phone.")

    if not dry_run:
        for s in range(int(cfg["start_delay_s"]), 0, -1):
            print(f"  starting in {s}...")
            if not stopper.sleep(1):
                break

    sent, rep, t_plan, last_end = 0, 0, 0.0, 0.0
    run_start = time.monotonic()
    next_at = run_start
    try:
        while rep < total and not stopper.check():
            rep += 1
            for step in cfg["sequence"]:
                for ev in plan_step(step, h, tr):
                    if ev.kind == "wait":
                        # A wait replaces the normal interval: the gap is
                        # measured from the end of the previous gesture.
                        if dry_run:
                            t_plan = last_end + ev.press_ms / 1000
                        elif not stopper.sleep(ev.press_ms / 1000):
                            break
                        next_at = time.monotonic()
                        continue
                    # Taps are scheduled from the previous tap's *start*, so
                    # Appium's round-trip time is absorbed, not added on top.
                    if dry_run:
                        ev.t = t_plan
                        pts = " -> ".join(f"({x:.1f},{y:.1f})" for x, y in
                                          (ev.points if ev.kind != "swipe" else [ev.points[0], ev.points[-1]]))
                        print(f"  t={ev.t:7.3f}s  {ev.kind:<10} {pts}  press {ev.press_ms:5.0f} ms")
                        last_end = ev.t + (ev.press_ms + sum(ev.durations_ms)) / 1000
                        t_plan = (ev.t if ev.kind == "tap" else last_end) + h.next_interval_ms() / 1000
                    else:
                        if not stopper.sleep(next_at - time.monotonic()):
                            break
                        started = time.monotonic()
                        send_event(driver, ev)
                        # Taps: interval is start-to-start. Long presses and
                        # swipes: the interval starts when the finger lifts.
                        base = started if ev.kind == "tap" else time.monotonic()
                        next_at = base + h.next_interval_ms() / 1000
                    sent += 1
                if stopper.reason:
                    break
            if dry_run and sent >= 200:
                print("  ... (dry run shows the first 200 gestures)")
                break
    finally:
        if driver is not None:
            try:
                driver.release_actions()     # make sure no virtual finger stays down
            except Exception:
                pass
            driver.quit()                    # ends the session; full touch control returns
    elapsed = t_plan if dry_run else time.monotonic() - run_start
    print(f"Done: {sent} gestures in {elapsed:.1f} s"
          + (f" | stopped: {stopper.reason}" if stopper.reason else ""))
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--config", help="JSON config file (see config.example.json)")
    ap.add_argument("--dry-run", action="store_true", help="print the plan; no phone needed")
    ap.add_argument("--stop-file", default="STOP", help="create this file to stop (default: STOP)")
    ap.add_argument("--count", type=int, help="repetitions of the sequence; 0 = until stopped")
    ap.add_argument("--interval-ms", type=float, dest="interval_ms")
    ap.add_argument("--press-ms", type=float, dest="press_ms")
    ap.add_argument("--spread-pt", type=float, dest="spread_pt")
    ap.add_argument("--max-duration-s", type=float, dest="max_duration_s")
    ap.add_argument("--seed", type=int)
    args = ap.parse_args()
    overrides = {k: getattr(args, k) for k in
                 ("count", "interval_ms", "press_ms", "spread_pt", "max_duration_s", "seed")}
    cfg = load_config(args.config, overrides)
    return run(cfg, args.dry_run, args.stop_file)


if __name__ == "__main__":
    sys.exit(main())
