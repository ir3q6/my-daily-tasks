// Demo backend that runs entirely in the browser. Same API surface as public/js/api.js,
// so app.js is unchanged. Used only for the standalone demo page (demo/build.mjs):
// nothing is uploaded or posted, and data stays in this browser.
import { PLATFORMS, PLATFORM_IDS, evaluatePlatform, textFor } from './platforms.js';

window.VP_DEMO = true;

export class ApiError extends Error {
  constructor(status, body) {
    super(body.error || `HTTP ${status}`);
    this.status = status;
    this.code = body.code;
    this.body = body;
  }
}
export const setCsrf = () => {};

// ---------- storage ----------
const mem = {};
const ls = {
  get(k) { try { return localStorage.getItem(k); } catch { return mem[k] ?? null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { mem[k] = v; } },
};
const KEY = 'vp.demo.db.v1';
const fresh = () => ({ settings: { killSwitch: false, youtubeVerified: false }, auth: {}, jobs: {}, uploads: {}, audit: [], idem: {} });
let db;
try { db = { ...fresh(), ...JSON.parse(ls.get(KEY)) }; } catch { db = fresh(); }
if (!db.jobs) db = fresh();
function save() {
  db.audit = db.audit.slice(-800);
  const jobs = Object.values(db.jobs).sort((a, b) => b.createdAt - a.createdAt);
  for (const j of jobs.slice(60)) delete db.jobs[j.id];
  ls.set(KEY, JSON.stringify(db));
}
let authed = false;
const HOUR = 3600e3, COOLDOWN_H = 24, SPACING_MIN = 5;
const LIVE = ['queued', 'scheduled', 'running', 'awaiting_callback', 'success'];
const rid = (p) => p + '_' + Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
const err = (status, code, error, extra = {}) => { throw new ApiError(status, { error, code, ...extra }); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- crypto helpers ----------
const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
async function sha256(s) {
  if (!crypto.subtle) return 'nosubtle';
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
}
async function pbkdf2(pass, saltHex) {
  if (!crypto.subtle) throw new ApiError(500, { error: 'This browser blocks secure crypto here — open the page directly in Safari.' });
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass.normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
  const salt = Uint8Array.from(saltHex.match(/../g).map((h) => parseInt(h, 16)));
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 210000 }, key, 256));
}

// ---------- audit (hash-chained) ----------
let auditQ = Promise.resolve();
function audit(type, data = {}) {
  auditQ = auditQ.then(async () => {
    const last = db.audit[db.audit.length - 1];
    const e = { seq: (last ? last.seq : 0) + 1, ts: new Date().toISOString(), type, ...data, prev: last ? last.hash : 'GENESIS' };
    e.hash = await sha256(JSON.stringify(e));
    db.audit.push(e);
    save();
  });
  return auditQ;
}
async function auditVerify() {
  await auditQ;
  let prev = db.audit.length ? db.audit[0].prev : 'GENESIS', n = 0;
  for (const e of db.audit) {
    const { hash, ...rest } = e;
    if (e.prev !== prev || (await sha256(JSON.stringify(rest))) !== hash) return { ok: false, brokenAt: e.seq, checked: n };
    prev = hash;
    n++;
  }
  return { ok: true, checked: n };
}

// ---------- login UI copy for first run ----------
function loginCopy() {
  const sub = document.querySelector('#loginForm .muted');
  const btn = document.querySelector('#loginForm button[type=submit]');
  if (!sub || !btn) return;
  if (!db.auth.hash) {
    sub.textContent = 'First time here: choose a passcode (8+ characters). It is stored only on this device.';
    btn.textContent = 'Set passcode & enter';
  } else {
    sub.textContent = 'Private · single user · demo mode (nothing is posted)';
    btn.textContent = 'Unlock';
  }
}

async function login({ passcode }) {
  const now = Date.now();
  const L = (db.auth.lock ||= { fails: 0, until: 0 });
  if (L.until > now) err(429, 'locked', `Too many attempts. Try again in ${Math.ceil((L.until - now) / 1000)}s.`);
  passcode = String(passcode || '');
  if (!db.auth.hash) {
    if (passcode.length < 8) err(400, 'weak', 'Choose at least 8 characters.');
    db.auth.salt = hex(crypto.getRandomValues(new Uint8Array(16)));
    db.auth.hash = await pbkdf2(passcode, db.auth.salt);
    save();
    audit('auth.passcode_set');
  } else {
    await sleep(250);
    if ((await pbkdf2(passcode, db.auth.salt)) !== db.auth.hash) {
      L.fails++;
      if (L.fails >= 5) L.until = now + Math.min(3600e3, 30e3 * 2 ** (L.fails - 5));
      save();
      audit('auth.login_failed', { attempt: L.fails });
      err(401, 'auth_failed', 'Wrong passcode.');
    }
  }
  L.fails = 0;
  L.until = 0;
  authed = true;
  save();
  audit('auth.login');
  setTimeout(demoIntro, 600);
  return { ok: true, csrf: 'demo' };
}

function demoIntro() {
  const t = document.querySelector('#toast');
  if (!t) return;
  t.textContent = 'Demo mode: nothing is posted. Add #fail to a caption to test failure + retry.';
  t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), 5000);
  for (const a of document.querySelectorAll('a[href^="/api/audit/export"]')) a.textContent = a.textContent.replace('⬇', '⧉ Copy');
}

// ---------- guard helpers (mirror server/jobs.js) ----------
function counters() {
  const now = Date.now(), out = {};
  for (const pid of PLATFORM_IDS) out[pid] = { count24h: 0, limit: PLATFORMS[pid].dailySoft, lastAt: null, mode: mode(pid) };
  for (const job of Object.values(db.jobs))
    for (const [pid, t] of Object.entries(job.platforms)) {
      if (!out[pid]) continue;
      const at = t.startedAt || job.createdAt;
      if (['running', 'awaiting_callback', 'success'].includes(t.status) && now - at < 24 * HOUR) out[pid].count24h++;
      if (t.status === 'success' && (!out[pid].lastAt || t.finishedAt > out[pid].lastAt)) out[pid].lastAt = t.finishedAt;
    }
  return out;
}
const mode = (pid) => (PLATFORMS[pid].extension ? 'disabled' : 'simulate');
const payloadHash = (fp, pid, text) => [fp, pid, (text.title || '').trim(), (text.caption || '').trim().replace(/\s+/g, ' ')].join('|');

function findDuplicates({ fingerprint, platforms }) {
  const since = Date.now() - COOLDOWN_H * HOUR, dups = [];
  for (const job of Object.values(db.jobs)) {
    if (job.createdAt < since || !fingerprint || job.upload.fingerprint !== fingerprint) continue;
    for (const p of platforms) {
      const id = p.id || p, t = job.platforms[id];
      if (!t || !LIVE.includes(t.status)) continue;
      dups.push({ platform: id, jobId: job.id, at: job.createdAt, status: t.status, kind: p.payloadHash && t.payloadHash === p.payloadHash ? 'identical_payload' : 'same_file' });
    }
  }
  return dups;
}
function spacing(pids) {
  const c = counters();
  return pids.filter((p) => c[p] && c[p].lastAt && Date.now() - c[p].lastAt < SPACING_MIN * 60e3).map((p) => ({ platform: p, code: 'spacing', msg: `Last ${PLATFORMS[p].name} post was ${Math.round((Date.now() - c[p].lastAt) / 60e3)} min ago — rapid-fire posting can look automated.` }));
}
function guardCheck({ fingerprint, platforms = [] }) {
  const c = counters();
  const ids = platforms.map((p) => p.id || p).filter((p) => c[p]);
  return {
    killSwitch: db.settings.killSwitch,
    duplicates: findDuplicates({ fingerprint, platforms }),
    limits: ids.map((p) => ({ platform: p, ...c[p], level: c[p].count24h >= c[p].limit ? 'block' : c[p].count24h >= c[p].limit * 0.8 ? 'warn' : 'ok' })),
    spacing: spacing(ids),
    cooldownHours: COOLDOWN_H,
  };
}

// ---------- jobs ----------
const RANK = { ready: 0, caution: 1, action: 2 };
function outcome(t) {
  if (t.status === 'success') return t.overridden ? 'warning-override' : 'success';
  if (t.status === 'failed') return 'failed';
  if (t.status === 'cancelled') return 'cancelled';
  return 'pending';
}
function rollup(job) {
  const st = Object.values(job.platforms).map((t) => t.status);
  if (st.every((s) => s === 'cancelled')) job.status = 'cancelled';
  else if (st.some((s) => ['queued', 'running', 'awaiting_callback'].includes(s))) job.status = 'running';
  else if (st.some((s) => s === 'scheduled')) job.status = 'scheduled';
  else if (st.every((s) => s === 'success' || s === 'cancelled')) job.status = 'done';
  else if (st.some((s) => s === 'success')) job.status = 'partial';
  else job.status = 'failed';
}
const view = (j) => ({ ...j, platforms: Object.fromEntries(Object.entries(j.platforms).map(([p, t]) => [p, { ...t, outcome: outcome(t) }])) });

const FAILS = {
  tiktok: [['upload', 'upload_chunk_failed', 'Chunk 3/5 upload timed out (HTTP 504).'], ['publish', 'spam_risk_too_many_posts', 'The daily post cap for this creator has been reached.']],
  instagram: [['processing', '2207026', 'The video format is not supported (container processing ERROR).'], ['publish', '9007', 'Media ID is not available — container not FINISHED yet.']],
  youtube_shorts: [['upload', 'quotaExceeded', 'The request cannot be completed because you have exceeded your quota.']],
  youtube: [['upload', 'uploadLimitExceeded', 'The user has exceeded the number of videos they may upload.']],
};

async function runTask(job, pid) {
  const t = job.platforms[pid];
  const a = { n: t.attempts.length + 1, startedAt: Date.now(), status: 'running', step: 'queued', steps: [], payload: { platform: pid, mode: 'simulate', endpoint: 'in-browser simulator', title: t.text.title, caption: t.text.caption.slice(0, 500), file: { name: job.upload.name, size: job.upload.size }, orientation: job.orientation } };
  t.attempts.push(a);
  t.status = 'running';
  t.startedAt ||= a.startedAt;
  rollup(job);
  save();
  audit('platform.started', { jobId: job.id, platform: pid, attempt: a.n });
  const forced = /(^|\s)#fail(\s|$)/i.test(t.text.caption) || new RegExp(`#fail-${pid}\\b`, 'i').test(t.text.caption);
  const pool = FAILS[pid] || [['publish', 'simulated_error', 'Simulated failure']];
  const failure = forced ? pool[Math.floor(Math.random() * pool.length)] : null;
  for (const step of ['upload', 'metadata', 'processing', 'publish']) {
    a.step = step;
    a.steps.push({ step, at: Date.now() });
    save();
    await sleep(500 + Math.random() * 1100);
    if (failure && failure[0] === step) {
      const error = { step, code: failure[1], message: failure[2], retryable: true, at: Date.now() };
      Object.assign(a, { status: 'failed', finishedAt: Date.now(), error });
      Object.assign(t, { status: 'failed', finishedAt: a.finishedAt, error });
      rollup(job);
      save();
      audit('platform.failed', { jobId: job.id, platform: pid, attempt: a.n, step, code: failure[1], message: failure[2] });
      return;
    }
  }
  Object.assign(a, { status: 'success', finishedAt: Date.now(), remoteId: rid('sim'), note: 'Simulated — nothing was posted.' });
  Object.assign(t, { status: 'success', finishedAt: a.finishedAt, remoteId: a.remoteId, error: null });
  rollup(job);
  save();
  audit('platform.success', { jobId: job.id, platform: pid, attempt: a.n, outcome: outcome(t) });
}
function dispatch(job, pids = Object.keys(job.platforms).filter((p) => ['queued', 'scheduled'].includes(job.platforms[p].status))) {
  for (const p of pids) job.platforms[p].status = 'queued';
  rollup(job);
  for (const p of pids) runTask(job, p);
}

function createJob(body, idem) {
  if (idem && db.idem[idem] && db.jobs[db.idem[idem]]) return { job: db.jobs[db.idem[idem]], warnings: [], replay: true };
  if (db.settings.killSwitch) err(423, 'kill_switch', 'Publishing is paused (kill switch is on). Turn it off in Settings.');
  const upload = db.uploads[body.uploadId];
  if (!upload) err(404, 'upload_missing', 'Upload not found — pick the file again.');
  const orientation = body.orientation === 'horizontal' ? 'horizontal' : 'vertical';
  const selected = (body.platforms || []).filter((p) => PLATFORMS[p.id] && mode(p.id) !== 'disabled');
  if (!selected.length) err(400, 'no_platforms', 'Select at least one platform.');
  const pre = body.preflight || {}, conf = body.confirmations || {}, copy = body.copy || {};
  const ctx = { orientation, podcastMode: !!body.podcastMode, copy, originalContent: !!(body.checklist || {}).original, fileName: upload.name, youtubeVerified: db.settings.youtubeVerified };
  const readiness = {};
  for (const p of selected) {
    const client = (pre.readiness || {})[p.id] || { status: 'action', issues: [{ level: 'action', code: 'no_preflight', msg: 'No pre-flight report.' }] };
    const server = evaluatePlatform(p.id, { ...(pre.meta || {}), size: upload.size }, pre.audio || {}, pre.frames || {}, ctx);
    const worst = RANK[server.status] > RANK[client.status] ? server : client;
    readiness[p.id] = { status: worst.status, issues: worst.issues };
  }
  const flagged = selected.filter((p) => readiness[p.id].status !== 'ready');
  if (flagged.length && !conf.warningsAcknowledged) err(428, 'confirmation_required', 'Some platforms have warnings. Review and confirm to continue.', { readiness });
  const need = selected.filter((p) => readiness[p.id].status === 'action' && !p.override);
  if (need.length) err(428, 'override_required', `Action needed on ${need.map((p) => PLATFORMS[p.id].name).join(', ')}.`, { readiness });
  const texts = Object.fromEntries(selected.map((p) => [p.id, textFor(p.id, copy)]));
  const dups = findDuplicates({ fingerprint: upload.fingerprint, platforms: selected.map((p) => ({ id: p.id, payloadHash: payloadHash(upload.fingerprint, p.id, texts[p.id]) })) });
  const reason = String(conf.duplicateOverrideReason || '').trim();
  if (dups.length && reason.length < 4) err(409, 'duplicate', `This file was already sent to ${[...new Set(dups.map((d) => PLATFORMS[d.platform].name))].join(', ')} in the last ${COOLDOWN_H} h.`, { duplicates: dups });
  const c = counters();
  const over = selected.filter((p) => c[p.id].count24h >= c[p.id].limit);
  if (over.length && !conf.limitOverride) err(429, 'daily_limit', `Daily limit reached for ${over.map((p) => PLATFORMS[p.id].name).join(', ')}.`, { limits: over.map((p) => ({ platform: p.id, ...c[p.id] })) });

  const now = Date.now();
  const sched = body.scheduledAt ? Date.parse(body.scheduledAt) : null;
  if (sched && (isNaN(sched) || sched < now - 60e3)) err(400, 'bad_schedule', 'Scheduled time must be in the future.');
  const job = {
    id: rid('job'), createdAt: now, scheduledAt: sched && sched > now + 30e3 ? sched : null, status: 'queued', orientation, podcastMode: !!body.podcastMode,
    upload: { id: upload.id, name: upload.name, size: upload.size, fingerprint: upload.fingerprint },
    thumb: typeof pre.thumb === 'string' && pre.thumb.length < 30000 ? pre.thumb : null,
    meta: pre.meta || null, checklist: body.checklist || {},
    overrides: { warningsAcknowledged: !!conf.warningsAcknowledged, publishAnyway: selected.filter((p) => p.override && readiness[p.id].status === 'action').map((p) => p.id), duplicate: dups.length ? { reason, duplicates: dups } : null, limit: over.length ? over.map((p) => p.id) : null },
    copy: { caption: copy.caption || '', title: copy.title || '', overrides: copy.overrides || {} },
    platforms: {},
  };
  for (const p of selected)
    job.platforms[p.id] = { status: job.scheduledAt ? 'scheduled' : 'queued', mode: 'simulate', readiness: readiness[p.id], overridden: readiness[p.id].status !== 'ready', text: texts[p.id], payloadHash: payloadHash(upload.fingerprint, p.id, texts[p.id]), attempts: [] };
  db.jobs[job.id] = job;
  if (idem) db.idem[idem] = job.id;
  save();
  audit('publish.requested', { jobId: job.id, file: upload.name, orientation, platforms: selected.map((p) => p.id), readiness: Object.fromEntries(selected.map((p) => [p.id, readiness[p.id].status])) });
  if (flagged.length || dups.length || over.length) audit('publish.override', { jobId: job.id, ...job.overrides, duplicate: job.overrides.duplicate && job.overrides.duplicate.reason });
  const warnings = spacing(selected.map((p) => p.id));
  if (job.scheduledAt) job.status = 'scheduled';
  else dispatch(job);
  save();
  return { job, warnings };
}

// Anything "running" when the page was closed is marked failed (mirrors a server restart).
for (const job of Object.values(db.jobs)) {
  for (const t of Object.values(job.platforms))
    if (['running', 'queued'].includes(t.status)) {
      const a = t.attempts[t.attempts.length - 1];
      const error = { step: (a && a.step) || 'publish', code: 'page_closed', message: 'The page was closed while this was running — retry when ready.', retryable: true, at: Date.now() };
      if (a) Object.assign(a, { status: 'failed', error });
      Object.assign(t, { status: 'failed', error });
    }
  rollup(job);
}
save();
setInterval(() => {
  for (const job of Object.values(db.jobs))
    if (job.status === 'scheduled' && job.scheduledAt <= Date.now() && !db.settings.killSwitch) {
      audit('publish.schedule_fired', { jobId: job.id });
      dispatch(job);
      save();
    }
}, 5000);

// ---------- exports: copy instead of download (downloads are blocked in the viewer) ----------
function csv() {
  const cols = ['createdAt', 'jobId', 'file', 'orientation', 'platform', 'status', 'outcome', 'readiness', 'warnings', 'overridden', 'attempts', 'failStep', 'failCode', 'failMessage'];
  const esc = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const rows = [cols.join(',')];
  for (const j of Object.values(db.jobs).sort((a, b) => a.createdAt - b.createdAt))
    for (const [pid, t] of Object.entries(j.platforms))
      rows.push([new Date(j.createdAt).toISOString(), j.id, j.upload.name, j.orientation, pid, t.status, outcome(t), t.readiness.status, t.readiness.issues.filter((i) => i.level !== 'info').map((i) => i.code).join(' '), t.overridden, t.attempts.length, t.error && t.error.step, t.error && t.error.code, t.error && t.error.message].map(esc).join(','));
  return rows.join('\n');
}
document.addEventListener('click', async (e) => {
  const a = e.target.closest && e.target.closest('a[href^="/api/audit/export"]');
  if (!a) return;
  e.preventDefault();
  const text = a.href.includes('jsonl') ? db.audit.map((x) => JSON.stringify(x)).join('\n') : csv();
  const t = document.querySelector('#toast');
  try {
    await navigator.clipboard.writeText(text);
    t.textContent = 'Copied to clipboard — paste it into Notes or a spreadsheet.';
  } catch {
    t.textContent = 'Copy was blocked by the browser.';
  }
  t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), 3000);
}, true);

// ---------- router ----------
export async function api(path, { method = 'GET', body, headers = {} } = {}) {
  const url = new URL(path, 'http://demo');
  const p = url.pathname;
  await sleep(40);
  if (p === '/api/session') {
    loginCopy();
    return { authenticated: authed, totp: false };
  }
  if (p === '/api/login') return login(body || {});
  if (!authed) err(401, 'unauthenticated', 'Sign in required');
  if (p === '/api/logout' || p === '/api/logout-all') {
    authed = false;
    audit('auth.logout');
    return { ok: true };
  }
  if (p === '/api/config')
    return {
      platforms: Object.fromEntries(PLATFORM_IDS.map((id) => [id, { mode: mode(id), dailyLimit: PLATFORMS[id].dailySoft, webhookConfigured: false, extension: !!PLATFORMS[id].extension }])),
      settings: db.settings, duplicateCooldownHours: COOLDOWN_H, minSpacingMinutes: SPACING_MIN, maxUploadMB: 4096, retentionDays: 0,
      ffprobe: false, totp: false, publicBaseUrl: false, counters: counters(), sessions: 1,
    };
  if (p === '/api/settings') {
    for (const k of ['killSwitch', 'youtubeVerified']) if (typeof body[k] === 'boolean' && body[k] !== db.settings[k]) { db.settings[k] = body[k]; audit('settings.changed', { [k]: body[k] }); }
    save();
    return { settings: db.settings };
  }
  if (p === '/api/guard/check') return guardCheck(body || {});
  if (p === '/api/uploads/lookup') {
    const fp = url.searchParams.get('fingerprint'), size = +url.searchParams.get('size');
    return { upload: Object.values(db.uploads).find((u) => u.fingerprint === fp && u.size === size) || null };
  }
  if (p === '/api/jobs' && method === 'POST') {
    try {
      const r = createJob(body, headers['Idempotency-Key']);
      return { job: view(r.job), warnings: r.warnings, replay: !!r.replay };
    } catch (e) {
      if (e instanceof ApiError && e.status >= 400 && e.status < 500) audit('guard.blocked', { code: e.code, message: e.message });
      throw e;
    }
  }
  if (p === '/api/jobs') return { jobs: Object.values(db.jobs).sort((a, b) => b.createdAt - a.createdAt).slice(0, +url.searchParams.get('limit') || 50).map(view) };
  const jm = p.match(/^\/api\/jobs\/(job_[a-f0-9]+)(\/retry|\/cancel)?$/);
  if (jm) {
    const job = db.jobs[jm[1]];
    if (!job) err(404, 'not_found', 'Job not found');
    if (!jm[2]) return { job: view(job) };
    if (jm[2] === '/cancel') {
      const pids = Object.keys(job.platforms).filter((x) => ['scheduled', 'queued'].includes(job.platforms[x].status));
      if (!pids.length) err(409, 'not_cancellable', 'Only scheduled/queued platforms can be cancelled.');
      pids.forEach((x) => (job.platforms[x].status = 'cancelled'));
      rollup(job);
      save();
      audit('publish.cancelled', { jobId: job.id, platforms: pids });
      return { job: view(job) };
    }
    if (db.settings.killSwitch) err(423, 'kill_switch', 'Publishing is paused (kill switch is on).');
    const failed = Object.keys(job.platforms).filter((x) => job.platforms[x].status === 'failed');
    const pids = body && body.platforms && body.platforms.length ? body.platforms : failed;
    const bad = pids.filter((x) => !job.platforms[x] || job.platforms[x].status !== 'failed');
    if (bad.length) err(409, 'not_failed', 'Only failed platforms can be retried. Successful platforms are never re-posted.');
    if (!pids.length) err(409, 'nothing_to_retry', 'No failed platforms in this job.');
    audit('publish.retry', { jobId: job.id, platforms: pids });
    dispatch(job, pids);
    save();
    return { job: view(job) };
  }
  if (p === '/api/audit') {
    await auditQ;
    return { entries: db.audit.slice(-(+url.searchParams.get('limit') || 100)).reverse() };
  }
  if (p === '/api/audit/verify') return auditVerify();
  err(404, 'not_found', 'Unknown endpoint');
}

/** "Upload": the demo keeps the video on this device; only metadata is recorded. */
export async function uploadFile(file, fingerprint, onProgress) {
  for (let i = 1; i <= 10; i++) {
    await sleep(80);
    onProgress(i / 10);
  }
  const u = { id: rid('up'), name: file.name, size: file.size, fingerprint, sha256: fingerprint, createdAt: Date.now() };
  db.uploads[u.id] = u;
  save();
  audit('upload.stored', { uploadId: u.id, name: u.name, size: u.size, note: 'demo: file stays on device' });
  return { upload: u, reused: false };
}
