// Instagram Graph API — Reels publishing (Business/Creator account linked to a Facebook Page).
// Flow: create REELS container with video_url → poll status_code → media_publish → permalink.
// Constraints worth knowing:
//  • Instagram downloads the video itself from video_url, so PUBLIC_BASE_URL must be reachable
//    over HTTPS from the internet (a signed, expiring link to this upload is used).
//    (Alternative: the resumable upload via rupload.facebook.com — not implemented here.)
//  • Limit: content_publishing_limit (query /{ig-user-id}/content_publishing_limit), rolling 24 h.
//  • Needs instagram_content_publish permission and an app in Live mode (App Review).
import { PublishError, call, redact } from './errors.js';

export async function publish(ctx) {
  const { text, emit, config, signedFileUrl } = ctx;
  const { userId, accessToken: token, graphVersion } = config.instagram;
  if (!userId || !token) throw new PublishError('auth', 'instagram_not_configured', 'Set IG_USER_ID and IG_ACCESS_TOKEN.', { retryable: false });
  if (!config.publicBaseUrl.startsWith('https://')) throw new PublishError('upload', 'public_https_required', 'PUBLIC_BASE_URL must be a public https:// URL for Instagram to fetch the video.', { retryable: false });
  const G = `https://graph.facebook.com/${graphVersion}`;
  const fail = (step, r) => {
    const e = (r.json && r.json.error) || {};
    return new PublishError(step, String(e.error_subcode || e.code || `http_${r.res.status}`), redact(e.error_user_msg || e.message || r.text.slice(0, 300)), { httpStatus: r.res.status, details: { fbtrace_id: e.fbtrace_id } });
  };

  emit('upload');
  const create = await call('upload', `${G}/${userId}/media`, {
    method: 'POST',
    body: new URLSearchParams({ media_type: 'REELS', video_url: config.publicBaseUrl + signedFileUrl, caption: text.caption, share_to_feed: 'true', access_token: token }),
  });
  if (!create.res.ok) throw fail('upload', create);
  const creationId = create.json.id;

  emit('processing');
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 5000));
    const st = await call('processing', `${G}/${creationId}?fields=status_code,status&access_token=${encodeURIComponent(token)}`);
    if (!st.res.ok) throw fail('processing', st);
    if (st.json.status_code === 'FINISHED') break;
    if (st.json.status_code === 'ERROR' || st.json.status_code === 'EXPIRED') throw new PublishError('processing', st.json.status_code, st.json.status || 'Container processing failed');
    if (i === 119) throw new PublishError('processing', 'status_timeout', 'Instagram did not finish processing within 10 minutes.');
  }

  emit('publish');
  const pub = await call('publish', `${G}/${userId}/media_publish`, { method: 'POST', body: new URLSearchParams({ creation_id: creationId, access_token: token }) });
  if (!pub.res.ok) throw fail('publish', pub);
  const mediaId = pub.json.id;
  const link = await call('publish', `${G}/${mediaId}?fields=permalink&access_token=${encodeURIComponent(token)}`);
  return { remoteId: mediaId, url: (link.json && link.json.permalink) || null };
}
