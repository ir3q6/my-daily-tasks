// Optional authoritative metadata via ffprobe (if installed on the server).
// The browser analysis can be fooled by unusual files; this re-checks what was actually uploaded.
import { execFile } from 'node:child_process';

const CODEC_MAP = { h264: 'avc1', hevc: 'hvc1', vp9: 'vp09', vp8: 'vp08', av1: 'av01', aac: 'mp4a', opus: 'Opus', mp3: 'mp3', ac3: 'ac-3', eac3: 'ec-3', pcm_s16le: 'lpcm', pcm_s24le: 'lpcm' };
const PRORES = { 0: 'apco', 1: 'apcs', 2: 'apcn', 3: 'apch', 4: 'ap4h' };

let available = null;
export function ffprobeAvailable() {
  if (available !== null) return Promise.resolve(available);
  return new Promise((res) => execFile('ffprobe', ['-version'], (err) => res((available = !err))));
}

export async function ffprobe(file) {
  if (!(await ffprobeAvailable())) return null;
  return new Promise((resolve) => {
    execFile('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { timeout: 60000, maxBuffer: 8 << 20 }, (err, out) => {
      if (err) return resolve({ error: 'ffprobe failed: ' + err.message.split('\n')[0] });
      try {
        const j = JSON.parse(out);
        const v = j.streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
        const a = j.streams.find((s) => s.codec_type === 'audio');
        let rot = 0;
        if (v) {
          rot = +(v.tags && v.tags.rotate) || 0;
          const sd = (v.side_data_list || []).find((x) => x.rotation !== undefined);
          if (sd) rot = +sd.rotation;
        }
        const swap = Math.abs(rot) % 180 === 90;
        const [n, d] = ((v && (v.avg_frame_rate || v.r_frame_rate)) || '0/1').split('/').map(Number);
        const [rn, rd] = ((v && v.r_frame_rate) || '0/1').split('/').map(Number);
        const fmt = j.format.format_name || '';
        const tr = v && v.color_transfer;
        resolve({
          source: 'ffprobe',
          width: v ? (swap ? v.height : v.width) : null,
          height: v ? (swap ? v.width : v.height) : null,
          duration: +j.format.duration || (v && +v.duration) || null,
          size: +j.format.size,
          container: fmt.includes('webm') ? 'webm' : fmt.includes('matroska') ? 'mkv' : /mov|mp4/.test(fmt) ? ((j.format.tags || {}).major_brand === 'qt  ' ? 'mov' : 'mp4') : fmt,
          videoCodec: v ? (v.codec_name === 'prores' ? PRORES[v.profile === 'HQ' ? 3 : 2] : CODEC_MAP[v.codec_name] || v.codec_name) : null,
          audioCodec: a ? CODEC_MAP[a.codec_name] || a.codec_name : null,
          hasAudio: !!a,
          fps: d ? n / d : null,
          vfr: !!(d && rd && Math.abs(n / d - rn / rd) > 0.5),
          bitrateKbps: +j.format.bit_rate / 1000 || null,
          hdr: tr === 'smpte2084' ? 'HDR10/PQ' : tr === 'arib-std-b67' ? 'HLG' : null,
          decodable: !!v,
        });
      } catch (e) {
        resolve({ error: 'ffprobe parse error' });
      }
    });
  });
}
