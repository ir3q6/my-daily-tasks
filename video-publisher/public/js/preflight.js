// Pre-flight analyzer: metadata (fast), frame sampling (bars / watermark / safe-zone detail).
import { probeContainer } from './mp4.js';
import { PLATFORMS } from './platforms.js';

function once(el, ev, timeout = 8000) {
  return new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`timeout waiting for ${ev}`)), timeout);
    el.addEventListener(ev, function h(e) {
      clearTimeout(t);
      el.removeEventListener(ev, h);
      res(e);
    });
  });
}

function loadVideo(url) {
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.preload = 'auto';
  v.crossOrigin = 'anonymous';
  v.src = url;
  return v;
}

/** FAST pre-check: container parse + browser metadata. No full read, no upload. */
export async function fastPrecheck(file, url) {
  const t0 = performance.now();
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  const [box, el] = await Promise.all([
    probeContainer(file).catch((e) => ({ parsed: false, error: e.message })),
    (async () => {
      const v = loadVideo(url);
      try {
        await Promise.race([once(v, 'loadedmetadata', 10000), once(v, 'error', 10000).then(() => { throw new Error('decode error'); })]);
        return { width: v.videoWidth, height: v.videoHeight, duration: v.duration, audioTracks: v.audioTracks ? v.audioTracks.length : null };
      } catch (e) {
        return { error: e.message };
      } finally {
        v.removeAttribute('src');
        v.load();
      }
    })(),
  ]);

  const vt = box.video || {};
  let width = el.width, height = el.height;
  if (!(width > 0) && vt.width) {
    const rot = Math.abs(vt.rotation || 0) % 180 === 90;
    width = rot ? vt.height : vt.width;
    height = rot ? vt.width : vt.height;
  }
  const duration = isFinite(el.duration) && el.duration > 0 ? el.duration : box.duration;
  const hasAudio = box.parsed ? !!box.audio : el.audioTracks != null ? el.audioTracks > 0 : null;
  const meta = {
    name: file.name,
    size: file.size,
    mime: file.type || 'unknown',
    container: box.container || ext,
    brand: box.brand,
    parsedContainer: !!box.parsed,
    fastStart: box.fastStart,
    decodable: !el.error,
    width,
    height,
    rotation: vt.rotation || 0,
    duration,
    videoCodec: vt.codec || null,
    fps: vt.fps || null,
    vfr: !!vt.vfr,
    hdr: vt.hdr || null,
    videoBitrateKbps: vt.bitrateKbps || null,
    bitrateKbps: duration ? (file.size * 8) / duration / 1000 : null,
    hasAudio,
    audioCodec: box.audio ? box.audio.codec : null,
    audioChannels: box.audio ? box.audio.channels : null,
    audioSampleRate: box.audio ? box.audio.sampleRate : null,
    audioBitrateKbps: box.audio ? box.audio.bitrateKbps : null,
    elapsedMs: Math.round(performance.now() - t0),
  };
  return meta;
}

// ---------- Frame sampling ----------
async function grabFrames(url, duration, count = 8, longSide = 256) {
  const v = loadVideo(url);
  await once(v, 'loadedmetadata', 10000);
  // iOS Safari only paints frames after playback has started once.
  try {
    await v.play();
    v.pause();
  } catch {}
  const W0 = v.videoWidth, H0 = v.videoHeight;
  const s = longSide / Math.max(W0, H0);
  const w = Math.max(16, Math.round(W0 * s)), h = Math.max(16, Math.round(H0 * s));
  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  const cx = cv.getContext('2d', { willReadFrequently: true });
  const frames = [];
  let thumb = null;
  for (let i = 0; i < count; i++) {
    const t = Math.min(duration - 0.05, (duration * (i + 0.5)) / count);
    try {
      v.currentTime = Math.max(0, t);
      await once(v, 'seeked', 6000);
      if (v.requestVideoFrameCallback) await Promise.race([new Promise((r) => v.requestVideoFrameCallback(r)), new Promise((r) => setTimeout(r, 300))]);
      cx.drawImage(v, 0, 0, w, h);
      const d = cx.getImageData(0, 0, w, h).data;
      const lum = new Uint8ClampedArray(w * h);
      for (let p = 0, q = 0; p < d.length; p += 4, q++) lum[q] = (d[p] * 54 + d[p + 1] * 183 + d[p + 2] * 19) >> 8;
      frames.push(lum);
      if (!thumb && i >= 1) {
        const tc = document.createElement('canvas');
        const ts = 120 / Math.max(w, h);
        tc.width = Math.round(w * ts);
        tc.height = Math.round(h * ts);
        tc.getContext('2d').drawImage(cv, 0, 0, tc.width, tc.height);
        thumb = tc.toDataURL('image/jpeg', 0.6);
      }
    } catch {
      /* skip frame */
    }
  }
  v.removeAttribute('src');
  v.load();
  return { frames, w, h, thumb };
}

function gradient(lum, w, h) {
  const g = new Uint8ClampedArray(w * h);
  for (let y = 0; y < h - 1; y++)
    for (let x = 0; x < w - 1; x++) {
      const i = y * w + x;
      g[i] = Math.abs(lum[i + 1] - lum[i]) + Math.abs(lum[i + w] - lum[i]);
    }
  return g;
}

function regionFrac(arr, w, h, r, pred) {
  const x0 = Math.floor(r.x * w), y0 = Math.floor(r.y * h), x1 = Math.ceil((r.x + r.w) * w), y1 = Math.ceil((r.y + r.h) * h);
  let n = 0, hit = 0;
  for (let y = y0; y < Math.min(h, y1); y++)
    for (let x = x0; x < Math.min(w, x1); x++) {
      n++;
      if (pred(arr[y * w + x], y * w + x)) hit++;
    }
  return n ? hit / n : 0;
}

function detectBars(frames, w, h) {
  const valid = frames.filter((f) => f.reduce((s, v) => s + v, 0) / f.length > 25);
  if (valid.length < 3) return null;
  const rowDark = (f, y) => {
    let s = 0, mx = 0;
    for (let x = 0; x < w; x++) {
      const v = f[y * w + x];
      s += v;
      if (v > mx) mx = v;
    }
    return s / w < 18 && mx < 45;
  };
  const colDark = (f, x) => {
    let s = 0, mx = 0;
    for (let y = 0; y < h; y++) {
      const v = f[y * w + x];
      s += v;
      if (v > mx) mx = v;
    }
    return s / h < 18 && mx < 45;
  };
  const side = (fn, limit, dir) =>
    Math.min(
      ...valid.map((f) => {
        let k = 0;
        while (k < limit / 2 && fn(f, dir > 0 ? k : limit - 1 - k)) k++;
        return k / limit;
      })
    );
  const b = { top: side(rowDark, h, 1), bottom: side(rowDark, h, -1), left: side(colDark, w, 1), right: side(colDark, w, -1) };
  for (const k in b) if (b[k] < 0.02) b[k] = 0;
  return b;
}

function detectWatermark(frames, w, h) {
  if (frames.length < 5) return null;
  const n = frames.length, N = w * h;
  const mean = new Float32Array(N), sd = new Float32Array(N);
  for (const f of frames) for (let i = 0; i < N; i++) mean[i] += f[i] / n;
  for (const f of frames) for (let i = 0; i < N; i++) sd[i] += (f[i] - mean[i]) ** 2 / n;
  for (let i = 0; i < N; i++) sd[i] = Math.sqrt(sd[i]);
  const g = gradient(mean, w, h);
  const sorted = Array.from(sd).sort((a, b) => a - b);
  const motion = sorted[Math.floor(N / 2)];
  if (motion < 8) return null; // static video (e.g. locked-off talking head): heuristic not reliable
  const staticEdge = (v, i) => sd[i] < 5 && g[i] > 35;
  const center = regionFrac(g, w, h, { x: 0.25, y: 0.3, w: 0.5, h: 0.4 }, staticEdge);
  const corners = {
    'top-left': { x: 0, y: 0, w: 0.3, h: 0.14 },
    'top-right': { x: 0.7, y: 0, w: 0.3, h: 0.14 },
    'bottom-left': { x: 0, y: 0.86, w: 0.3, h: 0.14 },
    'bottom-right': { x: 0.7, y: 0.86, w: 0.3, h: 0.14 },
  };
  let best = null;
  for (const [corner, r] of Object.entries(corners)) {
    const f = regionFrac(g, w, h, r, staticEdge);
    if (f > 0.035 && f > center * 3 + 0.01 && (!best || f > best.score)) best = { corner, score: +f.toFixed(3) };
  }
  return best;
}

function detectZoneDetail(frames, w, h, platformIds) {
  const grads = frames.map((f) => gradient(f, w, h));
  const strong = (v) => v > 60;
  const whole = grads.map((g) => regionFrac(g, w, h, { x: 0, y: 0, w: 1, h: 1 }, strong));
  const out = {};
  for (const pid of platformIds) {
    const p = PLATFORMS[pid];
    if (!p || p.preferred !== 'vertical' || h < w) continue;
    const hits = [];
    for (const z of p.safeZones) {
      if (z.label === 'App nav bar') continue;
      let count = 0;
      grads.forEach((g, k) => {
        const f = regionFrac(g, w, h, z, strong);
        if (f > Math.max(0.09, whole[k] * 1.8)) count++;
      });
      if (count >= Math.ceil(grads.length / 2)) hits.push(z.label);
    }
    out[pid] = hits;
  }
  return out;
}

/** Visual analysis: samples frames and runs the heuristics. */
export async function analyzeFrames(url, meta, platformIds) {
  if (!meta.duration || !meta.decodable) return { error: 'Video frames could not be decoded in this browser.' };
  const { frames, w, h, thumb } = await grabFrames(url, meta.duration, 8);
  if (frames.length < 3) return { error: 'Not enough frames could be sampled.', thumb };
  return {
    sampled: frames.length,
    bars: detectBars(frames, w, h),
    watermark: detectWatermark(frames, w, h),
    zoneHits: detectZoneDetail(frames, w, h, platformIds),
    thumb,
  };
}
