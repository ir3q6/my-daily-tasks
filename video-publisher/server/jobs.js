import crypto from 'node:crypto';
import fs from 'node:fs';
import { config } from './config.js';
import { db, save, audit } from './store.js';
import { signFileUrl } from './auth.js';
import { adapterFor, PublishError } from './adapters/index.js';
import { PLATFORMS, evaluatePlatform, textFor } from '../public/js/platforms.js';
import { ffprobe } from './probe.js';

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const id = (p) => p + '_' + crypto.randomBytes(8).toString('hex');
const HOUR = 3600e3;
const LIVE = ['queued', 'scheduled', 'running', 'awaiting_callback', 'success'];

class GuardError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    Object.assign(this, { status, code, extra });
  }
}
export { GuardError };

export const payloadHash = (fileHash, pid, text) => sha([fileHash, pid, (text.title || '').trim(), (text.caption || '').trim().replace(/\s+/g, ' ')].join('|'));

// ---------- Guard helpers ----------
export function counters() {
  const now = Date.now();
  const out = {};
  for (const pid of Object.keys(PLATFORMS)) out[pid] = { count24h: 0, limit: config.dailyLimits[pid], lastAt: null, mode: config.modes[pid] };
  for (const job of Object.values(db.jobs)) {
    for (const [pid, t] of Object.entries(job.platforms)) {
      if (!out[pid]) continue;
      const at = t.startedAt || job.createdAt;
      if (['running', 'awaiting_callback', 'success'].includes(t.status) && now - at < 24 * HOUR && t.mode !== 'simulate') out[pid].count24h++;
      if (t.status === 'success' && t.mode !== 'simulate' && (!out[pid].lastAt || t.finishedAt > out[pid].lastAt)) out[pid].lastAt = t.finishedAt;
      // Simulated posts are counted separately so tests don't eat the real budget
      if (t.mode === 'simulate' && ['running', 'success'].includes(t.status) && now - at < 24 * HOUR) out[pid].simulated24h = (out[pid].simulated24h || 0) + 1;
    }
  }
  return out;
}

/** Finds earlier publishes of the same file / identical payload to the same platform within the cooldown. */
export function findDuplicates({ sha256, fingerprint, platforms }) {
  const since = Date.now() - config.duplicateCooldownHours * HOUR;
  const dups = [];
  for (const job of Object.values(db.jobs)) {
    if (job.createdAt < since) continue;
    const sameFile = (sha256 && job.upload.sha256 === sha256) || (fingerprint && job.upload.fingerprint === fingerprint);
    if (!sameFile) continue;
    for (const p of platforms) {
      const t = job.platforms[p.id || p];
      if (!t || !LIVE.includes(t.status)) continue;
      const kind = p.payloadHash && t.payloadHash === p.payloadHash ? 'identical_payload' : 'same_file';
      dups.push({ platform: p.id || p, jobId: job.id, at: job.createdAt, status: t.status, kind });
    }
  }
  return dups;
}

function spacingWarnings(pids) {
  const c = counters();
  const out = [];
  for (const pid of pids) {
    const last = c[pid] && c[pid].lastAt;
    if (last && Date.now() - last < config.minSpacingMinutes * 60e3) out.push({ platform: pid, code: 'spacing', msg: `Last ${PLATFORMS[pid].name} post was ${Math.round((Date.now() - last) / 60e3)} min ago — rapid-fire posting can look automated.` });
  }
  return out;
}

export function guardCheck({ fingerprint, sha256, platforms = [] }) {
  const c = counters();
  const limits = platforms
    .map((p) => p.id || p)
    .filter((pid) => c[pid])
    .map((pid) => ({ platform: pid, ...c[pid], level: c[pid].count24h >= c[pid].limit ? 'block' : c[pid].count24h >= c[pid].limit * 0.8 ? 'warn' : 'ok' }));
  return {
    killSwitch: db.settings.killSwitch,
    duplicates: findDuplicates({ fingerprint, sha256, platforms }),
    limits,
    spacing: spacingWarnings(platforms.map((p) => p.id || p)),
    cooldownHours: config.duplicateCooldownHours,
  };
}

// ---------- Job creation ----------
async function serverMeta(upload) {
  if (upload.probe === undefined) {
    upload.probe = await ffprobe(upload.path);
    save();
  }
  return upload.probe && !upload.probe.error ? upload.probe : null;
}

const RANK = { ready: 0, caution: 1, action: 2 };

export async function createJob(body, { idempotencyKey } = {}) {
  if (idempotencyKey && db.idempotency[idempotencyKey]) {
    const prior = db.jobs[db.idempotency[idempotencyKey].jobId];
    if (prior) return { job: prior, replay: true, warnings: [] };
  }
  if (db.settings.killSwitch) throw new GuardError(423, 'kill_switch', 'Publishing is paused (kill switch is on). Turn it off in Settings.');

  const upload = db.uploads[body.uploadId];
  if (!upload || !fs.existsSync(upload.path)) throw new GuardError(404, 'upload_missing', 'Upload not found — re-upload the file.');
  const orientation = body.orientation === 'horizontal' ? 'horizontal' : 'vertical';
  const selected = (body.platforms || []).filter((p) => PLATFORMS[p.id]);
  if (!selected.length) throw new GuardError(400, 'no_platforms', 'Select at least one platform.');
  for (const p of selected) if (config.modes[p.id] === 'disabled' || !adapterFor(p.id, config.modes[p.id])) throw new GuardError(400, 'platform_disabled', `${PLATFORMS[p.id].name} is not configured on the server (mode: ${config.modes[p.id]}).`);

  const pre = body.preflight || {};
  const conf = body.confirmations || {};
  const copy = body.copy || {};
  const ctx = { orientation, podcastMode: !!body.podcastMode, copy, originalContent: body.checklist ? !!body.checklist.original : undefined, fileName: upload.name, youtubeVerified: db.settings.youtubeVerified };

  // 1) Readiness: re-evaluate on the server, with ffprobe metadata when available, and take the worse result.
  const sMeta = await serverMeta(upload);
  const readiness = {};
  for (const p of selected) {
    const client = (pre.readiness && pre.readiness[p.id]) || { status: 'action', issues: [{ level: 'action', code: 'no_preflight', msg: 'No pre-flight report was sent.' }] };
    const meta = { ...(pre.meta || {}), ...(sMeta || {}), size: upload.size };
    const server = evaluatePlatform(p.id, meta, pre.audio || {}, pre.frames || {}, ctx);
    const worst = RANK[server.status] > RANK[client.status] ? server : client;
    const extra = server.issues.filter((i) => i.level !== 'info' && !(client.issues || []).some((c) => c.code === i.code));
    readiness[p.id] = { status: worst.status, issues: [...(client.issues || []), ...extra.map((i) => ({ ...i, source: 'server' }))], serverChecked: !!sMeta };
  }
  const flagged = selected.filter((p) => readiness[p.id].status !== 'ready');
  if (flagged.length && !conf.warningsAcknowledged) throw new GuardError(428, 'confirmation_required', 'Some platforms have warnings. Review and confirm to continue.', { readiness });
  const needOverride = selected.filter((p) => readiness[p.id].status === 'action' && !p.override);
  if (needOverride.length) throw new GuardError(428, 'override_required', `Action needed on ${needOverride.map((p) => PLATFORMS[p.id].name).join(', ')}. Fix the file, deselect, or choose "Publish anyway".`, { readiness, platforms: needOverride.map((p) => p.id) });

  // 2) Duplicates
  const texts = {};
  for (const p of selected) texts[p.id] = textFor(p.id, copy);
  const dups = findDuplicates({ sha256: upload.sha256, fingerprint: upload.fingerprint, platforms: selected.map((p) => ({ id: p.id, payloadHash: payloadHash(upload.sha256, p.id, texts[p.id]) })) });
  const reason = String(conf.duplicateOverrideReason || '').trim();
  if (dups.length && reason.length < 4) throw new GuardError(409, 'duplicate', `This file was already sent to ${[...new Set(dups.map((d) => PLATFORMS[d.platform].name))].join(', ')} in the last ${config.duplicateCooldownHours} h.`, { duplicates: dups });

  // 3) Daily limits
  const c = counters();
  const over = selected.filter((p) => config.modes[p.id] !== 'simulate' && c[p.id].count24h >= c[p.id].limit);
  if (over.length && !conf.limitOverride) throw new GuardError(429, 'daily_limit', `Daily limit reached for ${over.map((p) => PLATFORMS[p.id].name).join(', ')} — posting more risks rate limits or spam flags.`, { limits: over.map((p) => ({ platform: p.id, ...c[p.id] })) });

  // 4) Create
  const now = Date.now();
  const scheduledAt = body.scheduledAt ? Date.parse(body.scheduledAt) : null;
  if (scheduledAt && (isNaN(scheduledAt) || scheduledAt < now - 60e3)) throw new GuardError(400, 'bad_schedule', 'Scheduled time must be in the future.');
  const job = {
    id: id('job'),
    createdAt: now,
    scheduledAt: scheduledAt && scheduledAt > now + 30e3 ? scheduledAt : null,
    status: 'queued',
    orientation,
    podcastMode: !!body.podcastMode,
    upload: { id: upload.id, name: upload.name, size: upload.size, sha256: upload.sha256, fingerprint: upload.fingerprint },
    thumb: typeof pre.thumb === 'string' && pre.thumb.length < 30000 ? pre.thumb : null,
    meta: pre.meta || null,
    serverMeta: sMeta,
    audio: pre.audio ? { ...pre.audio, envelope: undefined } : null,
    checklist: body.checklist || {},
    overrides: {
      warningsAcknowledged: !!conf.warningsAcknowledged,
      publishAnyway: selected.filter((p) => p.override && readiness[p.id].status === 'action').map((p) => p.id),
      duplicate: dups.length ? { reason, duplicates: dups } : null,
      limit: over.length ? over.map((p) => p.id) : null,
    },
    copy: { caption: copy.caption || '', title: copy.title || '', overrides: copy.overrides || {} },
    platforms: {},
  };
  for (const p of selected) {
    job.platforms[p.id] = {
      status: job.scheduledAt ? 'scheduled' : 'queued',
      mode: config.modes[p.id],
      readiness: readiness[p.id],
      overridden: readiness[p.id].status !== 'ready',
      text: texts[p.id],
      payloadHash: payloadHash(upload.sha256, p.id, texts[p.id]),
      attempts: [],
    };
  }
  db.jobs[job.id] = job;
  if (idempotencyKey) db.idempotency[idempotencyKey] = { jobId: job.id, at: now };
  upload.jobIds = [...(upload.jobIds || []), job.id];
  save();

  audit('publish.requested', {
    jobId: job.id,
    file: job.upload.name,
    sha256: upload.sha256,
    orientation,
    platforms: selected.map((p) => p.id),
    readiness: Object.fromEntries(selected.map((p) => [p.id, { status: readiness[p.id].status, issues: readiness[p.id].issues.filter((i) => i.level !== 'info').map((i) => i.code) }])),
    scheduledAt: job.scheduledAt,
  });
  if (flagged.length || dups.length || over.length)
    audit('publish.override', { jobId: job.id, warningsAcknowledged: job.overrides.warningsAcknowledged, publishAnyway: job.overrides.publishAnyway, duplicate: job.overrides.duplicate, limit: job.overrides.limit });

  const warnings = spacingWarnings(selected.map((p) => p.id));
  if (!job.scheduledAt) dispatch(job);
  else job.status = 'scheduled';
  save();
  return { job, warnings };
}

// ---------- Execution ----------
function rollup(job) {
  const st = Object.values(job.platforms).map((t) => t.status);
  if (st.every((s) => s === 'cancelled')) job.status = 'cancelled';
  else if (st.some((s) => ['queued', 'running', 'awaiting_callback'].includes(s))) job.status = 'running';
  else if (st.some((s) => s === 'scheduled')) job.status = 'scheduled';
  else if (st.every((s) => s === 'success' || s === 'cancelled')) job.status = 'done';
  else if (st.some((s) => s === 'success')) job.status = 'partial';
  else job.status = 'failed';
}

/** Outcome label for the audit view: success | warning-override | failed | pending | cancelled */
export function outcome(t) {
  if (t.status === 'success') return t.overridden ? 'warning-override' : 'success';
  if (t.status === 'failed') return 'failed';
  if (t.status === 'cancelled') return 'cancelled';
  return 'pending';
}

function snapshot(job, pid, t) {
  return {
    platform: pid,
    mode: t.mode,
    endpoint: t.mode === 'webhook' ? (config.webhookUrls[pid] || '').replace(/\?.*$/, '') : t.mode === 'direct' ? `${pid} API` : 'simulator',
    title: t.text.title,
    caption: t.text.caption.length > 500 ? t.text.caption.slice(0, 500) + '…' : t.text.caption,
    file: { name: job.upload.name, size: job.upload.size, sha256: job.upload.sha256 },
    orientation: job.orientation,
  };
}

async function runTask(job, pid) {
  const t = job.platforms[pid];
  const adapter = adapterFor(pid, t.mode);
  const upload = db.uploads[job.upload.id];
  const attempt = { n: t.attempts.length + 1, startedAt: Date.now(), status: 'running', step: 'queued', steps: [], payload: snapshot(job, pid, t) };
  t.attempts.push(attempt);
  t.status = 'running';
  t.startedAt = t.startedAt || attempt.startedAt;
  rollup(job);
  save();
  audit('platform.started', { jobId: job.id, platform: pid, attempt: attempt.n, mode: t.mode });
  const emit = (step, extra = {}) => {
    attempt.step = step;
    attempt.steps.push({ step, at: Date.now(), ...extra });
    if (step === 'awaiting_callback') t.status = 'awaiting_callback';
    save();
  };
  try {
    if (!adapter) throw new PublishError('auth', 'no_adapter', `No adapter for mode "${t.mode}"`, { retryable: false });
    if (!upload || !fs.existsSync(upload.path)) throw new PublishError('upload', 'file_missing', 'The uploaded file is no longer on the server (retention cleanup?). Re-upload.', { retryable: false });
    const res = await adapter.publish({
      pid, job, task: t, text: t.text, emit, config, attemptNo: attempt.n,
      upload: { path: upload.path, name: upload.name, size: upload.size, mime: upload.mime, sha256: upload.sha256 },
      signedFileUrl: signFileUrl(upload.id),
      durationSec: (job.serverMeta && job.serverMeta.duration) || (job.meta && job.meta.duration),
    });
    if (res && res.pending) {
      attempt.status = 'awaiting_callback';
      t.status = 'awaiting_callback';
    } else finishSuccess(job, pid, attempt, res || {});
  } catch (e) {
    finishFailure(job, pid, attempt, e instanceof PublishError ? e : new PublishError(attempt.step || 'publish', 'internal_error', e.message));
  }
  rollup(job);
  save();
}

function finishSuccess(job, pid, attempt, res) {
  const t = job.platforms[pid];
  Object.assign(attempt, { status: 'success', finishedAt: Date.now(), remoteId: res.remoteId || null, url: res.url || null, note: res.note });
  Object.assign(t, { status: 'success', finishedAt: attempt.finishedAt, remoteId: attempt.remoteId, url: attempt.url, error: null });
  audit('platform.success', { jobId: job.id, platform: pid, attempt: attempt.n, outcome: outcome(t), remoteId: attempt.remoteId, url: attempt.url, mode: t.mode });
}

function finishFailure(job, pid, attempt, e) {
  const t = job.platforms[pid];
  const error = { step: e.step, code: e.code, message: e.message, retryable: e.retryable, httpStatus: e.httpStatus, details: e.details, at: Date.now() };
  Object.assign(attempt, { status: 'failed', finishedAt: Date.now(), error });
  Object.assign(t, { status: 'failed', finishedAt: attempt.finishedAt, error });
  audit('platform.failed', { jobId: job.id, platform: pid, attempt: attempt.n, step: e.step, code: e.code, message: e.message, payload: attempt.payload });
}

export function dispatch(job, pids = Object.keys(job.platforms).filter((p) => ['queued', 'scheduled'].includes(job.platforms[p].status))) {
  for (const pid of pids) job.platforms[pid].status = 'queued';
  rollup(job);
  for (const pid of pids) runTask(job, pid);
}

export function retry(jobId, only) {
  if (db.settings.killSwitch) throw new GuardError(423, 'kill_switch', 'Publishing is paused (kill switch is on).');
  const job = db.jobs[jobId];
  if (!job) throw new GuardError(404, 'not_found', 'Job not found');
  const failed = Object.keys(job.platforms).filter((p) => job.platforms[p].status === 'failed');
  const pids = only && only.length ? only : failed;
  const bad = pids.filter((p) => !job.platforms[p] || job.platforms[p].status !== 'failed');
  if (bad.length) throw new GuardError(409, 'not_failed', `Only failed platforms can be retried (${bad.map((p) => (PLATFORMS[p] ? PLATFORMS[p].name : p) + ': ' + (job.platforms[p] ? job.platforms[p].status : 'not in job')).join(', ')}). Successful platforms are never re-posted.`);
  if (!pids.length) throw new GuardError(409, 'nothing_to_retry', 'No failed platforms in this job.');
  const c = counters();
  for (const pid of pids) if (job.platforms[pid].mode !== 'simulate' && c[pid].count24h >= c[pid].limit) throw new GuardError(429, 'daily_limit', `${PLATFORMS[pid].name} daily limit reached.`);
  audit('publish.retry', { jobId, platforms: pids });
  dispatch(job, pids);
  save();
  return job;
}

export function cancel(jobId) {
  const job = db.jobs[jobId];
  if (!job) throw new GuardError(404, 'not_found', 'Job not found');
  const pids = Object.keys(job.platforms).filter((p) => ['scheduled', 'queued'].includes(job.platforms[p].status));
  if (!pids.length) throw new GuardError(409, 'not_cancellable', 'Only scheduled/queued platforms can be cancelled.');
  for (const p of pids) job.platforms[p].status = 'cancelled';
  rollup(job);
  save();
  audit('publish.cancelled', { jobId, platforms: pids });
  return job;
}

export function handleCallback(body) {
  const job = db.jobs[body.jobId];
  const t = job && job.platforms[body.platform];
  if (!t) throw new GuardError(404, 'not_found', 'Unknown job/platform');
  const attempt = t.attempts[(+body.attempt || t.attempts.length) - 1];
  if (!attempt || attempt.status !== 'awaiting_callback') throw new GuardError(409, 'stale_callback', 'Attempt is not awaiting a callback');
  audit('callback.received', { jobId: job.id, platform: body.platform, attempt: attempt.n, status: body.status });
  if (body.status === 'progress') {
    attempt.steps.push({ step: body.step || 'processing', at: Date.now() });
    attempt.step = body.step || attempt.step;
  } else if (body.status === 'success') finishSuccess(job, body.platform, attempt, body);
  else finishFailure(job, body.platform, attempt, new PublishError(body.step || 'publish', body.code || 'automation_failed', body.message || 'Automation reported failure', { details: body.details }));
  rollup(job);
  save();
  return { ok: true };
}

// ---------- Background: scheduler, callback timeouts, retention ----------
export function startBackground() {
  // Anything "running" at boot was interrupted by a restart.
  for (const job of Object.values(db.jobs))
    for (const [pid, t] of Object.entries(job.platforms))
      if (t.status === 'running' || t.status === 'queued') {
        const a = t.attempts[t.attempts.length - 1];
        if (a) finishFailure(job, pid, a, new PublishError(a.step || 'publish', 'server_restarted', 'Server restarted while this publish was in progress — verify on the platform before retrying.', { retryable: true }));
        else t.status = 'failed';
        rollup(job);
      }
  save();

  setInterval(() => {
    const now = Date.now();
    for (const job of Object.values(db.jobs)) {
      if (job.status === 'scheduled' && job.scheduledAt <= now) {
        if (db.settings.killSwitch) continue; // stays scheduled until the switch is off
        audit('publish.schedule_fired', { jobId: job.id });
        dispatch(job);
      }
      for (const [pid, t] of Object.entries(job.platforms)) {
        if (t.status !== 'awaiting_callback') continue;
        const a = t.attempts[t.attempts.length - 1];
        if (now - a.startedAt > config.callbackTimeoutMinutes * 60e3) {
          finishFailure(job, pid, a, new PublishError('callback', 'callback_timeout', `No callback from the automation within ${config.callbackTimeoutMinutes} min. Check the automation run before retrying — it may have posted.`));
          rollup(job);
        }
      }
    }
    for (const [k, v] of Object.entries(db.idempotency)) if (now - v.at > 24 * HOUR) delete db.idempotency[k];
    save();
  }, 10e3).unref();

  const cleanup = () => {
    const cutoff = Date.now() - config.retentionDays * 86400e3;
    for (const u of Object.values(db.uploads)) {
      if (u.deleted || u.createdAt > cutoff) continue;
      const busy = (u.jobIds || []).some((j) => db.jobs[j] && ['queued', 'scheduled', 'running'].includes(db.jobs[j].status));
      if (busy) continue;
      try {
        fs.unlinkSync(u.path);
      } catch {}
      u.deleted = Date.now();
      audit('upload.purged', { uploadId: u.id, name: u.name });
    }
    save();
  };
  cleanup();
  setInterval(cleanup, HOUR).unref();
}
