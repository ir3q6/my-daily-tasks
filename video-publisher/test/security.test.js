import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-'));
const auth = await import('../server/auth.js');

test('webhook body signatures verify and reject tampering / stale timestamps', () => {
  const ts = Math.floor(Date.now() / 1000);
  const body = '{"jobId":"job_x","status":"success"}';
  const sig = auth.signBody(ts, body);
  assert.equal(auth.verifyBodySig(ts, body, sig), true);
  assert.equal(auth.verifyBodySig(ts, body.replace('success', 'failed'), sig), false);
  assert.equal(auth.verifyBodySig(ts - 3600, body, auth.signBody(ts - 3600, body)), false);
});

test('signed file URLs expire and are bound to one upload', () => {
  const url = new URL('http://x' + auth.signFileUrl('up_0123456789abcdef', 5));
  const exp = url.searchParams.get('exp'), sig = url.searchParams.get('sig');
  assert.equal(auth.verifyFileSig('up_0123456789abcdef', exp, sig), true);
  assert.equal(auth.verifyFileSig('up_ffffffffffffffff', exp, sig), false);
  assert.equal(auth.verifyFileSig('up_0123456789abcdef', String(Math.floor(Date.now() / 1000) - 1), sig), false);
});

test('TOTP matches RFC 6238 test vector', () => {
  // RFC 6238 SHA1 secret "12345678901234567890" (base32 GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ), T=59s → 94287082 (8 digits) → last 6: 287082
  assert.equal(auth.totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59000), '287082');
});

test('passcode hashes are salted scrypt', () => {
  const a = auth.hashPasscode('correct horse battery'), b = auth.hashPasscode('correct horse battery');
  assert.match(a, /^scrypt\$/);
  assert.notEqual(a, b);
});
