import { api, ApiError, setCsrf, uploadFile } from './api.js';
import { PLATFORMS, PLATFORM_IDS, BUILTIN_PRESETS, ORIENTATIONS, evaluatePlatform, framingComparison, hashtagsIn, textFor, codecName } from './platforms.js';
import { fastPrecheck, analyzeFrames } from './preflight.js';
import { quickFingerprint } from './mp4.js';
import { analyzeAudio, chime, unlockAudio, DECODE_LIMIT_MB } from './audio.js';
import { drawOverlay, drawFraming } from './safezones.js';
import { saveDraft, listDrafts, deleteDraft } from './drafts.js';

// ---------------- helpers ----------------
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmtBytes = (b) => (b > 1073741824 ? (b / 1073741824).toFixed(2) + ' GB' : b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.round(b / 1024) + ' KB');
const fmtDur = (s) => (isFinite(s) ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}` : '?');
const fmtWhen = (t) => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const STATUS_LABEL = { ready: 'Ready', caution: 'Caution', action: 'Action Needed' };
const OUTCOME_LABEL = { success: 'Success', 'warning-override': 'Success · override', failed: 'Failed', pending: 'Pending', cancelled: 'Cancelled' };
let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

// ---------------- prefs & state ----------------
const PREFS_KEY = 'vp.prefs';
// Storage can be missing in private/sandboxed browsers: never let it break the app.
const memStore = {};
const ls = {
  get(k) { try { return localStorage.getItem(k); } catch { return memStore[k] ?? null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { memStore[k] = v; } },
};
const readJson = (k, d) => { try { return JSON.parse(ls.get(k)) ?? d; } catch { return d; } };
const prefs = { chimes: true, autoAudio: !/iPhone|iPad|Android/i.test(navigator.userAgent), silenceDb: -48, minSilence: 3, ...readJson(PREFS_KEY, {}) };
const savePrefs = () => ls.set(PREFS_KEY, JSON.stringify(prefs));
const customPresets = () => readJson('vp.presets', []);

// In-page confirm/prompt (native dialogs are ugly on iOS and blocked in sandboxed viewers).
function ask(message, { input = null, okText = 'OK', danger = false } = {}) {
  return new Promise((resolve) => {
    const dlg = $('#askDlg');
    $('#askMsg').textContent = message;
    const inp = $('#askInput');
    inp.hidden = input === null;
    inp.value = input || '';
    const ok = $('#askOk');
    ok.textContent = okText;
    ok.className = 'btn ' + (danger ? 'danger' : 'primary');
    const done = (v) => { dlg.onclose = null; if (dlg.open) dlg.close(); resolve(v); };
    ok.onclick = (e) => { e.preventDefault(); done(input === null ? true : inp.value.trim() || null); };
    $('#askCancel').onclick = (e) => { e.preventDefault(); done(input === null ? false : null); };
    dlg.onclose = () => resolve(input === null ? false : null);
    dlg.showModal();
    if (input !== null) inp.focus();
  });
}

const CHECKS = [
  { id: 'audio', label: 'Audio verified', hint: 'Track present, audible, not muted' },
  { id: 'silence', label: 'Silent segments checked', hint: 'Dead air reviewed or intended' },
  { id: 'safezones', label: 'Safe Zones clear', hint: 'No text/faces under platform buttons or captions' },
  { id: 'watermark', label: 'No unwanted watermarks', hint: 'No other-app logos, stock or template watermarks' },
  { id: 'original', label: 'Original content / I hold the rights', hint: 'Not an unverified re-upload' },
  { id: 'platforms', label: 'Target platforms & accounts verified', hint: 'Right accounts, right selection' },
];

const S = {
  cfg: null,
  file: null, url: null, meta: null, frames: null, audio: null, fingerprint: null, runId: 0,
  orientation: 'vertical', podcastMode: false, platforms: new Set(['tiktok', 'instagram', 'youtube_shorts']),
  include: {}, readiness: {}, overlay: 'all', preset: null,
  copy: { caption: '', title: '', overrides: {} },
  checklist: {}, autoChecked: {},
  guard: null, busy: false, jobs: [], jobFilter: 'all', seen: {}, compare: false,
};

// ---------------- boot / auth ----------------
async function boot() {
  try {
    if (!window.VP_DEMO && 'serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  } catch {}
  const s = await api('/api/session').catch(() => ({ authenticated: false }));
  if (s.authenticated) {
    setCsrf(s.csrf);
    return startApp();
  }
  $('#totpField').hidden = !s.totp;
  $('#login').hidden = false;
  $('#passcode').focus();
}

$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  unlockAudio();
  $('#loginError').textContent = '';
  const btn = e.submitter || $('#loginForm button');
  btn.disabled = true;
  try {
    const r = await api('/api/login', { method: 'POST', body: { passcode: $('#passcode').value, code: $('#totp').value } });
    setCsrf(r.csrf);
    $('#passcode').value = '';
    $('#login').hidden = true;
    startApp();
  } catch (err) {
    $('#loginError').textContent = err.message;
  } finally {
    btn.disabled = false;
  }
});

function onAuthLost() {
  $('#app').hidden = true;
  $('#login').hidden = false;
  toast('Session ended — sign in again');
}

async function startApp() {
  $('#app').hidden = false;
  try {
    S.cfg = await api('/api/config');
  } catch (e) {
    if (e.status === 401) return onAuthLost();
    throw e;
  }
  // keep only platforms the server can actually publish to
  for (const p of [...S.platforms]) if (S.cfg.platforms[p].mode === 'disabled') S.platforms.delete(p);
  renderPresets();
  renderOrientation();
  renderPlatforms();
  renderChecklist();
  renderCopy();
  renderSettings();
  updateBadges();
  updatePublishBar();
  pollJobs();
}

// ---------------- tabs ----------------
$$('.tabbar button').forEach((b) =>
  b.addEventListener('click', () => {
    const tab = b.dataset.tab;
    $$('.tabbar button').forEach((x) => x.classList.toggle('on', x === b));
    $$('.tab').forEach((t) => (t.hidden = t.id !== 'tab-' + tab));
    $('#title').textContent = { publish: 'Publish', activity: 'Activity', drafts: 'Drafts', settings: 'Settings' }[tab];
    $('#publishBar').hidden = tab !== 'publish';
    if (tab === 'activity') {
      $('#activityDot').hidden = true;
      pollJobs();
      refreshConfig();
    }
    if (tab === 'drafts') renderDrafts();
    if (tab === 'settings') refreshConfig().then(renderSettings);
    window.scrollTo(0, 0);
  })
);

async function refreshConfig() {
  try {
    S.cfg = await api('/api/config');
    updateBadges();
  } catch (e) {
    if (e.status === 401) onAuthLost();
  }
}

function updateBadges() {
  const sel = [...S.platforms];
  $('#modeBadge').hidden = !sel.length || !sel.every((p) => S.cfg.platforms[p].mode === 'simulate');
  $('#killBadge').hidden = !S.cfg.settings.killSwitch;
}

// ---------------- presets ----------------
function renderPresets() {
  const all = [...BUILTIN_PRESETS, ...customPresets()];
  $('#presets').innerHTML = all
    .map((p) => `<button class="preset ${S.preset === p.id ? 'on' : ''}" data-id="${esc(p.id)}" type="button"><span>${esc(p.icon || '⭐')}</span><span>${esc(p.name)}<small>${p.platforms.map((x) => PLATFORMS[x]?.short || x).join(' · ')}</small></span></button>`)
    .join('');
  $$('#presets .preset').forEach((b) => b.addEventListener('click', () => applyPreset(all.find((p) => p.id === b.dataset.id))));
}
function applyPreset(p) {
  S.preset = p.id;
  S.orientation = p.orientation;
  S.platforms = new Set(p.platforms.filter((x) => S.cfg.platforms[x] && S.cfg.platforms[x].mode !== 'disabled'));
  S.podcastMode = !!p.podcastMode;
  S.overlay = p.overlay || 'all';
  S.include = {};
  $('#podcastMode').checked = S.podcastMode;
  renderPresets();
  renderOrientation();
  renderPlatforms();
  onConfigChanged();
  toast(`Preset: ${p.name}`);
}
$('#savePresetBtn').addEventListener('click', async () => {
  const name = await ask('Preset name', { okText: 'Save', input: `${ORIENTATIONS[S.orientation].label}: ${[...S.platforms].map((p) => PLATFORMS[p].short).join('+')}` });
  if (!name) return;
  const list = customPresets();
  const p = { id: 'c_' + Date.now(), name: name.slice(0, 40), icon: '⭐', orientation: S.orientation, platforms: [...S.platforms], podcastMode: S.podcastMode, overlay: S.overlay };
  list.push(p);
  ls.set('vp.presets', JSON.stringify(list));
  S.preset = p.id;
  renderPresets();
  toast('Preset saved');
});

// ---------------- orientation / podcast / platforms ----------------
function renderOrientation() {
  $$('#orientSeg button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.v === S.orientation)));
  $('#stage').classList.toggle('horizontal', S.orientation === 'horizontal');
  const m = S.meta;
  const w = $('#orientWarn');
  if (m && m.width && m.height && Math.abs(m.width / m.height - 1) > 0.02) {
    const fileO = m.height > m.width ? 'vertical' : 'horizontal';
    if (fileO !== S.orientation) {
      w.hidden = false;
      w.innerHTML = `<span>File is ${m.width}×${m.height} (${fileO}) but ${esc(ORIENTATIONS[S.orientation].label)} is selected.</span><button class="btn small" type="button">Switch</button>`;
      $('button', w).onclick = () => {
        S.orientation = fileO;
        S.preset = null;
        renderPresets();
        renderOrientation();
        onConfigChanged();
      };
    } else w.hidden = true;
  } else w.hidden = true;
}
$$('#orientSeg button').forEach((b) =>
  b.addEventListener('click', () => {
    S.orientation = b.dataset.v;
    S.preset = null;
    renderPresets();
    renderOrientation();
    onConfigChanged();
  })
);
$('#podcastMode').addEventListener('change', (e) => {
  S.podcastMode = e.target.checked;
  if (S.podcastMode && S.file && !S.audio && S.meta && S.meta.hasAudio !== false) runAudio();
  onConfigChanged();
});

function renderPlatforms() {
  $('#platformGrid').innerHTML = PLATFORM_IDS.map((pid) => {
    const p = PLATFORMS[pid];
    const c = S.cfg.platforms[pid];
    const disabled = c.mode === 'disabled';
    const r = S.readiness[pid];
    const on = S.platforms.has(pid);
    return `<button type="button" class="ptoggle ${on ? 'on' : ''} ${disabled ? 'disabled' : ''}" data-pid="${pid}" ${disabled ? 'aria-disabled="true"' : ''} aria-pressed="${on}">
      <span class="name"><span class="dot" style="background:${p.color}"></span>${esc(p.name)}</span>
      <span class="sub">${disabled ? 'not configured' : esc(c.mode)} · ${p.preferred === 'vertical' ? '9:16' : '16:9'}</span>
      ${on && r ? `<span class="b badge ${r.status}">${STATUS_LABEL[r.status]}</span>` : ''}
    </button>`;
  }).join('');
  $$('#platformGrid .ptoggle').forEach((b) =>
    b.addEventListener('click', () => {
      const pid = b.dataset.pid;
      if (S.cfg.platforms[pid].mode === 'disabled') return toast(`${PLATFORMS[pid].name}: set PUBLISH_MODE_${pid.toUpperCase()} on the server`);
      S.platforms.has(pid) ? S.platforms.delete(pid) : S.platforms.add(pid);
      S.preset = null;
      renderPresets();
      onConfigChanged();
    })
  );
}

function onConfigChanged() {
  evaluate();
  renderPlatforms();
  renderOverlayChips();
  drawStageOverlay();
  renderCopy();
  updateBadges();
  if (S.compare) renderCompare();
}

// ---------------- file + analysis pipeline ----------------
$('#fileInput').addEventListener('change', (e) => {
  unlockAudio();
  const f = e.target.files[0];
  if (f) loadFile(f);
  e.target.value = '';
});

function resetFile() {
  if (S.url) URL.revokeObjectURL(S.url);
  Object.assign(S, { file: null, url: null, meta: null, frames: null, audio: null, fingerprint: null, readiness: {}, include: {}, guard: null, autoChecked: {} });
  for (const k of ['audio', 'silence']) delete S.checklist[k];
  $('#preview').removeAttribute('src');
  $('#preview').load();
  $('#previewCard').hidden = true;
  $('#reportCard').hidden = true;
  $('#fastResult').hidden = true;
  $('#picker').classList.remove('has-file');
  $('#pickTitle').textContent = 'Choose video';
  $('#pickSub').textContent = 'Photos, Files, or iCloud Drive · nothing uploads yet';
  $('#wave').hidden = true;
  $('#audioSummary').innerHTML = '';
}

function progress(frac, label) {
  const el = $('#progressLine');
  if (frac == null) return (el.hidden = true);
  el.hidden = false;
  $('div', el).style.width = Math.round(frac * 100) + '%';
  $('span', el).textContent = label;
}

async function loadFile(file) {
  resetFile();
  const run = ++S.runId;
  S.file = file;
  S.url = URL.createObjectURL(file);
  $('#picker').classList.add('has-file');
  $('#pickTitle').textContent = file.name;
  $('#pickSub').textContent = `${fmtBytes(file.size)} · tap to replace`;
  $('#preview').src = S.url;
  $('#previewCard').hidden = false;
  $('#reportCard').hidden = false;
  progress(0.08, 'Fast pre-check (local, no upload)…');

  S.meta = await fastPrecheck(file, S.url);
  if (run !== S.runId) return;
  renderFast();
  renderMeta();
  renderOrientation();
  onConfigChanged();
  renderChecklist();

  progress(0.25, 'Fingerprinting for duplicate guard…');
  try {
    S.fingerprint = await quickFingerprint(file);
    S.guard = await api('/api/guard/check', { method: 'POST', body: { fingerprint: S.fingerprint, platforms: [...S.platforms] } });
    if (run !== S.runId) return;
    renderFast();
  } catch {}

  progress(0.4, 'Sampling frames (bars · watermark · safe zones)…');
  try {
    S.frames = await analyzeFrames(S.url, S.meta, PLATFORM_IDS);
  } catch (e) {
    S.frames = { error: e.message };
  }
  if (run !== S.runId) return;
  onConfigChanged();

  if (S.meta.hasAudio === false) {
    S.audio = null;
    renderAudio();
  } else if (prefs.autoAudio || S.podcastMode) {
    await runAudio(run);
  } else renderAudio();
  if (run !== S.runId) return;
  progress(null);
  const worst = worstStatus();
  chime(worst === 'ready' ? 'done' : 'warning', prefs.chimes);
  toast(worst === 'ready' ? 'Pre-flight passed ✓' : `Pre-flight: ${STATUS_LABEL[worst]} — see report`);
}

async function runAudio(run = S.runId) {
  if (!S.file) return;
  const btn = $('#analyzeAudioBtn');
  btn.disabled = true;
  btn.textContent = 'Analyzing…';
  try {
    const minSilence = S.podcastMode ? Math.max(1, prefs.minSilence * (2 / 3)) : prefs.minSilence;
    S.audio = await analyzeAudio(S.file, { podcastMode: S.podcastMode, silenceDb: prefs.silenceDb, minSilence }, (f, label) => run === S.runId && progress(0.5 + f * 0.5, label));
  } catch (e) {
    S.audio = { analyzed: false, error: e.message || 'Audio analysis failed' };
  }
  btn.disabled = false;
  btn.textContent = 'Re-analyze';
  if (run !== S.runId) return;
  // Auto-tick checklist items the analyzer actually verified
  if (S.audio && S.audio.analyzed) {
    const audioOk = S.meta.hasAudio !== false && !S.audio.muted;
    const silenceOk = audioOk && !(S.audio.longestSilence >= (S.podcastMode ? 2 : 4));
    S.autoChecked.audio = audioOk;
    S.autoChecked.silence = silenceOk;
    if (audioOk) S.checklist.audio = true;
    if (silenceOk) S.checklist.silence = true;
  }
  renderAudio();
  renderChecklist();
  onConfigChanged();
  progress(null);
  if (S.audio && S.audio.analyzed && (S.audio.muted || S.audio.longestSilence >= (S.podcastMode ? 2 : 4))) chime('warning', prefs.chimes);
}
$('#analyzeAudioBtn').addEventListener('click', () => {
  unlockAudio();
  runAudio();
});

function renderFast() {
  const m = S.meta;
  if (!m) return;
  const el = $('#fastResult');
  el.hidden = false;
  const pills = [
    `⚡ ${m.elapsedMs} ms`,
    m.width ? `${m.width}×${m.height}` : 'dims ?',
    m.width ? `${(m.width / m.height).toFixed(3)} (${m.height > m.width ? '9:16-ish' : '16:9-ish'})` : '',
    fmtDur(m.duration),
    fmtBytes(m.size),
    m.videoCodec ? codecName(m.videoCodec) : '',
    m.hasAudio === false ? '🔇 no audio' : m.audioCodec ? codecName(m.audioCodec) : '',
  ].filter(Boolean);
  let html = pills.map((p) => `<span class="pill">${esc(p)}</span>`).join('');
  if (S.guard && S.guard.duplicates.length) {
    const names = [...new Set(S.guard.duplicates.map((d) => PLATFORMS[d.platform].name))].join(', ');
    html += `<div class="inline-warn" style="width:100%"><span>⚠️ This file was already sent to ${esc(names)} in the last ${S.guard.cooldownHours} h.</span></div>`;
  }
  el.innerHTML = html;
}

function renderMeta() {
  const m = S.meta;
  const rows = [
    ['File', m.name],
    ['Size', fmtBytes(m.size)],
    ['Container', `${m.container || '?'}${m.brand ? ` (${m.brand.trim()})` : ''}${m.fastStart === false ? ' · moov at end (not fast-start)' : ''}`],
    ['Dimensions', m.width ? `${m.width}×${m.height}${m.rotation ? ` (rotated ${m.rotation}°)` : ''}` : 'unknown'],
    ['Aspect', m.width ? (m.width / m.height).toFixed(4) : '?'],
    ['Duration', isFinite(m.duration) ? `${fmtDur(m.duration)} (${m.duration.toFixed(2)} s)` : '?'],
    ['Video', `${codecName(m.videoCodec)}${m.fps ? ` · ${m.fps.toFixed(2)} fps${m.vfr ? ' (variable)' : ''}` : ''}${m.hdr ? ` · ${m.hdr}` : ''}`],
    ['Bitrate', m.bitrateKbps ? `${(m.bitrateKbps / 1000).toFixed(1)} Mbps total${m.videoBitrateKbps ? ` · video ${(m.videoBitrateKbps / 1000).toFixed(1)}` : ''}` : '?'],
    ['Audio', m.hasAudio === false ? 'none' : m.hasAudio == null ? 'unknown' : `${codecName(m.audioCodec)}${m.audioChannels ? ` · ${m.audioChannels} ch` : ''}${m.audioSampleRate ? ` · ${(m.audioSampleRate / 1000).toFixed(1)} kHz` : ''}${m.audioBitrateKbps ? ` · ${Math.round(m.audioBitrateKbps)} kbps` : ''}`],
  ];
  $('#metaTable').innerHTML = rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('');
}

// ---------------- audio panel ----------------
function renderAudio() {
  const a = S.audio, el = $('#audioSummary'), wave = $('#wave');
  const btn = $('#analyzeAudioBtn');
  if (S.meta && S.meta.hasAudio === false) {
    btn.hidden = true;
    wave.hidden = true;
    el.innerHTML = `<div class="ferr">🔇 <b>No audio track.</b> ${S.podcastMode ? 'For a podcast/talking clip this is almost certainly an export mistake.' : 'Confirm this is intentional (you can add sound in-app on some platforms).'}</div>`;
    return;
  }
  btn.hidden = false;
  if (!a) {
    wave.hidden = true;
    el.innerHTML = `<span class="muted">Not analyzed yet${S.file && S.file.size / 1048576 > DECODE_LIMIT_MB ? ' — large file: a real-time scan will be used' : ''}.</span>`;
    return;
  }
  if (!a.analyzed) {
    wave.hidden = true;
    el.innerHTML = `<div class="ferr">${esc(a.error)}</div>`;
    return;
  }
  wave.hidden = false;
  drawWave();
  const segs = a.silentSegments;
  el.innerHTML = `
    <div>${a.muted ? '🔇 <b>Track is silent/muted.</b>' : `Loudness ≈ <b>${a.loudnessDb.toFixed(1)} dBFS</b> RMS · peak ${a.peakDb.toFixed(1)} dBFS${a.clipRatio > 0.001 ? ' · <b>clipping</b>' : ''}`}</div>
    <div>${segs.length ? `<b>${segs.length}</b> silent segment(s) ≥ ${a.minSilence.toFixed(1)} s (below ${a.silenceDb} dBFS) · ${(a.silentRatio * 100).toFixed(1)}% of runtime` : `✓ No dead air ≥ ${a.minSilence.toFixed(1)} s`}${a.leadingSilence >= 1 ? ` · starts with ${a.leadingSilence.toFixed(1)} s silence` : ''}</div>
    <div class="segs">${segs.slice(0, 30).map((s) => `<button class="chip" type="button" data-t="${s.start}">${fmtDur(s.start)}–${fmtDur(s.end)} · ${(s.end - s.start).toFixed(1)}s</button>`).join('')}</div>
    <div class="muted small-text">Method: ${a.method === 'realtime' ? 'real-time scan (large file)' : 'full decode'} · RMS-based estimate, not true LUFS.</div>`;
  $$('.segs .chip', el).forEach((b) => b.addEventListener('click', () => seek(+b.dataset.t)));
}
function seek(t) {
  const v = $('#preview');
  v.currentTime = t;
  v.play().catch(() => {});
}
function drawWave() {
  const a = S.audio, cv = $('#wave');
  if (!a || !a.analyzed || cv.hidden) return;
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth, H = cv.clientHeight;
  cv.width = W * dpr;
  cv.height = H * dpr;
  const c = cv.getContext('2d');
  c.scale(dpr, dpr);
  const css = getComputedStyle(document.documentElement);
  const dur = a.duration || S.meta.duration;
  c.fillStyle = 'rgba(214,48,49,.25)';
  for (const s of a.silentSegments) c.fillRect((s.start / dur) * W, 0, ((s.end - s.start) / dur) * W, H);
  const env = a.envelope;
  c.fillStyle = css.getPropertyValue('--accent');
  const bw = W / env.length;
  env.forEach((db, i) => {
    const hgt = Math.max(1, ((Math.max(-70, db) + 70) / 70) * (H - 4));
    c.fillRect(i * bw, (H - hgt) / 2, Math.max(1, bw - 0.5), hgt);
  });
  const v = $('#preview');
  if (v.duration) {
    c.fillStyle = css.getPropertyValue('--text');
    c.fillRect((v.currentTime / v.duration) * W, 0, 2, H);
  }
}
$('#wave').addEventListener('click', (e) => {
  const r = e.target.getBoundingClientRect();
  const d = $('#preview').duration || (S.meta && S.meta.duration);
  if (d) seek(((e.clientX - r.left) / r.width) * d);
});

// ---------------- readiness ----------------
function ctx() {
  return { orientation: S.orientation, podcastMode: S.podcastMode, copy: S.copy, originalContent: !!S.checklist.original, fileName: S.file && S.file.name, youtubeVerified: S.cfg && S.cfg.settings.youtubeVerified };
}
function evaluate() {
  S.readiness = {};
  if (!S.meta) return;
  for (const pid of S.platforms) S.readiness[pid] = evaluatePlatform(pid, S.meta, S.audio || {}, S.frames || {}, ctx());
  renderReadiness();
  updatePublishBar();
}
function worstStatus(pids = [...S.platforms]) {
  const st = pids.map((p) => S.readiness[p] && S.readiness[p].status);
  return st.includes('action') ? 'action' : st.includes('caution') ? 'caution' : 'ready';
}
function targets() {
  return [...S.platforms].filter((pid) => {
    const r = S.readiness[pid];
    const inc = S.include[pid] || 'include';
    if (inc === 'exclude') return false;
    if (r && r.status === 'action') return inc === 'anyway';
    return true;
  });
}

function renderReadiness() {
  const pids = [...S.platforms];
  const counts = { ready: 0, caution: 0, action: 0 };
  pids.forEach((p) => S.readiness[p] && counts[S.readiness[p].status]++);
  const worst = worstStatus();
  $('#overallBadge').innerHTML = pids.length ? `<span class="badge ${worst}">${STATUS_LABEL[worst]}</span>` : '';
  const hasAction = counts.action > 0;
  $('#readinessSummary').innerHTML = `
    <span class="badge ready">${counts.ready} Ready</span><span class="badge caution">${counts.caution} Caution</span><span class="badge action">${counts.action} Action Needed</span>
    ${hasAction ? `<button class="btn small" type="button" id="onlyCompat">Publish only to compatible</button>` : ''}
    ${worst !== 'ready' ? `<button class="btn small ghost" type="button" id="replaceFile">Fix / replace file</button>` : ''}`;
  if (hasAction)
    $('#onlyCompat').onclick = () => {
      pids.forEach((p) => S.readiness[p].status === 'action' && (S.include[p] = 'exclude'));
      renderReadiness();
      updatePublishBar();
      toast('Platforms needing action were skipped');
    };
  if ($('#replaceFile')) $('#replaceFile').onclick = () => $('#fileInput').click();

  $('#readiness').innerHTML = pids
    .map((pid) => {
      const r = S.readiness[pid];
      if (!r) return '';
      const p = PLATFORMS[pid];
      const inc = S.include[pid] || 'include';
      const excluded = inc === 'exclude' || (r.status === 'action' && inc !== 'anyway');
      const issues = r.issues.slice().sort((a, b) => ({ action: 0, caution: 1, info: 2 })[a.level] - ({ action: 0, caution: 1, info: 2 })[b.level]);
      const opts = r.status === 'action' ? [['exclude', 'Skip'], ['anyway', 'Publish anyway ⚠️']] : [['include', 'Include'], ['exclude', 'Skip']];
      const cur = r.status === 'action' ? (inc === 'anyway' ? 'anyway' : 'exclude') : inc === 'exclude' ? 'exclude' : 'include';
      return `<div class="rcard ${r.status} ${excluded ? 'excluded' : ''}">
        <div class="rhead"><span><span class="dot" style="display:inline-block;width:10px;height:10px;border-radius:50%;background:${p.color};margin-right:6px"></span>${esc(p.name)}</span><span class="badge ${r.status}">${STATUS_LABEL[r.status]}</span></div>
        <div class="fidelity"><b>Highest practical fidelity?</b> ${esc(r.fidelityText)}</div>
        <ul class="issues">${issues.map((i) => `<li class="${i.level}">${esc(i.msg)}${i.fix ? `<span class="fix">→ ${esc(i.fix)}</span>` : ''}</li>`).join('') || '<li class="info">No issues found.</li>'}</ul>
        <details><summary class="rnote">Compression &amp; reach notes</summary><p class="rnote">${esc(r.compression)}</p><p class="rnote">${esc(r.reach)}</p></details>
        <div class="seg small choice" data-pid="${pid}">${opts.map(([v, l]) => `<button type="button" data-v="${v}" class="${cur === v ? 'on' : ''}">${l}</button>`).join('')}</div>
      </div>`;
    })
    .join('');
  $$('#readiness .choice').forEach((seg) =>
    $$('button', seg).forEach((b) =>
      b.addEventListener('click', () => {
        S.include[seg.dataset.pid] = b.dataset.v;
        if (b.dataset.v === 'anyway') chime('warning', prefs.chimes);
        renderReadiness();
        updatePublishBar();
      })
    )
  );
}

function updatePublishBar() {
  const btn = $('#publishBtn'), sum = $('#publishSummary');
  const t = targets();
  const sched = $('#scheduleAt').value;
  btn.textContent = `${sched ? 'Schedule' : 'Publish'}${t.length ? ` (${t.length})` : ''}`;
  btn.disabled = S.busy || !S.file || !S.meta || !t.length;
  if (!S.file) sum.textContent = 'Choose a video to start';
  else if (!t.length) sum.textContent = S.platforms.size ? 'No publishable platform selected — fix issues or choose “Publish anyway”' : 'Select at least one platform';
  else {
    const w = worstStatus(t);
    const missing = CHECKS.filter((c) => !S.checklist[c.id]).length;
    sum.innerHTML = `${t.map((p) => PLATFORMS[p].short).join(' · ')} · <span class="badge ${w}">${STATUS_LABEL[w]}</span>${missing ? ` · ${missing} checklist item${missing > 1 ? 's' : ''} open` : ' · checklist ✓'}`;
  }
}
$('#scheduleAt').addEventListener('change', updatePublishBar);

// ---------------- preview, overlays, compare ----------------
function overlayOptions() {
  const vert = [...S.platforms].filter((p) => PLATFORMS[p].preferred === 'vertical');
  if (S.orientation === 'vertical') return [['off', 'Off'], ['all', 'All UIs'], ...vert.map((p) => [p, PLATFORMS[p].short]), ['safetext', 'Safe-text']];
  return [['off', 'Off'], ['youtube', 'YouTube player']];
}
function renderOverlayChips() {
  const opts = overlayOptions();
  if (!opts.some(([v]) => v === S.overlay)) S.overlay = opts[1] ? opts[1][0] : 'off';
  $('#overlayChips').innerHTML = opts.map(([v, l]) => `<button class="chip ${S.overlay === v ? 'on' : ''}" type="button" data-v="${v}">${esc(l)}</button>`).join('');
  $$('#overlayChips .chip').forEach((b) =>
    b.addEventListener('click', () => {
      S.overlay = b.dataset.v;
      renderOverlayChips();
      drawStageOverlay();
    })
  );
}
function drawStageOverlay() {
  const cv = $('#overlay');
  if ($('#previewCard').hidden) return;
  const o = S.overlay;
  let platforms = [];
  if (o === 'all') platforms = [...S.platforms].filter((p) => PLATFORMS[p].preferred === S.orientation);
  else if (o === 'safetext') platforms = [];
  else if (o !== 'off') platforms = [o];
  drawOverlay(cv, { platforms, safeText: o === 'safetext' || o === 'all' });
}
window.addEventListener('resize', () => {
  drawStageOverlay();
  drawWave();
});
$('#preview').addEventListener('loadedmetadata', drawStageOverlay);
let lastWave = 0;
$('#preview').addEventListener('timeupdate', () => {
  if (Date.now() - lastWave > 250) {
    lastWave = Date.now();
    drawWave();
    if (S.compare) drawCompare();
  }
});
$('#preview').addEventListener('seeked', () => S.compare && drawCompare());

$('#compareBtn').addEventListener('click', () => {
  S.compare = !S.compare;
  $('#compareBtn').textContent = S.compare ? 'Hide comparison' : 'Compare 9:16 vs 16:9';
  renderCompare();
});
function renderCompare() {
  const el = $('#compare');
  el.hidden = !S.compare;
  if (!S.compare || !S.meta) return;
  const fc = framingComparison(S.meta.width, S.meta.height);
  if (!fc) return (el.innerHTML = '<p class="muted">Dimensions unknown.</p>');
  const v = fc.vertical, h = fc.horizontal;
  const sel = fc[S.orientation];
  el.innerHTML = `
    <figure><canvas width="180" height="320" data-r="v" data-m="fit"></canvas><figcaption>9:16 fit — ${v.exact ? 'exact ✓' : `${v.barsPct.toFixed(0)}% bars ${v.barsAxis}`}</figcaption></figure>
    <figure><canvas width="180" height="320" data-r="v" data-m="fill"></canvas><figcaption>9:16 fill — ${v.exact ? 'no crop ✓' : `${v.cropPct.toFixed(0)}% cropped off ${v.cropAxis}`}</figcaption></figure>
    <figure><canvas width="320" height="180" data-r="h" data-m="fit"></canvas><figcaption>16:9 fit — ${h.exact ? 'exact ✓' : `${h.barsPct.toFixed(0)}% bars ${h.barsAxis}`}</figcaption></figure>
    <figure><canvas width="320" height="180" data-r="h" data-m="fill"></canvas><figcaption>16:9 fill — ${h.exact ? 'no crop ✓' : `${h.cropPct.toFixed(0)}% cropped off ${h.cropAxis}`}</figcaption></figure>
    <div class="verdict">${sel.exact ? `✓ Your file matches the selected <b>${esc(ORIENTATIONS[S.orientation].label)}</b> framing — no bars, no crop.` : `⚠️ For <b>${esc(ORIENTATIONS[S.orientation].label)}</b> this file would show <b>${sel.barsPct.toFixed(0)}% black bars</b> (fit) or lose <b>${sel.cropPct.toFixed(0)}%</b> of the picture (fill/crop). Platforms usually <i>fit</i> uploads; some feeds crop previews.`}</div>`;
  drawCompare();
}
function drawCompare() {
  const v = $('#preview');
  $$('#compare canvas').forEach((c) => drawFraming(c, v, c.dataset.m));
}

// ---------------- copy ----------------
function renderCopy() {
  $('#caption').value = S.copy.caption;
  $('#ytTitle').value = S.copy.title;
  $('#ytTitle').hidden = ![...S.platforms].some((p) => p.startsWith('youtube'));
  renderCounters();
  const box = $('#overrides');
  box.innerHTML = [...S.platforms]
    .map((pid) => {
      const o = S.copy.overrides[pid] || {};
      return `<div class="ov"><label>${esc(PLATFORMS[pid].name)}</label>
        ${pid.startsWith('youtube') ? `<input type="text" data-pid="${pid}" data-k="title" maxlength="100" placeholder="Title for ${esc(PLATFORMS[pid].name)} (optional)" value="${esc(o.title || '')}">` : ''}
        <textarea rows="3" data-pid="${pid}" data-k="caption" placeholder="Leave empty to use the main caption">${esc(o.caption || '')}</textarea></div>`;
    })
    .join('');
  $$('#overrides [data-pid]').forEach((el) =>
    el.addEventListener('input', () => {
      const o = (S.copy.overrides[el.dataset.pid] ||= {});
      o[el.dataset.k] = el.value;
      debouncedEval();
    })
  );
}
function renderCounters() {
  $('#counters').innerHTML = [...S.platforms]
    .map((pid) => {
      const p = PLATFORMS[pid];
      const { caption, title } = textFor(pid, S.copy);
      const tags = hashtagsIn(caption).length;
      const over = caption.length > p.limits.maxCaption || (p.limits.maxHashtags && tags > p.limits.maxHashtags) || (pid.startsWith('youtube') && title.length > 100);
      return `<span class="${over ? 'over' : ''}">${p.short} ${caption.length}/${p.limits.maxCaption} · #${tags}${pid.startsWith('youtube') ? ` · title ${title.length}/100` : ''}</span>`;
    })
    .join('');
}
let evalTimer;
const debouncedEval = () => {
  renderCounters();
  clearTimeout(evalTimer);
  evalTimer = setTimeout(() => {
    evaluate();
    renderPlatforms();
  }, 300);
};
$('#caption').addEventListener('input', (e) => {
  S.copy.caption = e.target.value;
  debouncedEval();
});
$('#ytTitle').addEventListener('input', (e) => {
  S.copy.title = e.target.value;
  debouncedEval();
});

// ---------------- checklist ----------------
function renderChecklist() {
  $('#checklist').innerHTML = CHECKS.map(
    (c) => `<label><input type="checkbox" data-id="${c.id}" ${S.checklist[c.id] ? 'checked' : ''}><span>${esc(c.label)}${S.autoChecked[c.id] ? '<span class="auto">AUTO</span>' : ''}<small>${esc(c.hint)}</small></span></label>`
  ).join('');
  $$('#checklist input').forEach((i) =>
    i.addEventListener('change', () => {
      S.checklist[i.dataset.id] = i.checked;
      if (i.dataset.id === 'original') onConfigChanged();
      updatePublishBar();
    })
  );
}

// ---------------- publish flow ----------------
$('#publishBtn').addEventListener('click', async () => {
  unlockAudio();
  if (S.busy) return;
  const t = targets();
  if (!t.length) return;
  S.busy = true;
  updatePublishBar();
  try {
    S.guard = await api('/api/guard/check', { method: 'POST', body: { fingerprint: S.fingerprint, platforms: t } });
  } catch (e) {
    if (e.status === 401) return onAuthLost();
    S.guard = null;
  }
  S.idemKey = uuid();
  openConfirm({ targets: t });
});

function openConfirm(state) {
  const dlg = $('#confirmDlg');
  const t = state.targets;
  const g = S.guard || { duplicates: [], limits: [], spacing: [] };
  const sched = $('#scheduleAt').value;
  const readiness = state.serverReadiness || S.readiness;
  const flagged = t.filter((p) => readiness[p] && readiness[p].status !== 'ready');
  const anyway = t.filter((p) => readiness[p] && readiness[p].status === 'action');
  const excluded = [...S.platforms].filter((p) => !t.includes(p));
  const missing = CHECKS.filter((c) => !S.checklist[c.id]);
  const blocked = g.limits.filter((l) => l.level === 'block');
  const allSim = t.every((p) => S.cfg.platforms[p].mode === 'simulate');
  const parts = [];

  $('#confirmTitle').textContent = sched ? 'Confirm schedule' : 'Confirm publish';
  if (S.cfg.settings.killSwitch) parts.push(`<div class="cblock bad">⛔ <b>Publishing is paused</b> (kill switch). Turn it off in Settings first.</div>`);
  if (allSim) parts.push(`<div class="cblock ok">🧪 <b>Simulation mode</b> — nothing will actually be posted.</div>`);
  parts.push(`<div class="cblock ${flagged.length ? 'warn' : 'ok'}"><b>${sched ? `Scheduled for ${esc(new Date(sched).toLocaleString())}` : 'Publishing now'} to:</b><ul>${t
    .map((p) => `<li>${esc(PLATFORMS[p].name)} <span class="badge ${readiness[p]?.status || 'ready'}">${STATUS_LABEL[readiness[p]?.status || 'ready']}</span> <small class="muted">${esc(S.cfg.platforms[p].mode)}</small></li>`)
    .join('')}</ul>${excluded.length ? `<div class="muted small-text">Skipped: ${excluded.map((p) => esc(PLATFORMS[p].name)).join(', ')}</div>` : ''}</div>`);

  if (flagged.length) {
    const items = flagged.flatMap((p) => readiness[p].issues.filter((i) => i.level !== 'info').map((i) => `<li><b>${esc(PLATFORMS[p].short)}</b> ${esc(i.msg)}${i.source === 'server' ? ' <span class="badge sim">server</span>' : ''}</li>`));
    parts.push(`<div class="cblock warn">⚠️ <b>${items.length} warning(s)</b><ul>${items.join('')}</ul><label><input type="checkbox" data-req="ack"> I reviewed these warnings and want to continue.</label></div>`);
  }
  if (anyway.length) parts.push(`<div class="cblock bad">⛔ <b>Action Needed</b> on ${anyway.map((p) => esc(PLATFORMS[p].name)).join(', ')} — you chose “Publish anyway”.<label><input type="checkbox" data-req="anyway"> Publish anyway with these blocking issues.</label></div>`);
  if (g.duplicates.length) {
    parts.push(`<div class="cblock bad">🔁 <b>Possible duplicate</b> — this file was already sent within ${g.cooldownHours || S.cfg.duplicateCooldownHours} h:<ul>${g.duplicates
      .map((d) => `<li>${esc(PLATFORMS[d.platform].name)} · ${esc(d.status)} · ${fmtWhen(d.at)}${d.kind === 'identical_payload' ? ' · identical caption' : ''}</li>`)
      .join('')}</ul><label class="field" style="display:block"><span>Reason for re-posting (required to override)</span><input type="text" data-req="dupReason" maxlength="200" placeholder="e.g. first post failed on the platform side"></label></div>`);
  }
  if (g.limits.some((l) => l.level !== 'ok'))
    parts.push(`<div class="cblock ${blocked.length ? 'bad' : 'warn'}">📈 <b>Daily volume</b><ul>${g.limits
      .filter((l) => l.level !== 'ok')
      .map((l) => `<li>${esc(PLATFORMS[l.platform].name)}: ${l.count24h}/${l.limit} in 24 h${l.level === 'block' ? ' — limit reached' : ' — close to limit'}</li>`)
      .join('')}</ul>${blocked.length ? '<label><input type="checkbox" data-req="limit"> Override the daily limit (risk of rate limits / spam flags).</label>' : ''}</div>`);
  if (g.spacing && g.spacing.length) parts.push(`<div class="cblock warn">⏱️ ${g.spacing.map((s) => esc(s.msg)).join('<br>')}</div>`);
  if (missing.length) parts.push(`<div class="cblock warn">☑️ <b>Checklist incomplete:</b> ${missing.map((c) => esc(c.label)).join(', ')}<label><input type="checkbox" data-req="checklist"> Continue without completing the checklist.</label></div>`);
  if (state.serverMessage) parts.push(`<div class="cblock bad">🛡️ <b>Server guard:</b> ${esc(state.serverMessage)}</div>`);

  $('#confirmBody').innerHTML = parts.join('');
  $('#uploadProgress').hidden = true;
  const ok = $('#confirmOk');
  ok.textContent = `${sched ? 'Schedule' : 'Publish'} to ${t.length}`;
  ok.disabled = false;
  const validate = () => {
    const req = $$('#confirmBody [data-req]');
    let fine = !S.cfg.settings.killSwitch;
    for (const el of req) {
      if (el.type === 'checkbox' && !el.checked) fine = false;
      if (el.dataset.req === 'dupReason' && el.value.trim().length < 4) fine = false;
    }
    ok.disabled = !fine;
  };
  $$('#confirmBody [data-req]').forEach((el) => el.addEventListener('input', validate));
  $$('#confirmBody [data-req]').forEach((el) => el.addEventListener('change', validate));
  validate();
  if (flagged.length || g.duplicates.length || blocked.length) chime('warning', prefs.chimes);

  ok.onclick = async (e) => {
    e.preventDefault();
    if (ok.disabled) return;
    ok.disabled = true;
    $('#confirmCancel').disabled = true;
    const conf = {
      warningsAcknowledged: flagged.length ? !!$('[data-req=ack]', dlg)?.checked : true,
      duplicateOverrideReason: $('[data-req=dupReason]', dlg)?.value.trim() || '',
      limitOverride: !!$('[data-req=limit]', dlg)?.checked,
    };
    const overrideIds = $('[data-req=anyway]', dlg)?.checked ? anyway : [];
    try {
      await doPublish(t, conf, overrideIds);
      dlg.close();
    } catch (err) {
      $('#confirmCancel').disabled = false;
      if (err instanceof ApiError && [409, 428, 429].includes(err.status)) {
        // Server-side guard found something: rebuild the dialog with its findings
        if (err.code === 'duplicate') S.guard = { ...(S.guard || {}), duplicates: err.body.duplicates || [] };
        if (err.code === 'daily_limit') S.guard = { ...(S.guard || {}), limits: (err.body.limits || []).map((l) => ({ ...l, level: 'block' })) };
        const sr = err.body.readiness ? { ...S.readiness, ...err.body.readiness } : state.serverReadiness;
        chime('warning', prefs.chimes);
        openConfirm({ targets: t, serverReadiness: sr, serverMessage: err.message });
      } else if (err.status === 401) {
        dlg.close();
        onAuthLost();
      } else {
        $('#confirmBody').insertAdjacentHTML('afterbegin', `<div class="cblock bad">❌ ${esc(err.message)}</div>`);
        ok.disabled = false;
        chime('failure', prefs.chimes);
      }
    }
  };
  $('#confirmCancel').onclick = () => {
    S.busy = false;
    updatePublishBar();
  };
  dlg.onclose = () => {
    S.busy = false;
    updatePublishBar();
  };
  $('#confirmCancel').disabled = false;
  if (!dlg.open) dlg.showModal();
}

async function doPublish(t, conf, overrideIds = []) {
  const prog = $('#uploadProgress');
  const setProg = (f, label) => {
    prog.hidden = false;
    $('div', prog).style.width = Math.round(f * 100) + '%';
    $('span', prog).textContent = label;
  };
  // 1) Upload (or reuse an identical file already on the server — saves mobile data on retries)
  let upload = null;
  if (S.uploaded && S.uploaded.fingerprint === S.fingerprint) upload = S.uploaded;
  if (!upload) {
    const found = await api(`/api/uploads/lookup?fingerprint=${encodeURIComponent(S.fingerprint || '')}&size=${S.file.size}`).catch(() => ({}));
    upload = found.upload;
  }
  if (!upload) {
    setProg(0, 'Uploading…');
    const r = await uploadFile(S.file, S.fingerprint, (f) => setProg(f, `Uploading ${Math.round(f * 100)}% of ${fmtBytes(S.file.size)}`));
    upload = r.upload;
  }
  S.uploaded = upload;
  setProg(1, 'Creating publish job…');
  // 2) Create job (server re-validates everything and enforces guardrails)
  const sched = $('#scheduleAt').value;
  const frames = S.frames ? { bars: S.frames.bars, watermark: S.frames.watermark, zoneHits: S.frames.zoneHits } : {};
  const audio = S.audio ? { ...S.audio, envelope: undefined } : null;
  const body = {
    uploadId: upload.id,
    orientation: S.orientation,
    podcastMode: S.podcastMode,
    platforms: t.map((id) => ({ id, override: S.include[id] === 'anyway' || overrideIds.includes(id) })),
    copy: S.copy,
    checklist: S.checklist,
    scheduledAt: sched ? new Date(sched).toISOString() : null,
    confirmations: conf,
    preflight: {
      meta: S.meta,
      audio,
      frames,
      thumb: S.frames && S.frames.thumb,
      readiness: Object.fromEntries(t.map((p) => [p, { status: S.readiness[p].status, issues: S.readiness[p].issues }])),
    },
  };
  const r = await api('/api/jobs', { method: 'POST', body, headers: { 'Idempotency-Key': S.idemKey } });
  chime('done', prefs.chimes);
  toast(r.job.scheduledAt ? `Scheduled for ${fmtWhen(r.job.scheduledAt)}` : r.warnings?.length ? r.warnings[0].msg : 'Publishing started…', 3500);
  S.seen[r.job.id] = {};
  resetComposer();
  $('.tabbar [data-tab=activity]').click();
}

function resetComposer() {
  resetFile();
  S.copy = { caption: '', title: '', overrides: {} };
  S.checklist = {};
  S.uploaded = null;
  $('#scheduleAt').value = '';
  renderCopy();
  renderChecklist();
  renderPlatforms();
  updatePublishBar();
}
$('#resetBtn').addEventListener('click', async () => (await ask('Clear the current video, caption and checklist?', { okText: 'Clear', danger: true })) && resetComposer());

// ---------------- activity ----------------
let pollTimer = null;
async function pollJobs() {
  clearTimeout(pollTimer);
  try {
    const { jobs } = await api('/api/jobs?limit=60');
    detectTransitions(jobs);
    S.jobs = jobs;
    if (!$('#tab-activity').hidden) renderJobs();
    const active = jobs.some((j) => ['queued', 'running'].includes(j.status) || Object.values(j.platforms).some((t) => ['running', 'awaiting_callback', 'queued'].includes(t.status)));
    pollTimer = setTimeout(pollJobs, active ? 2000 : $('#tab-activity').hidden ? 30000 : 8000);
  } catch (e) {
    if (e.status === 401) return onAuthLost();
    pollTimer = setTimeout(pollJobs, 10000);
  }
}
function detectTransitions(jobs) {
  for (const j of jobs) {
    const prev = S.seen[j.id];
    const now = Object.fromEntries(Object.entries(j.platforms).map(([p, t]) => [p, t.status]));
    if (prev) {
      for (const [p, st] of Object.entries(now)) {
        if (prev[p] === st) continue;
        if (st === 'success') {
          chime('success', prefs.chimes);
          toast(`✓ ${PLATFORMS[p].name} published`);
        }
        if (st === 'failed') {
          chime('failure', prefs.chimes);
          toast(`✗ ${PLATFORMS[p].name} failed — tap Activity to retry`, 4000);
          if ($('#tab-activity').hidden) $('#activityDot').hidden = false;
        }
      }
    }
    S.seen[j.id] = now;
  }
}

const JOB_FILTERS = [['all', 'All'], ['failed', 'Failed'], ['pending', 'Pending'], ['success', 'Success'], ['override', 'Overrides']];
function renderJobs() {
  const c = S.cfg.counters || {};
  $('#counterBars').innerHTML = PLATFORM_IDS.filter((p) => S.cfg.platforms[p].mode !== 'disabled')
    .map((p) => {
      const k = c[p] || { count24h: 0, limit: 1 };
      const frac = Math.min(1, k.count24h / k.limit);
      return `<div class="cbar"><span>${esc(PLATFORMS[p].name)}</span><div class="track"><div class="fill ${frac >= 1 ? 'block' : frac >= 0.8 ? 'warn' : ''}" style="width:${frac * 100}%"></div></div><span>${k.count24h}/${k.limit}${k.simulated24h ? ` <small class="muted">+${k.simulated24h} sim</small>` : ''}</span></div>`;
    })
    .join('');
  $('#jobFilter').innerHTML = JOB_FILTERS.map(([v, l]) => `<button class="chip ${S.jobFilter === v ? 'on' : ''}" data-v="${v}" type="button">${l}</button>`).join('');
  $$('#jobFilter .chip').forEach((b) =>
    b.addEventListener('click', () => {
      S.jobFilter = b.dataset.v;
      renderJobs();
    })
  );
  const f = S.jobFilter;
  const list = S.jobs.filter((j) => {
    const outs = Object.values(j.platforms).map((t) => t.outcome);
    if (f === 'failed') return outs.includes('failed');
    if (f === 'pending') return outs.includes('pending');
    if (f === 'success') return outs.includes('success') || outs.includes('warning-override');
    if (f === 'override') return Object.values(j.platforms).some((t) => t.overridden) || j.overrides.duplicate || j.overrides.limit;
    return true;
  });
  const open = new Set($$('#jobList details[open]').map((d) => d.dataset.key));
  $('#jobList').innerHTML = list.length ? list.map(jobCard).join('') : '<p class="muted pad">No publishes yet.</p>';
  $$('#jobList details').forEach((d) => open.has(d.dataset.key) && (d.open = true));
  $$('#jobList [data-retry]').forEach((b) => b.addEventListener('click', () => retry(b.dataset.retry, b.dataset.pid ? [b.dataset.pid] : undefined)));
  $$('#jobList [data-cancel]').forEach((b) => b.addEventListener('click', () => cancelJob(b.dataset.cancel)));
}

function jobCard(j) {
  const pids = Object.keys(j.platforms);
  const failed = pids.filter((p) => j.platforms[p].status === 'failed');
  const ov = j.overrides || {};
  const m = j.serverMeta || j.meta || {};
  const ovList = [
    ov.warningsAcknowledged && 'warnings acknowledged',
    ov.publishAnyway && ov.publishAnyway.length && `published anyway: ${ov.publishAnyway.map((p) => PLATFORMS[p].short).join(', ')}`,
    ov.duplicate && `duplicate override (“${ov.duplicate.reason}”)`,
    ov.limit && `daily-limit override: ${ov.limit.join(', ')}`,
  ].filter(Boolean);
  const rows = pids
    .map((pid) => {
      const t = j.platforms[pid];
      const e = t.error;
      const last = t.attempts[t.attempts.length - 1];
      return `<div class="prow">
        <div class="prow-head"><span>${esc(PLATFORMS[pid]?.name || pid)} <small class="muted">${esc(t.mode)}${t.attempts.length > 1 ? ` · ${t.attempts.length} attempts` : ''}</small></span>
          <span><span class="badge ${t.outcome}">${OUTCOME_LABEL[t.outcome]}${t.outcome === 'pending' && last ? ` · ${esc(last.step)}` : ''}</span></span></div>
        ${(t.url && /^https?:\/\//i.test(t.url)) || (last && last.note) ? `<div class="small-text">${t.url && /^https?:\/\//i.test(t.url) ? `<a href="${esc(t.url)}" target="_blank" rel="noopener noreferrer">Open on ${esc(PLATFORMS[pid].name)} ↗</a> · ` : ''}${last && last.note ? `<span class="muted">${esc(last.note)}</span>` : ''}</div>` : ''}
        ${e ? `<div class="ferr">Failed at <code>${esc(e.step)}</code> · <code>${esc(e.code)}</code>${e.httpStatus ? ` · HTTP ${e.httpStatus}` : ''}<br>${esc(e.message)}<br><small>${fmtWhen(e.at)}${e.retryable === false ? ' · not auto-retryable: fix configuration first' : ''}</small></div>
          <div class="btn-row"><button class="btn small warn" type="button" data-retry="${j.id}" data-pid="${pid}">↻ Retry ${esc(PLATFORMS[pid].short)} only</button></div>` : ''}
        <details data-key="${j.id}:${pid}"><summary class="rnote">Attempts, pre-flight &amp; payload</summary>
          ${t.attempts
            .map(
              (a) => `<div class="small-text"><b>Attempt ${a.n}</b> · ${fmtWhen(a.startedAt)} · ${esc(a.status)}</div>
              <div class="steps">${a.steps.map((s) => `<span>${esc(s.step)} ${new Date(s.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>`).join('')}${a.error ? `<span class="fail">✗ ${esc(a.error.step)}: ${esc(a.error.code)}</span>` : ''}</div>
              <pre class="snap">${esc(JSON.stringify(a.payload, null, 1))}</pre>`
            )
            .join('')}
          <div class="small-text"><b>Readiness at publish:</b> <span class="badge ${t.readiness.status}">${STATUS_LABEL[t.readiness.status]}</span>${t.readiness.serverChecked ? ' · verified by server ffprobe' : ''}</div>
          <ul class="issues">${t.readiness.issues.filter((i) => i.level !== 'info').map((i) => `<li class="${i.level}">${esc(i.msg)}</li>`).join('') || '<li class="info">No warnings.</li>'}</ul>
        </details>
      </div>`;
    })
    .join('');
  return `<div class="job">
    <div class="job-head">${j.thumb ? `<img src="${esc(j.thumb)}" alt="">` : '<img alt="">'}
      <div class="t"><strong>${esc(j.upload.name)}</strong><small>${fmtWhen(j.createdAt)} · ${j.orientation === 'vertical' ? '9:16' : '16:9'}${m.width ? ` · ${m.width}×${m.height}` : ''}${m.duration ? ` · ${fmtDur(m.duration)}` : ''}${j.podcastMode ? ' · podcast' : ''}${j.scheduledAt ? ` · ⏰ ${fmtWhen(j.scheduledAt)}` : ''}</small></div>
      <span class="badge ${j.status}">${esc(j.status)}</span></div>
    ${ovList.length ? `<div class="small-text muted" style="margin-top:6px">🛡️ ${esc(ovList.join(' · '))}</div>` : ''}
    ${rows}
    <div class="btn-row">
      ${failed.length ? `<button class="btn small warn" type="button" data-retry="${j.id}">↻ Retry failed platforms only (${failed.length})</button>` : ''}
      ${['scheduled', 'queued'].includes(j.status) || pids.some((p) => j.platforms[p].status === 'scheduled') ? `<button class="btn small danger" type="button" data-cancel="${j.id}">Cancel scheduled</button>` : ''}
    </div>
  </div>`;
}

async function retry(jobId, platforms) {
  unlockAudio();
  const names = (platforms || Object.keys(S.jobs.find((j) => j.id === jobId).platforms).filter((p) => S.jobs.find((j) => j.id === jobId).platforms[p].status === 'failed')).map((p) => PLATFORMS[p].name);
  if (!(await ask(`Retry ${names.join(', ')}? Successful platforms will NOT be re-posted. If the failure was a timeout or restart, check the platform first — the post may already exist.`, { okText: 'Retry' }))) return;
  try {
    await api(`/api/jobs/${jobId}/retry`, { method: 'POST', body: { platforms } });
    toast('Retry started');
    pollJobs();
  } catch (e) {
    toast(e.message, 4000);
    chime('failure', prefs.chimes);
  }
}
async function cancelJob(jobId) {
  if (!(await ask('Cancel the scheduled platforms of this job?', { okText: 'Cancel job', danger: true }))) return;
  try {
    await api(`/api/jobs/${jobId}/cancel`, { method: 'POST', body: {} });
    pollJobs();
  } catch (e) {
    toast(e.message);
  }
}

$$('#activitySeg button').forEach((b) =>
  b.addEventListener('click', () => {
    $$('#activitySeg button').forEach((x) => x.classList.toggle('on', x === b));
    const audit = b.dataset.v === 'audit';
    $('#auditView').hidden = !audit;
    $('#jobList').hidden = audit;
    $('#jobFilter').hidden = audit;
    if (audit) loadAudit();
  })
);
async function loadAudit() {
  const { entries } = await api('/api/audit?limit=150');
  const skip = new Set(['seq', 'ts', 'type', 'prev', 'hash']);
  $('#auditList').innerHTML = entries
    .map((e) => {
      const rest = Object.fromEntries(Object.entries(e).filter(([k]) => !skip.has(k)));
      return `<div class="ae"><b>#${e.seq} ${esc(e.type)}</b> · ${fmtWhen(e.ts)}<br>${esc(JSON.stringify(rest))}</div>`;
    })
    .join('');
}
$('#verifyBtn').addEventListener('click', async () => {
  const r = await api('/api/audit/verify');
  $('#verifyResult').textContent = r.ok ? `✓ Hash chain intact (${r.checked} entries).` : `✗ Chain broken at entry #${r.brokenAt} — the log file was modified.`;
});

// ---------------- drafts ----------------
$('#saveDraftBtn').addEventListener('click', async () => {
  const state = { orientation: S.orientation, platforms: [...S.platforms], podcastMode: S.podcastMode, copy: S.copy, checklist: S.checklist, include: S.include, scheduleAt: $('#scheduleAt').value };
  const name = (S.copy.caption.split('\n')[0] || (S.file && S.file.name) || 'Untitled draft').slice(0, 60);
  const d = { id: 'd_' + Date.now(), name, savedAt: Date.now(), state, file: S.file || null, fileName: S.file && S.file.name, thumb: S.frames && S.frames.thumb };
  try {
    await saveDraft(d);
    toast('Draft saved on this device');
  } catch {
    try {
      await saveDraft({ ...d, file: null });
      toast('Draft saved without the video (storage full)', 3500);
    } catch (e) {
      toast('Could not save draft: ' + e.message);
    }
  }
});
async function renderDrafts() {
  const drafts = await listDrafts().catch(() => []);
  $('#draftList').innerHTML = drafts.length
    ? drafts
        .map(
          (d) => `<div class="draft">${d.thumb ? `<img src="${esc(d.thumb)}" alt="" width="44" height="44" style="object-fit:cover;border-radius:8px">` : ''}
      <div class="t"><strong>${esc(d.name)}</strong><small>${fmtWhen(d.savedAt)} · ${d.file ? esc(d.fileName) + ' · ' + fmtBytes(d.file.size) : 'no video stored'} · ${d.state.platforms.map((p) => PLATFORMS[p]?.short).join(' ')}</small></div>
      <button class="btn small" type="button" data-load="${d.id}">Open</button><button class="btn small ghost" type="button" data-del="${d.id}">✕</button></div>`
        )
        .join('')
    : '<p class="muted pad">No drafts.</p>';
  $$('[data-load]').forEach((b) =>
    b.addEventListener('click', async () => {
      const d = drafts.find((x) => x.id === b.dataset.load);
      Object.assign(S, { orientation: d.state.orientation, platforms: new Set(d.state.platforms), podcastMode: d.state.podcastMode, copy: d.state.copy, checklist: { ...d.state.checklist }, include: d.state.include || {}, preset: null });
      $('#podcastMode').checked = S.podcastMode;
      $('#scheduleAt').value = d.state.scheduleAt || '';
      $('.tabbar [data-tab=publish]').click();
      renderPresets();
      renderOrientation();
      renderPlatforms();
      renderCopy();
      renderChecklist();
      if (d.file) await loadFile(new File([d.file], d.fileName || 'video.mp4', { type: d.file.type }));
      else {
        resetFile();
        toast('Draft loaded — pick the video again');
      }
    })
  );
  $$('[data-del]').forEach((b) =>
    b.addEventListener('click', async () => {
      if (!(await ask('Delete this draft?', { okText: 'Delete', danger: true }))) return;
      await deleteDraft(b.dataset.del);
      renderDrafts();
    })
  );
}

// ---------------- settings ----------------
function renderSettings() {
  const c = S.cfg;
  $('#killSwitch').checked = !!c.settings.killSwitch;
  $('#ytVerified').checked = !!c.settings.youtubeVerified;
  $('#prefChimes').checked = prefs.chimes;
  $('#prefAutoAudio').checked = prefs.autoAudio;
  $('#prefSilDb').value = prefs.silenceDb;
  $('#silDbVal').textContent = prefs.silenceDb;
  $('#prefMinSil').value = prefs.minSilence;
  $('#minSilVal').textContent = prefs.minSilence;
  $('#serverInfo').innerHTML = `Duplicate cooldown ${c.duplicateCooldownHours} h · min spacing ${c.minSpacingMinutes} min · max upload ${c.maxUploadMB} MB · uploads kept ${c.retentionDays} days · server ffprobe ${c.ffprobe ? '✓' : '✗ (browser checks only)'} · 2FA ${c.totp ? '✓' : 'off'} · ${c.sessions} active session(s)`;
  $('#platformModes').innerHTML =
    '<b>Platform</b><b>Mode</b><b>Daily limit</b>' +
    PLATFORM_IDS.map((p) => `<span>${esc(PLATFORMS[p].name)}</span><span class="badge ${c.platforms[p].mode === 'disabled' ? 'neutral' : c.platforms[p].mode === 'simulate' ? 'sim' : 'ready'}">${esc(c.platforms[p].mode)}</span><span>${c.platforms[p].dailyLimit}</span>`).join('');
  const cp = customPresets();
  $('#customPresets').innerHTML = cp.length
    ? cp.map((p) => `<div class="toggle-row"><span>${esc(p.name)} <small>${p.platforms.map((x) => PLATFORMS[x]?.short).join(' · ')}</small></span><button class="btn small ghost" type="button" data-delp="${p.id}">Delete</button></div>`).join('')
    : '<p class="muted small-text">Save a setup on the Publish tab with “⭐ Save as preset”.</p>';
  $$('[data-delp]').forEach((b) =>
    b.addEventListener('click', () => {
      ls.set('vp.presets', JSON.stringify(customPresets().filter((p) => p.id !== b.dataset.delp)));
      renderSettings();
      renderPresets();
    })
  );
}
async function setServerSetting(k, v) {
  try {
    const r = await api('/api/settings', { method: 'POST', body: { [k]: v } });
    S.cfg.settings = r.settings;
    updateBadges();
    evaluate();
    toast(k === 'killSwitch' ? (v ? '⛔ Publishing paused' : 'Publishing resumed') : 'Saved');
  } catch (e) {
    toast(e.message);
  }
}
$('#killSwitch').addEventListener('change', (e) => setServerSetting('killSwitch', e.target.checked));
$('#ytVerified').addEventListener('change', (e) => setServerSetting('youtubeVerified', e.target.checked));
$('#prefChimes').addEventListener('change', (e) => {
  prefs.chimes = e.target.checked;
  savePrefs();
});
$('#prefAutoAudio').addEventListener('change', (e) => {
  prefs.autoAudio = e.target.checked;
  savePrefs();
});
$('#prefSilDb').addEventListener('input', (e) => {
  prefs.silenceDb = +e.target.value;
  $('#silDbVal').textContent = prefs.silenceDb;
  savePrefs();
});
$('#prefMinSil').addEventListener('input', (e) => {
  prefs.minSilence = +e.target.value;
  $('#minSilVal').textContent = prefs.minSilence;
  savePrefs();
});
$('#testChime').addEventListener('click', () => {
  unlockAudio();
  ['done', 'warning', 'success', 'failure'].forEach((k, i) => setTimeout(() => chime(k, true), i * 700));
});
$('#logoutBtn').addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST', body: {} }).catch(() => {});
  location.reload();
});
$('#logoutAllBtn').addEventListener('click', async () => {
  if (!(await ask('Sign out on every device?', { okText: 'Sign out all', danger: true }))) return;
  await api('/api/logout-all', { method: 'POST', body: {} }).catch(() => {});
  location.reload();
});

// Lock the UI when the app has been in the background for a long time (shared-device safety).
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) hiddenAt = Date.now();
  else if (hiddenAt && Date.now() - hiddenAt > 60e3) api('/api/session').then((s) => !s.authenticated && onAuthLost()).catch(() => {});
});
window.addEventListener('beforeunload', (e) => {
  if (S.busy) {
    e.preventDefault();
    e.returnValue = '';
  }
});

boot();
