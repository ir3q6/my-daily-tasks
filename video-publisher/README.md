# Video Publisher

A private, single-user PWA for publishing **pre-edited videos** to TikTok, Instagram Reels, YouTube Shorts, YouTube and more. It runs pre-flight quality, audio and safe-zone checks *before* anything is uploaded, guards against accidental or abusive publishing, and logs every attempt with per-platform failure detail and retry of failed platforms only.

* **iPhone-first**: Home-Screen PWA, one-handed bottom controls, works on desktop too.
* **Fast Pre-Check**: dimensions, aspect, duration, codec, fps, VFR, HDR and bitrate, read locally in milliseconds with no upload.
* **Audio & Silent-Podcast Guard**: missing or muted track, dead-air segments (tap to jump), leading silence, loudness, clipping, with optional chimes.
* **Safe Zones** overlay per platform and a **9:16 vs 16:9 fit/fill comparison**.
* **Readiness report** per platform: Ready / Caution / Action Needed, a "highest practical fidelity?" answer, compression and reach notes, and the choice to fix, skip, or publish anyway.
* **Guardrails**: confirmations, duplicate cooldown, idempotency, daily counters, spacing warnings, kill switch, watermark and re-upload flags, and server re-validation with ffprobe.
* **Audit log**: hash-chained and tamper-evident, exportable as CSV or JSONL.
* **Zero npm dependencies.** Node ≥ 20 only.

See **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** for the system design and guardrails, and **[docs/INTEGRATIONS.md](docs/INTEGRATIONS.md)** for connecting real APIs and webhooks.

## Quick start (local)

```bash
cd video-publisher
cp .env.example .env          # edit as needed; defaults = simulation mode
npm run dev                   # http://127.0.0.1:8787  (COOKIE_SECURE=false for local http)
```

On first start the server prints a **one-time generated passcode**. Change it with `npm run set-passcode` (prints an `APP_PASSCODE_HASH=` line for `.env`, or use `-- --store`).

Everything starts in **simulation mode**: the full pipeline runs, but nothing is posted. Put `#fail` or `#fail-instagram` in a caption to see failure logging and "Retry failed only".

```bash
npm test                      # rules engine, silence detection, signatures, TOTP
```

## Install on iPhone

1. Deploy behind HTTPS (required for service workers and Web Crypto on iOS). See the checklist in `docs/INTEGRATIONS.md`.
2. Open the URL in Safari → Share → **Add to Home Screen**.
3. Sign in once. The session lasts up to `SESSION_MAX_DAYS` and ends after `SESSION_IDLE_HOURS` of inactivity.

Tips: on iPhone, audio analysis runs on tap (or automatically in podcast mode) to save battery and memory. Files over ~220 MB use a real-time audio scan instead of a full decode.

## Layout

```
public/            frontend (no build step)
  index.html  css/app.css  sw.js  manifest.webmanifest  icons/
  js/app.js        UI controller: flow, confirm sheet, activity, drafts, settings
  js/platforms.js  platform specs, safe zones, presets + readiness rules engine (shared with the server)
  js/mp4.js        MP4/MOV box parser (codec, fps, VFR, HDR, bitrate) + quick fingerprint
  js/preflight.js  fast pre-check + frame heuristics (bars, watermark, text under UI)
  js/audio.js      silence/loudness analysis + chimes
  js/safezones.js  overlay + framing comparison drawing
  js/drafts.js     IndexedDB drafts (video stays on device)
  js/api.js        fetch/XHR client with CSRF
server/            backend
  server.js  auth.js  jobs.js  store.js  probe.js  config.js
  adapters/  simulate.js  webhook.js  tiktok.js  youtube.js  instagram.js
scripts/           set-passcode.js, totp-setup.js
test/              node:test suites
docs/              ARCHITECTURE.md, INTEGRATIONS.md
```

## Language & explainer videos

The UI is Arabic (right-to-left). Every feature card has a **▶ شرح** button that opens a short
explainer clip, and the **الشرح** tab lists them all. The clips live in `public/guide/*.mp4` and are
recorded from the real UI by driving the demo build:

```bash
node demo/build.mjs                                  # → demo/dist/ (single-file demo + guide/)
(cd demo/dist && python3 -m http.server 8799) &
VP_VIDS=/path/to/test-clips node demo/record-guides.cjs        # all scenes, or: … record-guides.cjs pick audio
```

The test clips are short local MP4s (`good_vertical.mp4`, `horizontal.mp4`, `podcast_silence.mp4`).

## Standalone demo

`node demo/build.mjs` bundles the real UI with `demo/mock-api.js` (an in-browser backend: same
guardrails, simulated publishing, hash-chained audit) into `demo/dist/video-publisher-demo.html`.
Nothing is posted from the demo.

## Honest limits

* Browser analysis is best-effort. Watermark and safe-zone detection are **heuristics** and are labelled as such. Loudness is RMS-based, not true LUFS. ffprobe on the server re-checks the actual uploaded bytes.
* Safe-zone rectangles approximate each app's current UI, which changes. Adjust them in `platforms.js`.
* Platform limits (durations, sizes, daily caps, API quotas) change often. They live in one file (`platforms.js`) plus `.env` overrides.
* The direct API adapters follow each platform's documented flow but must be verified against your own app credentials. Start with private or unlisted posts.
