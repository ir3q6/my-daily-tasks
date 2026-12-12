// Generic automation adapter (n8n / Make / Zapier / your own worker).
// POSTs a signed JSON job to the webhook. The automation downloads the file from a signed,
// expiring URL, publishes it with credentials stored in the automation, then calls back.
//
// Response contract:
//   200 {"status":"success","remoteId":"…","url":"…"}           → done synchronously
//   200/202 {"status":"accepted"} (or empty 202)                 → wait for callback
//   4xx/5xx or {"status":"failed","code":"…","message":"…","step":"…"} → failure
import { PublishError, call } from './errors.js';
import { signBody } from '../auth.js';

export async function publish(ctx) {
  const { pid, job, text, upload, emit, config, signedFileUrl, attemptNo } = ctx;
  const url = config.webhookUrls[pid];
  if (!url) throw new PublishError('auth', 'webhook_not_configured', `Set WEBHOOK_URL_${pid.toUpperCase()} (or WEBHOOK_URL) in .env`, { retryable: false });
  if (!config.publicBaseUrl) throw new PublishError('upload', 'public_base_url_missing', 'Set PUBLIC_BASE_URL so the automation can download the file.', { retryable: false });
  emit('upload');
  const payload = {
    event: 'publish.requested',
    jobId: job.id,
    platform: pid,
    attempt: attemptNo,
    orientation: job.orientation,
    title: text.title,
    caption: text.caption,
    file: { name: upload.name, size: upload.size, mime: upload.mime, sha256: upload.sha256, url: config.publicBaseUrl + signedFileUrl, expiresInMinutes: config.signedUrlMinutes },
    callbackUrl: config.publicBaseUrl + '/api/callbacks/publish',
    sentAt: new Date().toISOString(),
  };
  const body = JSON.stringify(payload);
  const ts = Math.floor(Date.now() / 1000);
  const { res, json, text: raw } = await call('upload', url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-VP-Timestamp': String(ts), 'X-VP-Signature': signBody(ts, body), 'Idempotency-Key': `${job.id}:${pid}:${attemptNo}` },
    body,
  }, 30000);
  if (!res.ok) throw new PublishError('upload', `webhook_http_${res.status}`, `Automation responded ${res.status}: ${raw.slice(0, 300)}`, { httpStatus: res.status, retryable: res.status >= 500 || res.status === 429 });
  if (json && json.status === 'failed') throw new PublishError(json.step || 'publish', json.code || 'automation_failed', json.message || 'Automation reported failure');
  if (json && json.status === 'success') return { remoteId: json.remoteId, url: json.url };
  emit('awaiting_callback');
  return { pending: true };
}
