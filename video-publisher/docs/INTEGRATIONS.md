# Connecting real platforms

Each platform runs in one of four modes, set in `.env`:

| Mode | What happens | Use when |
|---|---|---|
| `simulate` (default) | Realistic steps, delays and error codes; nothing is posted. Put `#fail` or `#fail-tiktok` in a caption to force a failure. | Learning the workflow, testing retry |
| `webhook` | Signed job sent to n8n / Make / your worker; it publishes and calls back | You already automate in n8n/Make, or want credentials outside this server |
| `direct` | Server calls the platform API itself (TikTok, YouTube, Instagram) | Fewest moving parts |
| `disabled` | Hidden from selection | Platforms you don't use |

```ini
PUBLISH_MODE=simulate
PUBLISH_MODE_YOUTUBE=direct
PUBLISH_MODE_TIKTOK=webhook
WEBHOOK_URL_TIKTOK=https://n8n.example.com/webhook/publish-tiktok
```

Recommended rollout: **simulate → one platform in private/unlisted mode → go live**, one platform at a time.

---

## 1. Webhook mode (n8n / Make / Zapier / custom)

### Request the server sends

`POST WEBHOOK_URL_<PLATFORM>` with these headers:

```
Content-Type: application/json
X-VP-Timestamp: 1765555200
X-VP-Signature: sha256=<hex HMAC-SHA256(WEBHOOK_SECRET, "<timestamp>.<raw body>")>
Idempotency-Key: job_…:tiktok:1
```

```json
{
  "event": "publish.requested",
  "jobId": "job_3f2a…", "platform": "tiktok", "attempt": 1,
  "orientation": "vertical",
  "title": "First caption line", "caption": "Full caption #tags",
  "file": { "name": "clip.mp4", "size": 48213211, "mime": "video/mp4", "sha256": "…",
            "url": "https://publish.example.com/api/files/up_…?exp=…&sig=…", "expiresInMinutes": 120 },
  "callbackUrl": "https://publish.example.com/api/callbacks/publish",
  "sentAt": "2026-12-12T18:00:00.000Z"
}
```

### Expected response

* `200 {"status":"success","remoteId":"…","url":"https://…"}`: finished synchronously.
* `202` or `200 {"status":"accepted"}`: working; call back later. The job waits up to `CALLBACK_TIMEOUT_MINUTES`.
* `200 {"status":"failed","step":"upload","code":"…","message":"…"}`, or any 4xx/5xx: logged as a failure. 5xx and 429 are marked retryable.

### Callback

`POST callbackUrl`, signed the same way:

```json
{ "jobId": "job_…", "platform": "tiktok", "attempt": 1,
  "status": "success",                 // or "failed" or "progress"
  "remoteId": "7412…", "url": "https://www.tiktok.com/@you/video/7412…",
  "step": "publish", "code": "spam_risk_too_many_posts", "message": "…" }   // failure fields
```

### n8n outline

1. **Webhook** node (POST, "Respond: Immediately" with `{"status":"accepted"}`, raw body enabled).
2. **Code** node: verify the signature (and reject anything older than 5 min):
   ```js
   const crypto = require('crypto');
   const ts = $json.headers['x-vp-timestamp'];
   const want = 'sha256=' + crypto.createHmac('sha256', $env.VP_WEBHOOK_SECRET).update(`${ts}.${$json.rawBody}`).digest('hex');
   if (want !== $json.headers['x-vp-signature'] || Math.abs(Date.now()/1000 - ts) > 300) throw new Error('bad signature');
   return [{ json: JSON.parse($json.rawBody) }];
   ```
3. **HTTP Request**: GET `file.url` as binary. Compare SHA-256 to `file.sha256`.
4. Platform node / HTTP requests (TikTok, Instagram, LinkedIn, …), using credentials stored in n8n.
5. **Code + HTTP Request**: sign and POST the callback, on both the success and the error branch (use n8n's Error Trigger or "Continue on fail").

`PUBLIC_BASE_URL` must be reachable from the automation. A private n8n on the same host can use `http://127.0.0.1:8787`.

---

## 2. Direct mode: per platform

### YouTube / YouTube Shorts: `server/adapters/youtube.js`

Setup: Google Cloud project → enable **YouTube Data API v3** → OAuth client (Web) → get a **refresh token** with scope `https://www.googleapis.com/auth/youtube.upload` (OAuth Playground works for a single user) → set `YOUTUBE_CLIENT_ID/SECRET/REFRESH_TOKEN`.

Real-world constraints:
* **Quota**: 10,000 units/day by default. An upload has historically cost 1,600 units, which is **about 6 uploads/day**, so the guardrail default is 6. Request a quota increase for more, and check the current cost in Google's quota calculator.
* **Unverified projects upload as private only** (projects created after mid-2020 that have not passed Google's compliance audit). Keep `YOUTUBE_PRIVACY_STATUS=private` until you are audited.
* **No Shorts flag** in the API: vertical or square videos ≤ 3 min become Shorts automatically. The adapter appends `#Shorts` to the description for the Shorts target.
* Titles ≤ 100 characters; no `<` or `>`. Videos over 15 min need a phone-verified channel (toggle it in Settings).
* Refresh tokens for apps in "Testing" publishing status expire after 7 days. Publish the OAuth consent screen ("In production") for a long-lived token.

### TikTok: `server/adapters/tiktok.js`

Setup: TikTok for Developers → app with **Content Posting API** + **Login Kit** → scope `video.publish` → user OAuth → `TIKTOK_CLIENT_KEY/SECRET/REFRESH_TOKEN`.

Real-world constraints:
* **Unaudited apps can only post `SELF_ONLY` (private)**. The audit requires TikTok's UX rules: showing the creator's nickname, a privacy dropdown chosen by the user (no default), interaction toggles, and explicit consent.
* Call `creator_info/query` before every post. `privacy_level` must be one of the returned options, and the duration must be ≤ `max_video_post_duration_sec`. The adapter does both.
* Creators have a **daily post cap (around 15/day, shared across all API clients)**, and the `init` endpoint is rate-limited per user token.
* Chunked upload: chunks of 5–64 MB; the final chunk may be up to 128 MB. The upload URL expires after about an hour.
* Alternative: `PULL_FROM_URL` requires domain verification of `PUBLIC_BASE_URL`.

### Instagram Reels: `server/adapters/instagram.js`

Setup: Instagram **Business or Creator** account linked to a Facebook Page → Meta app with `instagram_basic` + `instagram_content_publish` (+ `pages_show_list`) → long-lived token → `IG_USER_ID`, `IG_ACCESS_TOKEN`.

Real-world constraints:
* Instagram **downloads** the video from `video_url`, so `PUBLIC_BASE_URL` must be **public HTTPS**. A signed, expiring link to just that file is used. (The resumable upload via `rupload.facebook.com` avoids exposing the file; it is not implemented yet.)
* Flow: create a `REELS` container → poll `status_code` until `FINISHED` (often 30 s–several min) → `media_publish`.
* **Publishing limit**: rolling 24 h `content_publishing_limit` (query `/{ig-user-id}/content_publishing_limit`; the guardrail default here is a conservative 50).
* Reels spec: MP4/MOV, H.264/HEVC, AAC ≤ 48 kHz, 23–60 fps, 3 s–15 min, max 1920 px wide; the conservative file-size figure used here is 300 MB.
* Long-lived tokens expire after about 60 days. Refresh them, or use a System User token.
* The API cannot add licensed music. Content with other apps' watermarks gets less distribution.

### Facebook Reels, LinkedIn, X, Threads, Pinterest… (extension platforms)

Add an entry to `PLATFORMS` in `public/js/platforms.js` (specs, safe zones, limits). Then set `PUBLISH_MODE_<ID>=webhook` and `WEBHOOK_URL_<ID>`. No other code changes are needed. `facebook_reels` is included as a worked example.

Notes for common additions:
* **Facebook Reels** (Graph API `/{page-id}/video_reels`, 3–90 s, upload_phase start → upload → finish).
* **LinkedIn** (Posts API + Videos API, multipart upload, organization or member scope; strict app review).
* **X/Twitter** (media upload v2 chunked INIT/APPEND/FINALIZE; video posting needs a paid API tier).
* **Threads** (Threads API container flow, similar to Instagram).
* **Pinterest** (v5 media upload → create pin with `video_id`; business account).

---

## 3. Production deployment checklist

- [ ] `NODE_ENV=production`, `COOKIE_SECURE=true`, HTTPS only (Caddy: `publish.example.com { reverse_proxy 127.0.0.1:8787 }`). Set `TRUST_PROXY=true` behind a proxy.
- [ ] `npm run set-passcode` (≥ 10 characters) and optionally `npm run totp-setup`.
- [ ] Back up `data/` (db.json, audit.jsonl, secrets.json). Keep `data/` and `.env` out of git (already in `.gitignore`).
- [ ] Install `ffprobe` on the server (`apt install ffmpeg`) for authoritative re-validation.
- [ ] Set `WEBHOOK_SECRET` in both places when using webhooks.
- [ ] Keep platform privacy at private/unlisted until each integration is verified, then switch.
- [ ] Optional: put the app behind Tailscale and expose only `/api/files/` and `/api/callbacks/` publicly.
