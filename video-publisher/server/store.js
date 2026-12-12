import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';

const DB_FILE = path.join(config.dataDir, 'db.json');
const AUDIT_FILE = path.join(config.dataDir, 'audit.jsonl');

const empty = () => ({
  version: 1,
  settings: { killSwitch: false, youtubeVerified: false },
  sessions: {},
  uploads: {},
  jobs: {},
  idempotency: {},
  auth: {},
});

export const db = fs.existsSync(DB_FILE) ? { ...empty(), ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) } : empty();

let saveTimer = null;
export function save(now = false) {
  const write = () => {
    saveTimer = null;
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db), { mode: 0o600 });
    fs.renameSync(tmp, DB_FILE); // atomic replace
  };
  if (now) return write();
  if (!saveTimer) saveTimer = setTimeout(write, 150);
}
process.on('exit', () => saveTimer && save(true));

// ---------- Append-only, hash-chained audit log ----------
// Each entry stores the previous entry's hash; editing or deleting a line breaks the chain,
// which /api/audit/verify detects.
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
let lastSeq = 0, lastHash = 'GENESIS';
if (fs.existsSync(AUDIT_FILE)) {
  const lines = fs.readFileSync(AUDIT_FILE, 'utf8').trim().split('\n').filter(Boolean);
  if (lines.length) {
    const last = JSON.parse(lines[lines.length - 1]);
    lastSeq = last.seq;
    lastHash = last.hash;
  }
}

export function audit(type, data = {}) {
  const entry = { seq: ++lastSeq, ts: new Date().toISOString(), type, ...data, prev: lastHash };
  entry.hash = sha(JSON.stringify(entry));
  lastHash = entry.hash;
  fs.appendFileSync(AUDIT_FILE, JSON.stringify(entry) + '\n', { mode: 0o600 });
  return entry;
}

function readAll() {
  if (!fs.existsSync(AUDIT_FILE)) return [];
  return fs.readFileSync(AUDIT_FILE, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

export function auditQuery({ limit = 100, before, type, jobId } = {}) {
  let all = readAll();
  if (type) all = all.filter((e) => e.type === type || e.type.startsWith(type + '.'));
  if (jobId) all = all.filter((e) => e.jobId === jobId);
  if (before) all = all.filter((e) => e.seq < before);
  return all.slice(-limit).reverse();
}

export function auditVerify() {
  let prev = 'GENESIS', n = 0;
  for (const e of readAll()) {
    const { hash, ...rest } = e;
    if (e.prev !== prev || sha(JSON.stringify(rest)) !== hash) return { ok: false, brokenAt: e.seq, checked: n };
    prev = hash;
    n++;
  }
  return { ok: true, checked: n };
}

export function auditAll() {
  return readAll();
}
