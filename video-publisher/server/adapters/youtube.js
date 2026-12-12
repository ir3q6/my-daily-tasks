// YouTube Data API v3 — resumable upload (videos.insert).
// Constraints worth knowing:
//  • Default quota is 10,000 units/day; one upload costs 1,600 → about 6 uploads/day.
//  • Projects that have not passed Google's API audit can only upload PRIVATE videos.
//  • There is no "Short" flag: vertical/square videos ≤ 3 min are classified as Shorts automatically.
//  • Titles ≤ 100 chars, descriptions ≤ 5,000 bytes, no "<" or ">".
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { PublishError, call } from './errors.js';
import { hashtagsIn } from '../../public/js/platforms.js';

let cached = { token: null, exp: 0 };
async function accessToken(cfg) {
  if (cached.token && cached.exp > Date.now() + 60e3) return cached.token;
  if (!cfg.clientId || !cfg.refreshToken) throw new PublishError('auth', 'youtube_not_configured', 'Set YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET and YOUTUBE_REFRESH_TOKEN.', { retryable: false });
  const { res, json } = await call('auth', 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, refresh_token: cfg.refreshToken, grant_type: 'refresh_token' }),
  });
  if (!res.ok) throw new PublishError('auth', (json && json.error) || 'token_refresh_failed', (json && json.error_description) || 'Google token refresh failed', { retryable: false });
  cached = { token: json.access_token, exp: Date.now() + json.expires_in * 1000 };
  return cached.token;
}

const gErr = (step, r) => {
  const e = r.json && r.json.error;
  const reason = e && e.errors && e.errors[0] && e.errors[0].reason;
  return new PublishError(step, reason || `http_${r.res.status}`, (e && e.message) || r.text.slice(0, 300), { httpStatus: r.res.status, retryable: !['quotaExceeded', 'uploadLimitExceeded', 'forbidden', 'invalidTitle', 'invalidDescription'].includes(reason) });
};

export async function publish(ctx) {
  const { pid, text, upload, emit, config } = ctx;
  const cfg = config.youtube;
  const token = await accessToken(cfg);
  emit('metadata');
  const tags = hashtagsIn(text.caption).map((t) => t.slice(1)).slice(0, 30);
  let description = text.caption;
  if (pid === 'youtube_shorts' && !/#shorts\b/i.test(description + text.title)) description += '\n#Shorts';
  const init = await call('metadata', 'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Length': String(upload.size), 'X-Upload-Content-Type': upload.mime || 'video/*' },
    body: JSON.stringify({
      snippet: { title: text.title.slice(0, 100), description: description.slice(0, 5000), tags, categoryId: cfg.categoryId },
      status: { privacyStatus: cfg.privacyStatus, selfDeclaredMadeForKids: false },
    }),
  });
  if (!init.res.ok) throw gErr('metadata', init);
  const session = init.res.headers.get('location');
  emit('upload');
  const put = await call('upload', session, {
    method: 'PUT',
    headers: { 'Content-Length': String(upload.size), 'Content-Type': upload.mime || 'video/*' },
    body: Readable.toWeb(fs.createReadStream(upload.path)),
    duplex: 'half',
  }, 6 * 3600e3);
  if (!put.res.ok) throw gErr('upload', put);
  emit('publish');
  const id = put.json && put.json.id;
  return { remoteId: id, url: pid === 'youtube_shorts' ? `https://youtube.com/shorts/${id}` : `https://youtu.be/${id}`, note: `Privacy: ${cfg.privacyStatus}` };
}
