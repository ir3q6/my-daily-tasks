// Simulated platform: exercises the full pipeline (steps, failures, retry) without touching real accounts.
// Force a failure by putting  #fail  (all platforms) or  #fail-tiktok  (one platform) in the caption.
import { PublishError } from './errors.js';

const FAILS = {
  tiktok: [
    ['upload', 'upload_chunk_failed', 'Chunk 3/5 upload timed out (HTTP 504).'],
    ['publish', 'spam_risk_too_many_posts', 'The daily post cap for this creator has been reached.'],
    ['metadata', 'privacy_level_option_mismatch', 'privacy_level must be one of creator_info.privacy_level_options.'],
  ],
  instagram: [
    ['processing', '2207026', 'The video format is not supported (container processing ERROR).'],
    ['publish', '9007', 'Media ID is not available — container not FINISHED yet.'],
    ['upload', 'video_url_unreachable', 'Instagram could not download video_url (HTTP 403).'],
  ],
  youtube_shorts: [
    ['upload', 'quotaExceeded', 'The request cannot be completed because you have exceeded your quota.'],
    ['metadata', 'invalidTitle', 'The request metadata specifies an invalid video title.'],
  ],
  youtube: [
    ['upload', 'uploadLimitExceeded', 'The user has exceeded the number of videos they may upload.'],
    ['auth', 'invalid_grant', 'Token has been expired or revoked.'],
  ],
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function publish(ctx) {
  const { pid, text, emit, config } = ctx;
  const forced = /(^|\s)#fail(\s|$)/i.test(text.caption) || new RegExp(`#fail-${pid}\\b`, 'i').test(text.caption);
  const random = Math.random() < config.simulateFailRate;
  const failure = forced || random ? (FAILS[pid] || [['publish', 'simulated_error', 'Simulated failure']])[Math.floor(Math.random() * (FAILS[pid] || [1]).length)] : null;
  for (const step of ['upload', 'metadata', 'processing', 'publish']) {
    emit(step);
    await sleep(500 + Math.random() * 1200);
    if (failure && failure[0] === step) throw new PublishError(step, failure[1], failure[2], { details: { simulated: true, forced } });
  }
  if (failure) throw new PublishError(failure[0], failure[1], failure[2], { details: { simulated: true, forced } });
  const remoteId = 'sim_' + Math.random().toString(36).slice(2, 10);
  return { remoteId, url: null, note: 'Simulated — nothing was posted.' };
}
