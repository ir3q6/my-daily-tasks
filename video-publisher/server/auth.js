import crypto from 'node:crypto';
import { config } from './config.js';
import { db, save, audit } from './store.js';

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 96 * 1024 * 1024 };
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

export function hashPasscode(pass) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pass.normalize('NFKC'), salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

function verifyPasscode(pass, stored) {
  try {
    const [alg, N, r, p, salt, key] = stored.split('$');
    if (alg !== 'scrypt') return false;
    const expected = Buffer.from(key, 'base64');
    const got = crypto.scryptSync(String(pass).normalize('NFKC'), Buffer.from(salt, 'base64'), expected.length, { N: +N, r: +r, p: +p, maxmem: SCRYPT.maxmem });
    return crypto.timingSafeEqual(got, expected);
  } catch {
    return false;
  }
}

/** On first start with no passcode configured, generate one and print it once. */
export function ensurePasscode() {
  if (config.passcodeHash) return;
  if (db.auth.passcodeHash) return;
  const pass = crypto.randomBytes(9).toString('base64url');
  db.auth.passcodeHash = hashPasscode(pass);
  save(true);
  console.log('\n================ FIRST RUN ================');
  console.log('  Generated passcode (shown ONCE):  ' + pass);
  console.log('  Change it with:  npm run set-passcode');
  console.log('==========================================\n');
}
const storedHash = () => config.passcodeHash || db.auth.passcodeHash;

// ---------- TOTP (RFC 6238), optional second factor ----------
function base32Decode(s) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of s.replace(/=+$/, '').toUpperCase().replace(/\s/g, '')) {
    const v = A.indexOf(c);
    if (v < 0) continue;
    bits += v.toString(2).padStart(5, '0');
  }
  const out = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(out);
}
export function totp(secret, t = Date.now(), step = 30) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(t / 1000 / step)));
  const h = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const o = h[h.length - 1] & 0xf;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1e6)).padStart(6, '0');
}
let lastTotpUsed = '';
function verifyTotp(code) {
  if (!config.totpSecret) return true;
  code = String(code || '').replace(/\s/g, '');
  for (const d of [-1, 0, 1]) {
    const c = totp(config.totpSecret, Date.now() + d * 30000);
    if (c.length === code.length && crypto.timingSafeEqual(Buffer.from(c), Buffer.from(code)) && c + d !== lastTotpUsed) {
      lastTotpUsed = c + d; // block immediate replay of the same code
      return true;
    }
  }
  return false;
}

// ---------- Login throttling ----------
// Per-IP exponential lockout + a global ceiling (single-user app: many failures = attack).
const fails = new Map(); // ip -> {count, until}
let globalFails = [];
export function loginBlocked(ip) {
  const now = Date.now();
  globalFails = globalFails.filter((t) => now - t < 3600e3);
  if (globalFails.length >= 30) return Math.ceil((globalFails[0] + 3600e3 - now) / 1000);
  const f = fails.get(ip);
  if (f && f.until > now) return Math.ceil((f.until - now) / 1000);
  return 0;
}

export async function login(ip, ua, passcode, code) {
  const wait = loginBlocked(ip);
  if (wait) return { ok: false, status: 429, error: `Too many attempts. Try again in ${wait}s.` };
  await new Promise((r) => setTimeout(r, 250 + Math.random() * 250)); // blunt timing / brute force
  const ok = typeof passcode === 'string' && passcode.length <= 256 && verifyPasscode(passcode, storedHash()) && verifyTotp(code);
  if (!ok) {
    const f = fails.get(ip) || { count: 0, until: 0 };
    f.count++;
    if (f.count >= 5) f.until = Date.now() + Math.min(3600e3, 60e3 * 2 ** (f.count - 5));
    fails.set(ip, f);
    globalFails.push(Date.now());
    audit('auth.login_failed', { ip, ua: String(ua || '').slice(0, 120), attempt: f.count });
    return { ok: false, status: 401, error: config.totpSecret ? 'Wrong passcode or code.' : 'Wrong passcode.' };
  }
  fails.delete(ip);
  const token = crypto.randomBytes(32).toString('base64url');
  const csrf = crypto.randomBytes(24).toString('base64url');
  const now = Date.now();
  db.sessions[sha(token)] = { csrf, created: now, lastSeen: now, ip, ua: String(ua || '').slice(0, 160) };
  save();
  audit('auth.login', { ip, ua: String(ua || '').slice(0, 120) });
  return { ok: true, token, csrf };
}

export function getSession(token) {
  if (!token) return null;
  const id = sha(token);
  const s = db.sessions[id];
  if (!s) return null;
  const now = Date.now();
  if (now - s.lastSeen > config.sessionIdleHours * 3600e3 || now - s.created > config.sessionMaxDays * 86400e3) {
    delete db.sessions[id];
    save();
    return null;
  }
  if (now - s.lastSeen > 60e3) {
    s.lastSeen = now;
    save();
  }
  return { id, ...s };
}

export function destroySession(id) {
  delete db.sessions[id];
  save();
}
export function destroyAllSessions() {
  db.sessions = {};
  save();
}

export function checkCsrf(session, header) {
  if (!session || typeof header !== 'string') return false;
  const a = Buffer.from(session.csrf), b = Buffer.from(header);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Signed, expiring URLs so an automation (n8n/Make) or Instagram's fetcher can download
// one specific upload without a session cookie.
export function signFileUrl(uploadId, minutes = config.signedUrlMinutes) {
  const exp = Math.floor(Date.now() / 1000) + minutes * 60;
  const sig = crypto.createHmac('sha256', config.secrets.signingKey).update(`${uploadId}.${exp}`).digest('base64url');
  return `/api/files/${uploadId}?exp=${exp}&sig=${sig}`;
}
export function verifyFileSig(uploadId, exp, sig) {
  if (!exp || !sig || +exp < Date.now() / 1000) return false;
  const want = crypto.createHmac('sha256', config.secrets.signingKey).update(`${uploadId}.${exp}`).digest('base64url');
  return want.length === sig.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig));
}

// HMAC for webhook traffic in both directions: header "sha256=<hex>" over "<timestamp>.<raw body>".
export function signBody(ts, body) {
  return 'sha256=' + crypto.createHmac('sha256', config.secrets.webhookSecret).update(`${ts}.${body}`).digest('hex');
}
export function verifyBodySig(ts, body, sig) {
  if (!ts || !sig || Math.abs(Date.now() / 1000 - +ts) > 300) return false;
  const want = signBody(ts, body);
  return want.length === sig.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig));
}
