import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluatePlatform, framingComparison, textFor } from '../public/js/platforms.js';
import { summarize } from '../public/js/audio.js';

const good = { width: 1080, height: 1920, duration: 30, size: 40e6, container: 'mp4', videoCodec: 'avc1', audioCodec: 'mp4a', hasAudio: true, fps: 30, bitrateKbps: 10000, decodable: true };
const audioOk = { analyzed: true, muted: false, silentSegments: [], longestSilence: 0, leadingSilence: 0, silentRatio: 0, loudnessDb: -16, peakDb: -1.5, clipRatio: 0 };
const ctx = { orientation: 'vertical', copy: { caption: 'Hello #test' }, originalContent: true };

test('a spec-perfect vertical file is Ready on TikTok with highest fidelity', () => {
  const r = evaluatePlatform('tiktok', good, audioOk, {}, ctx);
  assert.equal(r.status, 'ready');
  assert.equal(r.fidelity, true);
});

test('horizontal file with Vertical selected is Action Needed (orientation mismatch)', () => {
  const r = evaluatePlatform('tiktok', { ...good, width: 1920, height: 1080 }, audioOk, {}, ctx);
  assert.equal(r.status, 'action');
  assert.ok(r.issues.some((i) => i.code === 'orientation_mismatch'));
});

test('horizontal video can never be a YouTube Short', () => {
  const r = evaluatePlatform('youtube_shorts', { ...good, width: 1920, height: 1080 }, audioOk, {}, { ...ctx, orientation: 'horizontal', copy: { caption: 'x', title: 'T' } });
  assert.ok(r.issues.some((i) => i.code === 'shorts_horizontal' && i.level === 'action'));
});

test('Shorts over 3 minutes are blocked', () => {
  const r = evaluatePlatform('youtube_shorts', { ...good, duration: 200 }, audioOk, {}, { ...ctx, copy: { caption: 'x', title: 'T' } });
  assert.ok(r.issues.some((i) => i.code === 'too_long'));
});

test('podcast mode escalates missing audio and dead air to Action Needed', () => {
  const noAudio = evaluatePlatform('instagram', { ...good, hasAudio: false }, {}, {}, { ...ctx, podcastMode: true });
  assert.equal(noAudio.status, 'action');
  const silent = { ...audioOk, silentSegments: [{ start: 3, end: 9 }], longestSilence: 6, silentRatio: 0.2 };
  assert.equal(evaluatePlatform('instagram', good, silent, {}, { ...ctx, podcastMode: true }).status, 'action');
  assert.equal(evaluatePlatform('instagram', good, silent, {}, ctx).status, 'caution');
});

test('watermark / re-upload signals are cautions', () => {
  const r = evaluatePlatform('instagram', good, audioOk, { watermark: { corner: 'top-left', score: 0.1 } }, { ...ctx, fileName: 'ssstik.io_123.mp4' });
  assert.ok(r.issues.some((i) => i.code === 'watermark'));
  assert.ok(r.issues.some((i) => i.code === 'reupload_name'));
});

test('caption limits and YouTube angle brackets', () => {
  const long = evaluatePlatform('tiktok', good, audioOk, {}, { ...ctx, copy: { caption: 'x'.repeat(2300) } });
  assert.ok(long.issues.some((i) => i.code === 'caption_long'));
  const yt = evaluatePlatform('youtube', { ...good, width: 1920, height: 1080 }, audioOk, {}, { ...ctx, orientation: 'horizontal', copy: { caption: 'a <b>', title: 'ok' } });
  assert.ok(yt.issues.some((i) => i.code === 'yt_angle'));
});

test('per-platform overrides win over the unified caption', () => {
  const copy = { caption: 'main #a', overrides: { tiktok: { caption: 'tt only' } } };
  assert.equal(textFor('tiktok', copy).caption, 'tt only');
  assert.equal(textFor('instagram', copy).caption, 'main #a');
  assert.equal(textFor('youtube', copy).title, 'main');
});

test('framing comparison: 16:9 in a 9:16 screen is ~68% bars', () => {
  const f = framingComparison(1920, 1080);
  assert.equal(Math.round(f.vertical.barsPct), 68);
  assert.equal(f.horizontal.exact, true);
});

test('silence summarizer finds dead air and leading silence', () => {
  const dbs = [...Array(40).fill(-80), ...Array(100).fill(-20), ...Array(80).fill(-70), ...Array(60).fill(-18)]; // 50 ms windows
  const r = summarize(dbs, { silenceDb: -48, minSilence: 1.5 });
  assert.equal(r.silentSegments.length, 2);
  assert.equal(r.leadingSilence, 2);
  assert.equal(r.longestSilence, 4);
});
