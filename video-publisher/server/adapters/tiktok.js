// TikTok Content Posting API — Direct Post with FILE_UPLOAD.
// Docs: developers.tiktok.com/doc/content-posting-api-reference-direct-post
// Constraints worth knowing:
//  • Needs an approved app with the video.publish scope and a user refresh token.
//  • Until your app passes TikTok's audit, posts can ONLY be private (SELF_ONLY).
//  • privacy_level must be one of creator_info.privacy_level_options; query it every time.
//  • Chunks: 5–64 MB (last chunk may be up to 128 MB); files < 5 MB go in one chunk.
//  • Creators have a daily post cap (~15/day across all API clients).
import fs from 'node:fs/promises';
import { PublishError, call } from './errors.js';

const API = 'https://open.tiktokapis.com';
let cached = { token: null, exp: 0 };

async function accessToken(cfg) {
  if (cached.token && cached.exp > Date.now() + 60e3) return cached.token;
  if (!cfg.clientKey || !cfg.refreshToken) throw new PublishError('auth', 'tiktok_not_configured', 'Set TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET and TIKTOK_REFRESH_TOKEN.', { retryable: false });
  const { res, json } = await call('auth', `${API}/v2/oauth/token/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_key: cfg.clientKey, client_secret: cfg.clientSecret, grant_type: 'refresh_token', refresh_token: cfg.refreshToken }),
  });
  if (!res.ok || !json || !json.access_token) throw new PublishError('auth', (json && json.error) || 'token_refresh_failed', (json && json.error_description) || 'TikTok token refresh failed', { retryable: false });
  cached = { token: json.access_token, exp: Date.now() + json.expires_in * 1000 };
  return cached.token;
}

const check = (step, r) => {
  const err = r.json && r.json.error;
  if (!r.res.ok || (err && err.code && err.code !== 'ok')) throw new PublishError(step, (err && err.code) || `http_${r.res.status}`, (err && err.message) || r.text.slice(0, 300), { httpStatus: r.res.status, details: err && { log_id: err.log_id } });
  return r.json.data;
};

export async function publish(ctx) {
  const { text, upload, emit, config } = ctx;
  const token = await accessToken(config.tiktok);
  const H = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=UTF-8' };

  emit('metadata');
  const info = check('metadata', await call('metadata', `${API}/v2/post/publish/creator_info/query/`, { method: 'POST', headers: H }));
  const privacy = info.privacy_level_options.includes(config.tiktok.privacyLevel) ? config.tiktok.privacyLevel : 'SELF_ONLY';
  if (ctx.durationSec && info.max_video_post_duration_sec && ctx.durationSec > info.max_video_post_duration_sec)
    throw new PublishError('metadata', 'duration_over_creator_limit', `This creator can post up to ${info.max_video_post_duration_sec}s.`, { retryable: false });

  const size = upload.size;
  const CH = 10 * 1024 * 1024;
  const chunkSize = size < 5 * 1024 * 1024 ? size : CH;
  const total = Math.max(1, Math.floor(size / chunkSize));
  const init = check('upload', await call('upload', `${API}/v2/post/publish/video/init/`, {
    method: 'POST', headers: H,
    body: JSON.stringify({
      post_info: { title: text.caption.slice(0, 2200), privacy_level: privacy, disable_duet: false, disable_comment: false, disable_stitch: false, video_cover_timestamp_ms: 1000 },
      source_info: { source: 'FILE_UPLOAD', video_size: size, chunk_size: chunkSize, total_chunk_count: total },
    }),
  }));

  emit('upload');
  const fh = await fs.open(upload.path, 'r');
  try {
    for (let i = 0; i < total; i++) {
      const start = i * chunkSize;
      const end = i === total - 1 ? size : start + chunkSize; // last chunk takes the remainder
      const buf = Buffer.alloc(end - start);
      await fh.read(buf, 0, buf.length, start);
      const r = await call('upload', init.upload_url, { method: 'PUT', headers: { 'Content-Type': upload.mime || 'video/mp4', 'Content-Range': `bytes ${start}-${end - 1}/${size}` }, body: buf }, 300000);
      if (!r.res.ok) throw new PublishError('upload', `chunk_http_${r.res.status}`, `Chunk ${i + 1}/${total} failed: ${r.text.slice(0, 200)}`);
      emit('upload', { progress: (i + 1) / total });
    }
  } finally {
    await fh.close();
  }

  emit('processing');
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 5000));
    const st = check('processing', await call('processing', `${API}/v2/post/publish/status/fetch/`, { method: 'POST', headers: H, body: JSON.stringify({ publish_id: init.publish_id }) }));
    if (st.status === 'PUBLISH_COMPLETE') {
      const id = (st.publicaly_available_post_id || [])[0];
      return { remoteId: id ? String(id) : init.publish_id, url: id ? `https://www.tiktok.com/video/${id}` : null, note: privacy === 'SELF_ONLY' ? 'Posted as private (SELF_ONLY).' : undefined };
    }
    if (st.status === 'FAILED') throw new PublishError('publish', st.fail_reason || 'publish_failed', `TikTok processing failed: ${st.fail_reason}`);
  }
  throw new PublishError('processing', 'status_timeout', 'TikTok did not finish processing within 10 minutes.');
}
