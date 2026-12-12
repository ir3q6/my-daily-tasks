// Audio & Silent-Podcast guard + UI chimes. Pure Web Audio, no libraries.

const WIN = 0.05; // 50 ms analysis windows
export const DECODE_LIMIT_MB = /iPhone|iPad|Android/i.test(navigator.userAgent) ? 220 : 900;

function decode(ctx, buf) {
  return new Promise((resolve, reject) => {
    const p = ctx.decodeAudioData(buf, resolve, reject);
    if (p && p.then) p.then(resolve, reject);
  });
}

/** Turn per-window RMS dB values into a report. */
export function summarize(dbs, opts = {}) {
  const silenceDb = opts.silenceDb ?? -48;
  const minSilence = opts.minSilence ?? (opts.podcastMode ? 1.5 : 3);
  const n = dbs.length;
  const duration = n * WIN;
  const segments = [];
  let start = -1;
  for (let i = 0; i <= n; i++) {
    const silent = i < n && dbs[i] < silenceDb;
    if (silent && start < 0) start = i;
    if (!silent && start >= 0) {
      const len = (i - start) * WIN;
      if (len >= minSilence) segments.push({ start: +(start * WIN).toFixed(2), end: +(i * WIN).toFixed(2) });
      start = -1;
    }
  }
  let lead = 0;
  while (lead < n && dbs[lead] < silenceDb) lead++;
  const voiced = dbs.filter((d) => d >= silenceDb);
  const energy = voiced.length ? voiced.reduce((s, d) => s + Math.pow(10, d / 10), 0) / voiced.length : 0;
  const silentTotal = segments.reduce((s, g) => s + (g.end - g.start), 0);
  const peak = dbs.reduce((m, d) => (d > m ? d : m), -120);
  // Envelope for the waveform strip (max 600 points)
  const step = Math.max(1, Math.ceil(n / 600));
  const envelope = [];
  for (let i = 0; i < n; i += step) envelope.push(Math.round(Math.max(...dbs.slice(i, i + step))));
  return {
    analyzed: true,
    duration,
    silenceDb,
    minSilence,
    muted: peak < -60,
    silentSegments: segments,
    longestSilence: segments.reduce((m, g) => Math.max(m, g.end - g.start), 0),
    leadingSilence: lead * WIN,
    silentRatio: duration ? silentTotal / duration : 0,
    loudnessDb: energy ? 10 * Math.log10(energy) : -120,
    envelope,
  };
}

/** Full decode path (accurate). Falls back to a real-time scan for huge files. */
export async function analyzeAudio(file, opts = {}, onProgress = () => {}) {
  if (file.size / 1048576 > DECODE_LIMIT_MB) return realtimeScan(file, opts, onProgress);
  const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!Offline) return { analyzed: false, error: 'Web Audio is not available in this browser.' };
  onProgress(0.1, 'Reading file…');
  const buf = await file.arrayBuffer();
  onProgress(0.35, 'Decoding audio…');
  let audio;
  for (const rate of [22050, 44100]) {
    try {
      audio = await decode(new Offline(1, 1, rate), buf.slice(0));
      break;
    } catch (e) {
      audio = null;
    }
  }
  if (!audio) return { analyzed: false, error: 'This browser could not decode the audio track (codec unsupported or no audio).' };
  onProgress(0.7, 'Measuring levels…');
  const sr = audio.sampleRate, win = Math.round(sr * WIN), len = audio.length;
  const chans = [];
  for (let c = 0; c < audio.numberOfChannels; c++) chans.push(audio.getChannelData(c));
  const dbs = [];
  let clip = 0, peakAbs = 0;
  for (let i = 0; i < len; i += win) {
    let sum = 0, cnt = 0;
    const end = Math.min(len, i + win);
    for (const ch of chans) {
      for (let j = i; j < end; j++) {
        const v = ch[j];
        sum += v * v;
        const a = v < 0 ? -v : v;
        if (a > peakAbs) peakAbs = a;
        if (a >= 0.999) clip++;
        cnt++;
      }
    }
    dbs.push(cnt ? 10 * Math.log10(sum / cnt + 1e-12) : -120);
  }
  const rep = summarize(dbs, opts);
  rep.peakDb = 20 * Math.log10(peakAbs + 1e-12);
  rep.muted = rep.peakDb < -60;
  rep.clipRatio = clip / (len * chans.length || 1);
  rep.channels = audio.numberOfChannels;
  rep.method = 'decode';
  onProgress(1, 'Done');
  return rep;
}

/**
 * Real-time scan for files too large to decode in memory (common on iPhone).
 * Plays the file silently through an AnalyserNode at up to 4× speed.
 */
export async function realtimeScan(file, opts = {}, onProgress = () => {}) {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return { analyzed: false, error: 'Web Audio unavailable.' };
  const ctx = new AC();
  await ctx.resume().catch(() => {});
  const url = URL.createObjectURL(file);
  const v = document.createElement('video');
  v.src = url;
  v.playsInline = true;
  v.preload = 'auto';
  try {
    await new Promise((res, rej) => {
      v.onloadedmetadata = res;
      v.onerror = () => rej(new Error('Video could not be loaded'));
    });
    const src = ctx.createMediaElementSource(v);
    const an = ctx.createAnalyser();
    an.fftSize = 2048;
    const mute = ctx.createGain();
    mute.gain.value = 0;
    src.connect(an).connect(mute).connect(ctx.destination);
    v.playbackRate = 4;
    const data = new Float32Array(an.fftSize);
    const samples = []; // [time, db]
    let peak = 0;
    await v.play();
    await new Promise((resolve) => {
      const tick = () => {
        an.getFloatTimeDomainData(data);
        let s = 0;
        for (const x of data) {
          s += x * x;
          const a = Math.abs(x);
          if (a > peak) peak = a;
        }
        samples.push([v.currentTime, 10 * Math.log10(s / data.length + 1e-12)]);
        onProgress(v.currentTime / v.duration, `Scanning audio ${Math.round((100 * v.currentTime) / v.duration)}%`);
        if (v.ended || v.currentTime >= v.duration - 0.05) return resolve();
        setTimeout(tick, 20);
      };
      v.onended = resolve;
      tick();
    });
    // Resample to fixed windows
    const n = Math.ceil(v.duration / WIN);
    const dbs = new Array(n).fill(-120);
    for (const [t, db] of samples) {
      const i = Math.min(n - 1, Math.floor(t / WIN));
      dbs[i] = Math.max(dbs[i], db);
    }
    for (let i = 1; i < n; i++) if (dbs[i] === -120 && dbs[i - 1] > -120) dbs[i] = dbs[i - 1]; // fill gaps from 4× sampling
    const rep = summarize(dbs, opts);
    rep.peakDb = 20 * Math.log10(peak + 1e-12);
    rep.muted = rep.peakDb < -60;
    rep.clipRatio = 0;
    rep.method = 'realtime';
    return rep;
  } catch (e) {
    return { analyzed: false, error: e.message || 'Real-time scan failed' };
  } finally {
    v.pause();
    URL.revokeObjectURL(url);
    ctx.close().catch(() => {});
  }
}

// ---------------- Chimes ----------------
let chimeCtx = null;
export function unlockAudio() {
  // iOS requires a user gesture before audio can play; call this from a tap handler.
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  if (!chimeCtx) chimeCtx = new AC();
  if (chimeCtx.state === 'suspended') chimeCtx.resume();
}
const TUNES = {
  done: [[660, 0], [880, 0.12]],
  success: [[523, 0], [659, 0.1], [784, 0.2], [1047, 0.3]],
  warning: [[740, 0], [554, 0.18]],
  failure: [[440, 0], [349, 0.18], [262, 0.36]],
};
export function chime(kind, enabled = true) {
  if (!enabled) return;
  unlockAudio();
  if (!chimeCtx) return;
  const now = chimeCtx.currentTime + 0.02;
  for (const [f, t] of TUNES[kind] || TUNES.done) {
    const o = chimeCtx.createOscillator(), g = chimeCtx.createGain();
    o.type = kind === 'failure' ? 'triangle' : 'sine';
    o.frequency.value = f;
    g.gain.setValueAtTime(0.0001, now + t);
    g.gain.exponentialRampToValueAtTime(0.25, now + t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, now + t + 0.35);
    o.connect(g).connect(chimeCtx.destination);
    o.start(now + t);
    o.stop(now + t + 0.4);
  }
  if (navigator.vibrate) navigator.vibrate(kind === 'failure' ? [80, 60, 80] : 30);
}
