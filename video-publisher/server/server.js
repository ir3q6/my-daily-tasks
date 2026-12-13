import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { config } from './config.js';
import { db, save, audit, auditQuery, auditVerify, auditAll } from './store.js';
import * as auth from './auth.js';
import * as jobs from './jobs.js';
import { ffprobeAvailable } from './probe.js';
import { PLATFORMS } from '../public/js/platforms.js';

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.m4v': 'video/x-m4v', '.webm': 'video/webm' };
const VIDEO_EXT = ['.mp4', '.mov', '.m4v', '.webm'];

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

function secHeaders(res) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (config.cookieSecure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
}

const send = (res, status, obj, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
};
const fail = (res, status, code, error, extra = {}) => send(res, status, { error, code, ...extra });

function clientIp(req) {
  if (config.trustProxy && req.headers['x-forwarded-for']) return String(req.headers['x-forwarded-for']).split(',')[0].trim();
  return req.socket.remoteAddress;
}
function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
const COOKIE = 'vp_session';
function setCookie(res, value, maxAgeSec) {
  res.setHeader('Set-Cookie', `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${config.cookieSecure ? '; Secure' : ''}`);
}

async function readBody(req, limit = 1 << 20) {
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > limit) throw Object.assign(new Error('Body too large'), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}
async function readJson(req) {
  const raw = await readBody(req);
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw Object.assign(new Error('Invalid JSON'), { status: 400 });
  }
}

// Light per-session rate limit for the API (protects against runaway clients / scripts).
const buckets = new Map();
function rateLimited(key, perMin = 240) {
  const now = Date.now();
  const b = buckets.get(key) || { tokens: perMin, at: now };
  b.tokens = Math.min(perMin, b.tokens + ((now - b.at) / 60e3) * perMin);
  b.at = now;
  if (b.tokens < 1) return true;
  b.tokens--;
  buckets.set(key, b);
  return false;
}

// ---------- Static ----------
function serveStatic(req, res, urlPath) {
  let rel = decodeURIComponent(urlPath);
  if (rel === '/' || !path.extname(rel)) rel = '/index.html';
  const file = path.normalize(path.join(config.publicDir, rel));
  if (!file.startsWith(config.publicDir + path.sep)) return fail(res, 403, 'forbidden', 'Forbidden');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return fail(res, 404, 'not_found', 'Not found');
    const ext = path.extname(file);
    const noCache = ext === '.html' || file.endsWith('sw.js') || ext === '.webmanifest';
    const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': noCache ? 'no-cache' : 'public, max-age=300', 'Accept-Ranges': 'bytes' };
    // Range support: iOS Safari will not play <video> (guide clips) without it.
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      let start = m[1] ? +m[1] : Math.max(0, st.size - +m[2]);
      let end = m[1] && m[2] ? Math.min(+m[2], st.size - 1) : st.size - 1;
      if (start > end || start >= st.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
        return res.end();
      }
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...headers, 'Content-Length': st.size });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

// ---------- File download (session or signed URL), with Range support ----------
function serveUpload(req, res, upload) {
  if (!upload || upload.deleted || !fs.existsSync(upload.path)) return fail(res, 404, 'not_found', 'File not found');
  const size = upload.size;
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  const headers = { 'Content-Type': upload.mime || 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store', 'Content-Disposition': `inline; filename="${encodeURIComponent(upload.name)}"` };
  if (range && (range[1] || range[2])) {
    let start = range[1] ? +range[1] : size - +range[2];
    let end = range[1] && range[2] ? +range[2] : size - 1;
    if (start >= size || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      return res.end();
    }
    end = Math.min(end, size - 1);
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
    return req.method === 'HEAD' ? res.end() : fs.createReadStream(upload.path, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'Content-Length': size });
  return req.method === 'HEAD' ? res.end() : fs.createReadStream(upload.path).pipe(res);
}

// ---------- Upload (streamed to disk, hashed, magic-byte checked) ----------
async function handleUpload(req, res) {
  const name = decodeURIComponent(String(req.headers['x-file-name'] || 'video.mp4')).replace(/[^\w.\- ()]/g, '_').slice(0, 120);
  const ext = path.extname(name).toLowerCase();
  if (!VIDEO_EXT.includes(ext)) return fail(res, 415, 'bad_type', `بس ملفات ${VIDEO_EXT.join(', ')} مقبولة.`);
  const len = +req.headers['content-length'];
  if (!len) return fail(res, 411, 'length_required', 'Content-Length required');
  if (len > config.maxUploadMB * 1048576) return fail(res, 413, 'too_large', `أكبر حجم للرفع ${config.maxUploadMB} MB.`);
  const fingerprint = String(req.headers['x-fingerprint'] || '').slice(0, 128);

  const uid = 'up_' + crypto.randomBytes(8).toString('hex');
  const tmp = path.join(config.uploadsDir, uid + '.part');
  const hash = crypto.createHash('sha256');
  let received = 0, head = null;
  try {
    await pipeline(
      req,
      async function* (src) {
        for await (const chunk of src) {
          received += chunk.length;
          if (received > len) throw Object.assign(new Error('Body larger than Content-Length'), { status: 400 });
          if (!head) head = Buffer.from(chunk.subarray(0, 16));
          hash.update(chunk);
          yield chunk;
        }
      },
      fs.createWriteStream(tmp, { mode: 0o600 })
    );
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    if (!res.headersSent) fail(res, e.status || 400, 'upload_failed', 'Upload interrupted: ' + e.message);
    return;
  }
  if (received !== len) {
    fs.rmSync(tmp, { force: true });
    return fail(res, 400, 'incomplete', 'Upload incomplete');
  }
  const isIso = head && ['ftyp', 'moov', 'mdat', 'wide', 'free'].includes(head.subarray(4, 8).toString('latin1'));
  const isEbml = head && head.readUInt32BE(0) === 0x1a45dfa3;
  if (!isIso && !isEbml) {
    fs.rmSync(tmp, { force: true });
    audit('upload.rejected', { name, reason: 'magic_bytes' });
    return fail(res, 415, 'not_video', 'محتوى الملف مو فيديو MP4/MOV/WebM.');
  }
  const sha256 = hash.digest('hex');
  // Same bytes already on the server? Reuse it (saves disk; retries don't re-upload).
  const existing = Object.values(db.uploads).find((u) => u.sha256 === sha256 && !u.deleted && fs.existsSync(u.path));
  if (existing) {
    fs.rmSync(tmp, { force: true });
    return send(res, 200, { upload: publicUpload(existing), reused: true });
  }
  const finalPath = path.join(config.uploadsDir, uid + ext);
  fs.renameSync(tmp, finalPath);
  const mime = MIME[ext] || 'video/mp4';
  db.uploads[uid] = { id: uid, name, size: received, sha256, fingerprint, mime, path: finalPath, createdAt: Date.now(), jobIds: [] };
  save();
  audit('upload.stored', { uploadId: uid, name, size: received, sha256 });
  send(res, 201, { upload: publicUpload(db.uploads[uid]), reused: false });
}
const publicUpload = (u) => ({ id: u.id, name: u.name, size: u.size, sha256: u.sha256, fingerprint: u.fingerprint, createdAt: u.createdAt });

function jobView(job) {
  const platforms = {};
  for (const [pid, t] of Object.entries(job.platforms)) platforms[pid] = { ...t, outcome: jobs.outcome(t) };
  return { ...job, platforms };
}

function toCsv(rows) {
  const esc = (v) => {
    const s = v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const cols = ['createdAt', 'jobId', 'file', 'orientation', 'platform', 'status', 'outcome', 'mode', 'readiness', 'warnings', 'overridden', 'attempts', 'failStep', 'failCode', 'failMessage', 'url'];
  const lines = [cols.join(',')];
  for (const r of rows) lines.push(cols.map((c) => esc(r[c])).join(','));
  return lines.join('\n');
}

// ---------- Router ----------
async function api(req, res, url) {
  const p = url.pathname;
  const m = req.method;
  const ip = clientIp(req);

  // Public endpoints
  if (p === '/api/health') return send(res, 200, { ok: true });
  if (p === '/api/login' && m === 'POST') {
    const body = await readJson(req);
    const r = await auth.login(ip, req.headers['user-agent'], body.passcode, body.code);
    if (!r.ok) return fail(res, r.status, 'auth_failed', r.error);
    setCookie(res, r.token, config.sessionMaxDays * 86400);
    return send(res, 200, { ok: true, csrf: r.csrf });
  }
  const fm = p.match(/^\/api\/files\/(up_[a-f0-9]{16})$/);
  if (fm && (m === 'GET' || m === 'HEAD') && url.searchParams.get('sig')) {
    if (!auth.verifyFileSig(fm[1], url.searchParams.get('exp'), url.searchParams.get('sig'))) return fail(res, 403, 'bad_signature', 'Link expired or invalid');
    audit('file.signed_download', { uploadId: fm[1], ip, range: req.headers.range || null });
    return serveUpload(req, res, db.uploads[fm[1]]);
  }
  if (p === '/api/callbacks/publish' && m === 'POST') {
    const raw = await readBody(req);
    if (!auth.verifyBodySig(req.headers['x-vp-timestamp'], raw, String(req.headers['x-vp-signature'] || ''))) {
      audit('callback.rejected', { ip });
      return fail(res, 401, 'bad_signature', 'Invalid signature');
    }
    return send(res, 200, jobs.handleCallback(JSON.parse(raw)));
  }

  // Everything else requires a session
  const session = auth.getSession(cookies(req)[COOKIE]);
  if (p === '/api/session') {
    if (!session) return send(res, 200, { authenticated: false, totp: !!config.totpSecret });
    return send(res, 200, { authenticated: true, csrf: session.csrf });
  }
  if (!session) return fail(res, 401, 'unauthenticated', 'لازم تسجل دخول');
  if (rateLimited(session.id)) return fail(res, 429, 'rate_limited', 'طلبات هواية — انتظر شوية');
  if (m !== 'GET' && m !== 'HEAD') {
    // CSRF: SameSite=Strict cookie + per-session token header + Origin check
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) return fail(res, 403, 'bad_origin', 'Cross-origin request blocked');
    if (!auth.checkCsrf(session, req.headers['x-csrf-token'])) return fail(res, 403, 'bad_csrf', 'الجلسة ما متطابقة — حدّث التطبيق.');
  }

  if (p === '/api/logout' && m === 'POST') {
    auth.destroySession(session.id);
    audit('auth.logout', { ip });
    setCookie(res, '', 0);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/logout-all' && m === 'POST') {
    auth.destroyAllSessions();
    audit('auth.logout_all', { ip });
    setCookie(res, '', 0);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/config' && m === 'GET') {
    return send(res, 200, {
      platforms: Object.fromEntries(Object.entries(PLATFORMS).map(([id, pl]) => [id, { mode: config.modes[id], dailyLimit: config.dailyLimits[id], webhookConfigured: !!config.webhookUrls[id], extension: !!pl.extension }])),
      settings: db.settings,
      duplicateCooldownHours: config.duplicateCooldownHours,
      minSpacingMinutes: config.minSpacingMinutes,
      maxUploadMB: config.maxUploadMB,
      retentionDays: config.retentionDays,
      ffprobe: await ffprobeAvailable(),
      totp: !!config.totpSecret,
      publicBaseUrl: !!config.publicBaseUrl,
      counters: jobs.counters(),
      sessions: Object.values(db.sessions).length,
    });
  }
  if (p === '/api/settings' && m === 'POST') {
    const b = await readJson(req);
    const changes = {};
    for (const k of ['killSwitch', 'youtubeVerified']) if (typeof b[k] === 'boolean' && b[k] !== db.settings[k]) changes[k] = db.settings[k] = b[k];
    save();
    if (Object.keys(changes).length) audit('settings.changed', changes);
    return send(res, 200, { settings: db.settings });
  }
  if (p === '/api/guard/check' && m === 'POST') return send(res, 200, jobs.guardCheck(await readJson(req)));
  if (p === '/api/uploads' && m === 'PUT') return handleUpload(req, res);
  if (p === '/api/uploads/lookup' && m === 'GET') {
    const fp = url.searchParams.get('fingerprint');
    const size = +url.searchParams.get('size');
    const u = Object.values(db.uploads).find((x) => x.fingerprint === fp && x.size === size && !x.deleted && fs.existsSync(x.path));
    return send(res, 200, { upload: u ? publicUpload(u) : null });
  }
  if (fm && m === 'GET') return serveUpload(req, res, db.uploads[fm[1]]);

  if (p === '/api/jobs' && m === 'POST') {
    const body = await readJson(req);
    try {
      const r = await jobs.createJob(body, { idempotencyKey: String(req.headers['idempotency-key'] || '').slice(0, 100) || null });
      return send(res, r.replay ? 200 : 201, { job: jobView(r.job), warnings: r.warnings, replay: !!r.replay });
    } catch (e) {
      if (e instanceof jobs.GuardError) {
        audit('guard.blocked', { code: e.code, message: e.message, uploadId: body.uploadId, platforms: (body.platforms || []).map((x) => x.id) });
        return fail(res, e.status, e.code, e.message, e.extra);
      }
      throw e;
    }
  }
  if (p === '/api/jobs' && m === 'GET') {
    const limit = Math.min(200, +url.searchParams.get('limit') || 50);
    const list = Object.values(db.jobs).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit).map(jobView);
    return send(res, 200, { jobs: list });
  }
  const jm = p.match(/^\/api\/jobs\/(job_[a-f0-9]{16})(\/retry|\/cancel)?$/);
  if (jm) {
    try {
      if (!jm[2] && m === 'GET') return db.jobs[jm[1]] ? send(res, 200, { job: jobView(db.jobs[jm[1]]) }) : fail(res, 404, 'not_found', 'Job not found');
      if (jm[2] === '/retry' && m === 'POST') return send(res, 200, { job: jobView(jobs.retry(jm[1], (await readJson(req)).platforms)) });
      if (jm[2] === '/cancel' && m === 'POST') return send(res, 200, { job: jobView(jobs.cancel(jm[1])) });
    } catch (e) {
      if (e instanceof jobs.GuardError) return fail(res, e.status, e.code, e.message, e.extra);
      throw e;
    }
  }
  if (p === '/api/audit' && m === 'GET') return send(res, 200, { entries: auditQuery({ limit: Math.min(500, +url.searchParams.get('limit') || 100), before: +url.searchParams.get('before') || undefined, type: url.searchParams.get('type') || undefined, jobId: url.searchParams.get('jobId') || undefined }) });
  if (p === '/api/audit/verify' && m === 'GET') return send(res, 200, auditVerify());
  if (p === '/api/audit/export' && m === 'GET') {
    const fmt = url.searchParams.get('format') || 'csv';
    if (fmt === 'jsonl') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Content-Disposition': 'attachment; filename="audit.jsonl"', 'Cache-Control': 'no-store' });
      return res.end(auditAll().map((e) => JSON.stringify(e)).join('\n'));
    }
    const rows = [];
    for (const j of Object.values(db.jobs).sort((a, b) => a.createdAt - b.createdAt))
      for (const [pid, t] of Object.entries(j.platforms))
        rows.push({ createdAt: new Date(j.createdAt).toISOString(), jobId: j.id, file: j.upload.name, orientation: j.orientation, platform: pid, status: t.status, outcome: jobs.outcome(t), mode: t.mode, readiness: t.readiness.status, warnings: t.readiness.issues.filter((i) => i.level !== 'info').map((i) => i.code).join(' '), overridden: t.overridden, attempts: t.attempts.length, failStep: t.error && t.error.step, failCode: t.error && t.error.code, failMessage: t.error && t.error.message, url: t.url });
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="publish-log.csv"', 'Cache-Control': 'no-store' });
    return res.end(toCsv(rows));
  }
  return fail(res, 404, 'not_found', 'Unknown endpoint');
}

const server = http.createServer(async (req, res) => {
  secHeaders(res);
  const url = new URL(req.url, 'http://local');
  try {
    if (url.pathname.startsWith('/api/')) await api(req, res, url);
    else if (req.method === 'GET' || req.method === 'HEAD') serveStatic(req, res, url.pathname);
    else fail(res, 405, 'method', 'Method not allowed');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) fail(res, e.status || 500, 'server_error', e.status ? e.message : 'Internal error');
    else res.end();
  }
});
server.requestTimeout = 0; // big uploads over slow mobile links
server.headersTimeout = 60e3;

auth.ensurePasscode();
jobs.startBackground();
server.listen(config.port, config.host, () => {
  console.log(`Video Publisher on http://${config.host}:${config.port}`);
  console.log('Modes:', Object.entries(config.modes).map(([k, v]) => `${k}=${v}`).join(' '));
  if (!config.cookieSecure) console.log('⚠ COOKIE_SECURE=false — only acceptable for local development. Use HTTPS in production.');
});
