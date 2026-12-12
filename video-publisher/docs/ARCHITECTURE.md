# Architecture

A private, single-user system with two layers that never share secrets:

```
 ┌───────────────────────── iPhone (Safari PWA) / desktop browser ─────────────────────────┐
 │  (a) FRONTEND — public/                                                                  │
 │   • Video picker · orientation selector · presets · platform toggles                    │
 │   • Fast Pre-Check  (mp4.js: reads only box headers + moov via Blob.slice — no upload)   │
 │   • Frame sampler   (preflight.js: baked-in bars · static-watermark · text under UI)     │
 │   • Audio guard     (audio.js: decode → 50 ms RMS → dead air, muted, loudness, clipping) │
 │   • Rules engine    (platforms.js: per-platform Ready / Caution / Action Needed)         │
 │   • Safe-zone overlay + 9:16 vs 16:9 fit/fill comparison (safezones.js)                  │
 │   • Confirm sheet · checklist · drafts (IndexedDB, on-device) · chimes                   │
 │   • Activity: per-platform status, failure detail, "retry failed only", audit trail      │
 └───────────────▲───────────────────────────────────────────────┬─────────────────────────┘
                 │ HTTPS · HttpOnly SameSite=Strict cookie + CSRF │ PUT /api/uploads (streamed)
                 │ JSON API (no secrets ever sent to the browser) │ POST /api/jobs
 ┌───────────────┴───────────────────────────────────────────────▼─────────────────────────┐
 │  (b) BACKEND — server/  (Node ≥ 20, zero npm dependencies)                              │
 │   auth.js     scrypt passcode · optional TOTP · hashed session tokens · login lockout   │
 │   server.js   router · CSP/HSTS headers · upload (sha256 + magic bytes) · Range files   │
 │   jobs.js     GUARDRAILS → job → per-platform tasks → adapters · retry · schedule       │
 │   probe.js    ffprobe re-validation of the *uploaded* bytes (if installed)               │
 │   store.js    db.json (atomic writes) · audit.jsonl (append-only, SHA-256 hash chain)    │
 │   adapters/   simulate │ webhook (n8n/Make) │ direct: tiktok · youtube · instagram       │
 └───────┬───────────────────────────────┬──────────────────────────────────┬──────────────┘
         │ signed JSON + HMAC            │ direct API calls                  │ signed, expiring
         ▼                               ▼ (tokens in .env only)             │ file URL
 ┌────────────────────┐          ┌─────────────────────┐                    │
 │ n8n / Make / worker│──────────▶ TikTok · YouTube ·  │◀───────────────────┘
 │ holds its own creds│ callback │ Instagram · FB · …  │  (Instagram fetches video_url)
 └─────────┬──────────┘   HMAC   └─────────────────────┘
           └──────────── POST /api/callbacks/publish ───▶ backend
```

## Publish sequence

1. **Pick** → Fast Pre-Check runs locally in ~50–200 ms (dimensions, duration, codec, fps, VFR, HDR, bitrate, audio track). Nothing is uploaded, so it costs no mobile data.
2. **Fingerprint** (SHA-256 of size + first/middle/last 2 MB) → `POST /api/guard/check` warns early about duplicates.
3. **Deep checks**: frame sampling (8 frames) and audio analysis (automatic on desktop and in podcast mode, one tap on iPhone to save battery and memory).
4. **Readiness** is recomputed on every change (orientation, platforms, caption, checklist).
5. **Publish** → confirm sheet lists every warning, duplicate, daily-limit and spacing issue. Each one needs its own explicit acknowledgement.
6. **Upload**: `GET /api/uploads/lookup` reuses identical bytes already on the server; otherwise a streamed `PUT` with progress. The server hashes the file, checks magic bytes and stores it outside the web root.
7. **`POST /api/jobs`** with an `Idempotency-Key`. The server **re-runs every guardrail** and re-evaluates readiness against ffprobe metadata. If ffprobe finds something the browser missed, it answers `428` and the confirm sheet reopens with the server's findings.
8. Platforms run in parallel. Each one records attempts, steps, an error `{step, code, message, httpStatus, retryable}` and a payload snapshot.
9. **Retry failed only**: the server refuses to retry a platform that succeeded.

## Guardrails (all enforced server-side; the UI mirrors them)

| Risk | Guard | Override |
|---|---|---|
| Unauthorized access | scrypt passcode, optional TOTP, per-IP exponential lockout plus a global ceiling, HttpOnly/Secure/SameSite=Strict cookie, CSRF token + Origin check, idle and absolute session expiry, "sign out all devices" | — |
| Publishing with warnings | `428 confirmation_required` unless `warningsAcknowledged` | Checkbox in the confirm sheet |
| Action Needed platform | `428 override_required` unless that platform has `override: true` | "Publish anyway" toggle **and** a second checkbox |
| Client lying / missed issue | Server re-evaluates with ffprobe metadata and takes the worse result | Same as above |
| Duplicate file / identical payload | `409 duplicate` within `DUPLICATE_COOLDOWN_HOURS` (SHA-256 + fingerprint, per platform) | Written reason (≥ 4 chars), logged |
| Double tap / flaky network | `Idempotency-Key` returns the original job; button disabled while busy | — |
| Rate limits / spam flags | Rolling 24 h per-platform counter → `429 daily_limit`; warning at 80%; min-spacing warning | Checkbox, logged |
| Panic | Kill switch (`423`) blocks new posts and holds scheduled ones | Settings toggle |
| Re-uploads and watermarks | File-name heuristics, static-corner-logo heuristic, "original content" attestation | Checklist |
| Bad files | Extension allowlist + magic bytes, size cap, ffprobe | — |
| Re-posting after a crash | Tasks that were running at restart become `server_restarted` failures that tell you to check the platform before retrying | — |
| Tampered history | Hash-chained audit log + `/api/audit/verify` | — |

## Data model (`data/db.json`)

```jsonc
{
  "settings": { "killSwitch": false, "youtubeVerified": false },
  "sessions": { "<sha256(token)>": { "csrf": "…", "created": 0, "lastSeen": 0 } },
  "uploads":  { "up_…": { "name", "size", "sha256", "fingerprint", "path", "probe": {…}, "jobIds": [] } },
  "jobs": {
    "job_…": {
      "orientation": "vertical", "podcastMode": true, "scheduledAt": null, "status": "partial",
      "upload": {…}, "meta": {…}, "serverMeta": {…}, "audio": {…}, "thumb": "data:…",
      "checklist": {…}, "copy": { "caption", "title", "overrides": {} },
      "overrides": { "warningsAcknowledged", "publishAnyway": [], "duplicate": { "reason" }, "limit": [] },
      "platforms": {
        "tiktok": { "status": "failed", "mode": "webhook", "overridden": true,
                    "readiness": { "status": "caution", "issues": [] },
                    "attempts": [{ "n": 1, "steps": [], "error": { "step": "upload", "code": "…" }, "payload": {…} }] }
      }
    }
  }
}
```

Per-platform outcome shown in the log: `success` · `warning-override` (published although readiness was Caution or Action Needed) · `failed` · `pending` · `cancelled`.

## Why this split

* **Secrets never reach the phone.** The browser only holds a session cookie it cannot read (HttpOnly). Platform tokens live in `.env` (direct mode) or inside your automation (webhook mode).
* **Analysis happens before upload.** Mobile data and time are spent only on files that passed, or that you deliberately overrode.
* **One rules engine.** `platforms.js` runs in both the browser and Node, so the UI and the server always agree on what "Ready" means.
* **Zero dependencies.** Less supply-chain risk for an app that holds social-media credentials.

## Extra ideas (roadmap)

* **Private network first**: run the app on Tailscale/WireGuard. Expose only `/api/files/*` (signed) and `/api/callbacks/publish` publicly, for Instagram's fetcher and your automation.
* **Passkeys (WebAuthn)** instead of a passcode: Face ID unlock in the PWA.
* **Platform-native first comment, cover-frame picker, and thumbnail A/B notes** per platform.
* **True LUFS** (ITU-R BS.1770 K-weighting) in an AudioWorklet, with a loudness-normalization preview.
* **Server-side auto-fix**: one-tap ffmpeg remux to fast-start, AAC re-encode, or crop/pad to 1080×1920 for "Action Needed" files.
* **OCR safe-zone check** (Tesseract.js / Vision) to detect real text under UI zones instead of an edge-density heuristic.
* **Posting-time hints** from your own success history in the audit log.
* **Web Push** (iOS 16.4+ home-screen PWAs) when a background or scheduled publish finishes.
* **Resumable chunked uploads** (tus protocol) for multi-GB files over flaky cellular connections.
* **Audit log rotation** with signed daily checkpoints exported off-box.
