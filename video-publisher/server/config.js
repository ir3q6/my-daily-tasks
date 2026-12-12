import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PLATFORMS, PLATFORM_IDS } from '../public/js/platforms.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Tiny .env loader (no dependency). Real environment variables win.
function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}
loadEnv(path.join(ROOT, '.env'));
const env = process.env;
const num = (v, d) => (v !== undefined && v !== '' && !isNaN(+v) ? +v : d);

const dataDir = path.resolve(ROOT, env.DATA_DIR || 'data');
fs.mkdirSync(path.join(dataDir, 'uploads'), { recursive: true, mode: 0o700 });

// Server-side secrets, generated once and kept out of the browser and git.
const secretsFile = path.join(dataDir, 'secrets.json');
let secrets = {};
if (fs.existsSync(secretsFile)) secrets = JSON.parse(fs.readFileSync(secretsFile, 'utf8'));
let dirty = false;
for (const k of ['signingKey', 'webhookSecret']) {
  if (!secrets[k]) {
    secrets[k] = crypto.randomBytes(32).toString('hex');
    dirty = true;
  }
}
if (dirty) fs.writeFileSync(secretsFile, JSON.stringify(secrets, null, 2), { mode: 0o600 });
// A shared secret you also paste into n8n/Make can be pinned via env (not persisted).
if (env.WEBHOOK_SECRET) secrets = { ...secrets, webhookSecret: env.WEBHOOK_SECRET };

const modes = {}, webhookUrls = {}, dailyLimits = {};
for (const id of PLATFORM_IDS) {
  const K = id.toUpperCase();
  // Extension platforms stay disabled until explicitly configured with their own PUBLISH_MODE_<ID>.
  const fallback = PLATFORMS[id].extension ? 'disabled' : env.PUBLISH_MODE || 'simulate';
  modes[id] = (env[`PUBLISH_MODE_${K}`] || fallback).toLowerCase(); // simulate | webhook | direct | disabled
  webhookUrls[id] = env[`WEBHOOK_URL_${K}`] || env.WEBHOOK_URL || '';
  dailyLimits[id] = num(env[`DAILY_LIMIT_${K}`], PLATFORMS[id].dailySoft);
}

export const config = {
  root: ROOT,
  publicDir: path.join(ROOT, 'public'),
  dataDir,
  uploadsDir: path.join(dataDir, 'uploads'),
  port: num(env.PORT, 8787),
  host: env.HOST || '127.0.0.1',
  production: env.NODE_ENV === 'production',
  publicBaseUrl: (env.PUBLIC_BASE_URL || '').replace(/\/$/, ''),
  cookieSecure: env.COOKIE_SECURE ? env.COOKIE_SECURE === 'true' : env.NODE_ENV === 'production',
  trustProxy: env.TRUST_PROXY === 'true',
  sessionIdleHours: num(env.SESSION_IDLE_HOURS, 24),
  sessionMaxDays: num(env.SESSION_MAX_DAYS, 14),
  passcodeHash: env.APP_PASSCODE_HASH || '',
  totpSecret: env.TOTP_SECRET || '',
  maxUploadMB: num(env.MAX_UPLOAD_MB, 4096),
  retentionDays: num(env.UPLOAD_RETENTION_DAYS, 7),
  duplicateCooldownHours: num(env.DUPLICATE_COOLDOWN_HOURS, 24),
  minSpacingMinutes: num(env.MIN_SPACING_MINUTES, 5),
  callbackTimeoutMinutes: num(env.CALLBACK_TIMEOUT_MINUTES, 30),
  simulateFailRate: num(env.SIMULATE_FAIL_RATE, 0.1),
  signedUrlMinutes: num(env.SIGNED_URL_MINUTES, 120),
  modes,
  webhookUrls,
  dailyLimits,
  secrets,
  // Direct API credentials (only read by server-side adapters, never sent to the browser)
  tiktok: {
    clientKey: env.TIKTOK_CLIENT_KEY, clientSecret: env.TIKTOK_CLIENT_SECRET,
    refreshToken: env.TIKTOK_REFRESH_TOKEN, privacyLevel: env.TIKTOK_PRIVACY_LEVEL || 'SELF_ONLY',
  },
  youtube: {
    clientId: env.YOUTUBE_CLIENT_ID, clientSecret: env.YOUTUBE_CLIENT_SECRET,
    refreshToken: env.YOUTUBE_REFRESH_TOKEN, privacyStatus: env.YOUTUBE_PRIVACY_STATUS || 'private',
    categoryId: env.YOUTUBE_CATEGORY_ID || '22',
  },
  instagram: {
    userId: env.IG_USER_ID, accessToken: env.IG_ACCESS_TOKEN, graphVersion: env.IG_GRAPH_VERSION || 'v22.0',
  },
};
