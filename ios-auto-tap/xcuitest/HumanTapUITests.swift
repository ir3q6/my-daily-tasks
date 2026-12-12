//
//  HumanTapUITests.swift
//  Human-like automated taps on a real iPhone using Apple's XCUITest.
//
//  Put this file in the *UI Testing* target of a small Xcode project
//  (see ../README.md, "Option C"). Run it with the ◇ button next to
//  `testHumanTaps`, or from the terminal with ../xcuitest/run-xcuitest.sh.
//
//  Configuration uses the SAME JSON keys as appium/human_tap.py.
//  Precedence: environment variable TAP_CONFIG (JSON)  >  defaultConfigJSON below.
//  (xcodebuild forwards TEST_RUNNER_TAP_CONFIG to the test as TAP_CONFIG.)
//
//  STOP CONDITIONS (any one ends the run; the test then finishes and
//  you have full touch control again):
//    1. On the phone: swipe up to go Home / switch apps (checked every ~1 s)
//    2. Xcode: Product > Stop (⌘.)   — or Ctrl+C in the terminal
//    3. `count` repetitions done      4. `max_duration_s` reached (hard cap)
//
//  XCUITest limits worth knowing:
//    * Coordinates are POINTS relative to the app window (portrait).
//    * Each gesture costs ~0.1–0.4 s of framework overhead, so intervals
//      below ~300 ms are not reliably achievable here (Appium is similar).
//    * Swipes are straight lines (no curved paths) — use the Appium script
//      if you need curved, eased swipes.
//

import XCTest

// MARK: - Edit me (used when TAP_CONFIG is not set)

private let defaultConfigJSON = """
{
  "bundle_id": "com.example.myapp",
  "count": 20,
  "max_duration_s": 300,
  "start_delay_s": 3,
  "interval_ms": 650,
  "interval_jitter": 0.2,
  "min_interval_ms": 250,
  "press_ms": 90,
  "press_jitter_ms": 22,
  "pause_chance": 0.05,
  "pause_ms": [800, 2000],
  "spread_pt": 4.0,
  "max_radius_pt": 9.0,
  "sequence": [
    { "type": "tap", "target": { "x": 195, "y": 600 } }
  ]
}
"""

// MARK: - Config (loose JSON so it matches the Python script's format)

struct TapConfig {
    let raw: [String: Any]

    static func load() -> TapConfig {
        let env = ProcessInfo.processInfo.environment["TAP_CONFIG"] ?? ""
        let text = env.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? defaultConfigJSON : env
        guard let data = text.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            fatalError("TAP_CONFIG is not valid JSON")
        }
        return TapConfig(raw: obj)
    }

    func num(_ key: String, _ fallback: Double) -> Double {
        (raw[key] as? NSNumber)?.doubleValue ?? fallback
    }
    func str(_ key: String, _ fallback: String) -> String {
        (raw[key] as? String) ?? fallback
    }
    /// A [lo, hi] pair, always returned ordered so random(in:) can't crash.
    func range(_ key: String, _ fallback: (Double, Double)) -> (Double, Double) {
        guard let a = raw[key] as? [NSNumber], a.count == 2 else { return fallback }
        let x = a[0].doubleValue, y = a[1].doubleValue
        return (min(x, y), max(x, y))
    }
    var sequence: [[String: Any]] {
        (raw["sequence"] as? [[String: Any]]) ?? [["type": "tap", "target": ["nx": 0.5, "ny": 0.5]]]
    }
    var seed: UInt64? { (raw["seed"] as? NSNumber)?.uint64Value }
}

// MARK: - Randomness

/// Small seedable generator so a run can be reproduced with "seed".
struct SplitMix64: RandomNumberGenerator {
    var state: UInt64
    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
}

/// Produces human-like timing and positions — same model as human_tap.py.
final class Humanizer {
    private var rng: SplitMix64
    private let c: TapConfig
    private let screen: CGSize
    private var tempo = 1.0          // slow random walk of the pace
    private var base = 1.0           // occasional step change ("rhythm shift")
    private var taps = 0
    private var nextShift = 0
    private var drift = CGVector.zero // slow wander of the aim point

    init(config: TapConfig, screen: CGSize) {
        c = config
        self.screen = screen
        rng = SplitMix64(state: config.seed ?? UInt64.random(in: 1...UInt64.max))
        nextShift = pickShift()
    }

    func uniform(_ lo: Double, _ hi: Double) -> Double {
        lo >= hi ? lo : Double.random(in: lo...hi, using: &rng)
    }

    /// Normal distribution via Box–Muller.
    func gauss(_ mean: Double, _ sd: Double) -> Double {
        guard sd > 0 else { return mean }
        let u1 = max(Double.random(in: 0..<1, using: &rng), 1e-12)
        let u2 = Double.random(in: 0..<1, using: &rng)
        return mean + sd * sqrt(-2 * log(u1)) * cos(2 * .pi * u2)
    }

    /// Truncated normal: never below `floor`.
    func gaussClamped(_ mean: Double, _ sd: Double, floor: Double) -> Double {
        for _ in 0..<6 { let v = gauss(mean, sd); if v >= floor { return v } }
        return max(floor, mean)
    }

    private func pickShift() -> Int {
        let (lo, hi) = c.range("rhythm_shift_every", (25, 60))
        return Int(uniform(lo, hi).rounded())
    }

    /// Seconds until the next gesture.
    func nextInterval() -> TimeInterval {
        taps += 1
        let (tLo, tHi) = c.range("tempo_range", (0.85, 1.20))
        tempo = min(tHi, max(tLo, tempo + gauss(0, c.num("tempo_drift", 0.03))))
        if taps >= nextShift {
            let (rLo, rHi) = c.range("rhythm_shift_range", (0.9, 1.12))
            base = uniform(rLo, rHi)
            nextShift = taps + pickShift()
        }
        let mean = c.num("interval_ms", 600) * tempo * base
        var ms = gaussClamped(mean, mean * c.num("interval_jitter", 0.18),
                              floor: c.num("min_interval_ms", 250))
        if uniform(0, 1) < c.num("pause_chance", 0.04) {
            let (pLo, pHi) = c.range("pause_ms", (700, 2200))
            ms += uniform(pLo, pHi)       // a short "thinking" pause
        }
        return ms / 1000
    }

    /// Seconds the finger stays down.
    func pressDuration(mean: Double? = nil, sd: Double? = nil) -> TimeInterval {
        gaussClamped(mean ?? c.num("press_ms", 85), sd ?? c.num("press_jitter_ms", 20),
                     floor: c.num("min_press_ms", 35)) / 1000
    }

    /// Target point + drift + gaussian spread, clamped to a radius and bounds.
    func jitter(_ p: CGPoint, spread: Double? = nil, bounds: CGRect? = nil) -> CGPoint {
        // 1. Drift: the aim point wanders slowly, like a resting thumb.
        let step = c.num("drift_step_pt", 0.6), maxDrift = c.num("drift_max_pt", 6)
        var d = CGVector(dx: drift.dx + gauss(0, step), dy: drift.dy + gauss(0, step))
        let dr = hypot(d.dx, d.dy)
        if maxDrift > 0, dr > maxDrift { d = CGVector(dx: d.dx * maxDrift / dr, dy: d.dy * maxDrift / dr) }
        drift = d
        // 2. Per-tap spread, never further than max_radius_pt.
        let sd = spread ?? c.num("spread_pt", 4), maxR = c.num("max_radius_pt", 10)
        var ox = gauss(0, sd), oy = gauss(0, sd)
        let r = hypot(ox, oy)
        if maxR > 0, r > maxR { ox *= maxR / r; oy *= maxR / r }
        // 3. Keep inside the element (if known) and 2 pt inside the screen,
        //    so we never trigger the Home indicator or Control Center edges.
        let screenBox = CGRect(origin: .zero, size: screen).insetBy(dx: 2, dy: 2)
        let box = (bounds ?? screenBox).intersection(screenBox)
        return CGPoint(x: min(box.maxX, max(box.minX, p.x + d.dx + ox)),
                       y: min(box.maxY, max(box.minY, p.y + d.dy + oy)))
    }
}

// MARK: - The test

final class HumanTapUITests: XCTestCase {

    override func setUpWithError() throws {
        continueAfterFailure = false
        executionTimeAllowance = 60 * 60   // the run's own cap is max_duration_s
    }

    func testHumanTaps() throws {
        let cfg = TapConfig.load()
        let bundleID = cfg.str("bundle_id", "")
        // Another installed app by bundle id, or this project's own app if empty.
        let app = bundleID.isEmpty ? XCUIApplication() : XCUIApplication(bundleIdentifier: bundleID)
        app.activate()                     // bring to front; launches it if not running
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 15), "Target app did not come to front")

        let screen = app.frame.size
        let h = Humanizer(config: cfg, screen: screen)
        let origin = app.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0))
        func coord(_ p: CGPoint) -> XCUICoordinate { origin.withOffset(CGVector(dx: p.x, dy: p.y)) }

        // ---- stop handling ----
        let deadline = Date().addingTimeInterval(cfg.num("max_duration_s", 300))
        let appCheckEvery = cfg.num("app_check_s", 1.0)
        var lastAppCheck = Date.distantPast
        var stopReason: String?

        func shouldStop() -> Bool {
            if stopReason != nil { return true }
            if Date() >= deadline {
                stopReason = "max_duration_s reached"
            } else if Date().timeIntervalSince(lastAppCheck) >= appCheckEvery {
                lastAppCheck = Date()
                if app.state != .runningForeground {
                    stopReason = "target app left the foreground (Home gesture)"
                }
            }
            return stopReason != nil
        }
        /// Sleeps in 50 ms slices so a stop is noticed quickly. Returns false if stopping.
        func sleepChecking(_ seconds: TimeInterval) -> Bool {
            let end = Date().addingTimeInterval(max(0, seconds))
            while Date() < end {
                if shouldStop() { return false }
                Thread.sleep(forTimeInterval: min(0.05, end.timeIntervalSinceNow))
            }
            return !shouldStop()
        }

        // ---- targets: {x,y} points | {nx,ny} fractions | {accessibility_id} ----
        var cache: [String: (CGPoint, CGRect?)] = [:]
        func resolve(_ spec: [String: Any]) -> (CGPoint, CGRect?) {
            let key = spec.description
            if let hit = cache[key] { return hit }
            var out: (CGPoint, CGRect?)
            if let x = spec["x"] as? NSNumber, let y = spec["y"] as? NSNumber {
                out = (CGPoint(x: x.doubleValue, y: y.doubleValue), nil)
            } else if let nx = spec["nx"] as? NSNumber, let ny = spec["ny"] as? NSNumber {
                out = (CGPoint(x: nx.doubleValue * screen.width, y: ny.doubleValue * screen.height), nil)
            } else if let id = spec["accessibility_id"] as? String {
                let el = app.descendants(matching: .any)[id].firstMatch
                XCTAssertTrue(el.waitForExistence(timeout: 5), "No element '\(id)'")
                let f = el.frame.offsetBy(dx: -app.frame.minX, dy: -app.frame.minY)
                out = (CGPoint(x: f.midX, y: f.midY), f.insetBy(dx: 3, dy: 3))
            } else {
                XCTFail("Bad target \(spec)"); out = (.zero, nil)
            }
            cache[key] = out
            return out
        }

        // ---- run ----
        let count = Int(cfg.num("count", 20))           // 0 = until stopped
        print("▶︎ HumanTap: screen \(Int(screen.width))x\(Int(screen.height)) pt, "
              + "repetitions \(count == 0 ? "until stopped" : String(count)). "
              + "Swipe Home on the phone or press ⌘. in Xcode to stop.")
        guard sleepChecking(cfg.num("start_delay_s", 3)) else { return }

        var sent = 0, rep = 0
        var nextAt = Date()
        let started = Date()

        run: while count == 0 || rep < count {
            rep += 1
            for step in cfg.sequence {
                let type = step["type"] as? String ?? "tap"
                let spread = (step["spread_pt"] as? NSNumber)?.doubleValue

                if type == "wait" {
                    let r = (step["ms_range"] as? [NSNumber])?.map(\.doubleValue)
                    let ms = r.map { h.uniform(min($0[0], $0[1]), max($0[0], $0[1])) }
                        ?? (step["ms"] as? NSNumber)?.doubleValue ?? 500
                    guard sleepChecking(ms / 1000) else { break run }
                    nextAt = Date()                     // a wait replaces the interval
                    continue
                }

                guard sleepChecking(nextAt.timeIntervalSinceNow) else { break run }
                let t0 = Date()

                switch type {
                case "tap":
                    let (p, b) = resolve(step["target"] as? [String: Any] ?? [:])
                    coord(h.jitter(p, spread: spread, bounds: b)).press(forDuration: h.pressDuration())
                case "double_tap":
                    // Two separate XCUITest presses are too slow to register as a
                    // double tap, so use the built-in one on a jittered point.
                    let (p, b) = resolve(step["target"] as? [String: Any] ?? [:])
                    coord(h.jitter(p, spread: spread, bounds: b)).doubleTap()
                case "long_press":
                    let (p, b) = resolve(step["target"] as? [String: Any] ?? [:])
                    let d = h.pressDuration(mean: (step["ms"] as? NSNumber)?.doubleValue ?? 800,
                                            sd: (step["jitter_ms"] as? NSNumber)?.doubleValue ?? 120)
                    coord(h.jitter(p, spread: spread, bounds: b)).press(forDuration: d)
                case "swipe":
                    let a = h.jitter(resolve(step["from"] as? [String: Any] ?? [:]).0, spread: spread)
                    let z = h.jitter(resolve(step["to"] as? [String: Any] ?? [:]).0, spread: spread)
                    let ms = ((step["ms"] as? NSNumber)?.doubleValue ?? 300) * h.uniform(0.9, 1.1)
                    let speed = max(50, hypot(z.x - a.x, z.y - a.y) / (ms / 1000))   // points per second
                    coord(a).press(forDuration: h.uniform(0.02, 0.05), thenDragTo: coord(z),
                                   withVelocity: XCUIGestureVelocity(rawValue: speed), thenHoldForDuration: 0)
                default:
                    XCTFail("Unknown step type \(type)")
                }
                sent += 1
                // Taps: interval measured start-to-start (absorbs framework overhead).
                // Long presses / swipes: interval starts when the finger lifts.
                nextAt = (type == "tap" || type == "double_tap" ? t0 : Date())
                    .addingTimeInterval(h.nextInterval())
            }
        }

        print(String(format: "■ HumanTap: %d gestures in %.1f s%@", sent, Date().timeIntervalSince(started),
                     stopReason.map { " — stopped: \($0)" } ?? ""))
    }
}
