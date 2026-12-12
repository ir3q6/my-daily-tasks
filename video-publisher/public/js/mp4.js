// Minimal ISO-BMFF (MP4/MOV/M4V) metadata parser.
// Reads only box headers and the `moov` box via Blob.slice — never the whole file —
// so it is cheap even for multi-GB iPhone recordings ("Fast Pre-Check / proxy mode").

const MAX_MOOV = 96 * 1024 * 1024;

const fourcc = (dv, o) => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));

async function slice(file, start, end) {
  return new DataView(await file.slice(start, Math.min(end, file.size)).arrayBuffer());
}

function* boxes(dv, start, end) {
  let p = start;
  while (p + 8 <= end) {
    let size = dv.getUint32(p);
    const type = fourcc(dv, p + 4);
    let hdr = 8;
    if (size === 1) {
      if (p + 16 > end) return;
      size = Number(dv.getBigUint64(p + 8));
      hdr = 16;
    } else if (size === 0) size = end - p;
    if (size < hdr || p + size > end) return;
    yield { type, start: p, body: p + hdr, end: p + size };
    p += size;
  }
}
const child = (dv, box, type) => {
  for (const b of boxes(dv, box.body, box.end)) if (b.type === type) return b;
  return null;
};
const path = (dv, box, ...types) => {
  let b = box;
  for (const t of types) {
    b = b && child(dv, b, t);
    if (!b) return null;
  }
  return b;
};

function timeBox(dv, b) {
  // mvhd / mdhd share the version-dependent layout for timescale + duration
  const v = dv.getUint8(b.body);
  if (v === 1) return { timescale: dv.getUint32(b.body + 20), duration: Number(dv.getBigUint64(b.body + 24)) };
  return { timescale: dv.getUint32(b.body + 12), duration: dv.getUint32(b.body + 16) };
}

function descLen(dv, p) {
  let len = 0, n = 0, b;
  do {
    b = dv.getUint8(p + n);
    len = (len << 7) | (b & 0x7f);
    n++;
  } while (b & 0x80 && n < 4);
  return { len, n };
}

function esdsObjectType(dv, esds) {
  // esds: fullbox(4) → ES_Descriptor(0x03) → DecoderConfigDescriptor(0x04) → objectTypeIndication
  try {
    let p = esds.body + 4;
    if (dv.getUint8(p) !== 0x03) return null;
    p += 1 + descLen(dv, p + 1).n;
    const flags = dv.getUint8(p + 2);
    p += 3;
    if (flags & 0x80) p += 2;
    if (flags & 0x40) p += 1 + dv.getUint8(p);
    if (flags & 0x20) p += 2;
    if (dv.getUint8(p) !== 0x04) return null;
    p += 1 + descLen(dv, p + 1).n;
    return dv.getUint8(p);
  } catch {
    return null;
  }
}

function parseTrak(dv, trak) {
  const t = {};
  const tkhd = child(dv, trak, 'tkhd');
  if (tkhd) {
    const v = dv.getUint8(tkhd.body);
    const m = tkhd.body + (v === 1 ? 52 : 40);
    const a = dv.getInt32(m) / 65536, b = dv.getInt32(m + 4) / 65536;
    t.rotation = Math.round((Math.atan2(b, a) * 180) / Math.PI);
    t.tkW = dv.getUint32(m + 36) / 65536;
    t.tkH = dv.getUint32(m + 40) / 65536;
  }
  const mdia = child(dv, trak, 'mdia');
  if (!mdia) return t;
  const mdhd = child(dv, mdia, 'mdhd');
  if (mdhd) Object.assign(t, timeBox(dv, mdhd));
  const hdlr = child(dv, mdia, 'hdlr');
  if (hdlr) t.handler = fourcc(dv, hdlr.body + 8);
  const stbl = path(dv, mdia, 'minf', 'stbl');
  if (!stbl) return t;

  const stsd = child(dv, stbl, 'stsd');
  if (stsd) {
    const e = boxes(dv, stsd.body + 8, stsd.end).next().value;
    if (e) {
      t.codec = e.type;
      if (t.handler === 'vide') {
        t.width = dv.getUint16(e.body + 24);
        t.height = dv.getUint16(e.body + 26);
        for (const c of boxes(dv, e.body + 78, e.end)) {
          if (c.type === 'colr') {
            const ct = fourcc(dv, c.body);
            if (ct === 'nclx' || ct === 'nclc') {
              t.colorPrimaries = dv.getUint16(c.body + 4);
              t.transfer = dv.getUint16(c.body + 6);
            }
          }
          if (c.type === 'dvcC' || c.type === 'dvvC' || c.type === 'dvwC') t.dolbyVision = true;
        }
      } else if (t.handler === 'soun') {
        const ver = dv.getUint16(e.body + 8);
        t.channels = dv.getUint16(e.body + 16);
        t.sampleRate = dv.getUint32(e.body + 24) >>> 16;
        const childStart = e.body + 28 + (ver === 1 ? 16 : ver === 2 ? 36 : 0);
        let esds = null;
        for (const c of boxes(dv, childStart, e.end)) {
          if (c.type === 'esds') esds = c;
          if (c.type === 'wave') for (const w of boxes(dv, c.body, c.end)) if (w.type === 'esds') esds = w;
        }
        if (esds && e.type === 'mp4a') {
          const ot = esdsObjectType(dv, esds);
          if (ot === 0x6b || ot === 0x69) t.codec = 'mp3';
        }
      }
    }
  }

  const stts = child(dv, stbl, 'stts');
  if (stts) {
    const n = dv.getUint32(stts.body + 4);
    let samples = 0;
    const deltas = new Map();
    for (let i = 0; i < n && i < 200000; i++) {
      const cnt = dv.getUint32(stts.body + 8 + i * 8);
      const delta = dv.getUint32(stts.body + 12 + i * 8);
      samples += cnt;
      deltas.set(delta, (deltas.get(delta) || 0) + cnt);
    }
    t.samples = samples;
    if (t.handler === 'vide' && samples > 2) {
      // VFR if no single delta covers ~97% of the frames (ignores the odd last-frame delta)
      const top = Math.max(...deltas.values());
      t.vfr = top / samples < 0.97 && deltas.size > 2;
    }
  }
  const stsz = child(dv, stbl, 'stsz');
  if (stsz) {
    const fixed = dv.getUint32(stsz.body + 4);
    const count = dv.getUint32(stsz.body + 8);
    let bytes = 0;
    if (fixed) bytes = fixed * count;
    else for (let i = 0; i < count && stsz.body + 12 + i * 4 + 4 <= stsz.end; i++) bytes += dv.getUint32(stsz.body + 12 + i * 4);
    t.bytes = bytes;
  }
  return t;
}

/** Returns { container, brand, duration, tracks, video, audio } or { container } for non-ISO files. */
export async function probeContainer(file) {
  const head = await slice(file, 0, 64);
  if (head.byteLength >= 4 && head.getUint32(0) === 0x1a45dfa3) {
    // EBML (Matroska/WebM)
    const txt = new TextDecoder().decode(await file.slice(0, 4096).arrayBuffer());
    return { container: txt.includes('webm') ? 'webm' : 'mkv', parsed: false };
  }
  if (head.byteLength < 12 || fourcc(head, 4) !== 'ftyp') {
    if (head.byteLength >= 12 && ['moov', 'mdat', 'wide', 'free'].includes(fourcc(head, 4))) {
      // legacy QuickTime without ftyp
    } else {
      const ext = (file.name.split('.').pop() || '').toLowerCase();
      return { container: ext || 'unknown', parsed: false };
    }
  }
  const brand = fourcc(head, 4) === 'ftyp' ? fourcc(head, 8) : 'qt  ';
  const container = brand === 'qt  ' ? 'mov' : brand.startsWith('M4V') ? 'mp4' : 'mp4';

  // Walk top-level boxes reading only their headers until we find moov.
  let off = 0, moov = null, guard = 0, moovAtEnd = false, sawMdat = false;
  while (off + 8 <= file.size && guard++ < 10000) {
    const h = await slice(file, off, off + 16);
    let size = h.getUint32(0);
    const type = fourcc(h, 4);
    let hdr = 8;
    if (size === 1) {
      size = Number(h.getBigUint64(8));
      hdr = 16;
    } else if (size === 0) size = file.size - off;
    if (size < hdr) break;
    if (type === 'mdat') sawMdat = true;
    if (type === 'moov') {
      moovAtEnd = sawMdat;
      if (size > MAX_MOOV) break;
      const dv = await slice(file, off, off + size);
      moov = { dv, box: { type, start: 0, body: hdr, end: size } };
      break;
    }
    off += size;
  }
  if (!moov) return { container, brand, parsed: false };

  const { dv, box } = moov;
  const mvhd = child(dv, box, 'mvhd');
  const mt = mvhd ? timeBox(dv, mvhd) : null;
  const tracks = [];
  for (const b of boxes(dv, box.body, box.end)) if (b.type === 'trak') tracks.push(parseTrak(dv, b));
  const video = tracks.find((t) => t.handler === 'vide');
  const audio = tracks.find((t) => t.handler === 'soun');
  const dur = (t) => (t && t.timescale ? t.duration / t.timescale : null);
  const res = {
    container,
    brand,
    parsed: true,
    fastStart: !moovAtEnd, // moov before mdat = streamable / "fast start"
    duration: mt && mt.timescale ? mt.duration / mt.timescale : dur(video),
    video: video && {
      codec: video.codec,
      width: video.width,
      height: video.height,
      rotation: video.rotation || 0,
      fps: video.samples && dur(video) ? video.samples / dur(video) : null,
      vfr: !!video.vfr,
      bitrateKbps: video.bytes && dur(video) ? (video.bytes * 8) / dur(video) / 1000 : null,
      hdr: video.dolbyVision ? 'Dolby Vision' : video.transfer === 16 ? 'HDR10/PQ' : video.transfer === 18 ? 'HLG' : null,
    },
    audio: audio && {
      codec: audio.codec,
      channels: audio.channels,
      sampleRate: audio.sampleRate,
      bitrateKbps: audio.bytes && dur(audio) ? (audio.bytes * 8) / dur(audio) / 1000 : null,
    },
  };
  return res;
}

/** Quick fingerprint: SHA-256 over size + first/middle/last 2 MB. Cheap duplicate detection on mobile. */
export async function quickFingerprint(file) {
  const CH = 2 * 1024 * 1024;
  const parts = [new TextEncoder().encode(`${file.size}:`)];
  const ranges = file.size <= CH * 3 ? [[0, file.size]] : [[0, CH], [Math.floor(file.size / 2) - CH / 2, Math.floor(file.size / 2) + CH / 2], [file.size - CH, file.size]];
  for (const [a, b] of ranges) parts.push(new Uint8Array(await file.slice(a, b).arrayBuffer()));
  const total = parts.reduce((n, p) => n + p.length, 0);
  const buf = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    buf.set(p, o);
    o += p.length;
  }
  if (!crypto.subtle) return `nosubtle-${file.size}-${file.lastModified}`; // non-secure context fallback
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
