// Safe-zone overlay + 9:16 vs 16:9 framing comparison, drawn on canvases.
import { PLATFORMS, SAFE_TEXT_BOX } from './platforms.js';

function hexA(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
}

/** Draws zones for the given platform ids on a canvas the size of the feed "screen". */
export function drawOverlay(canvas, { platforms = [], safeText = false, showLabels = true }) {
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  const c = canvas.getContext('2d');
  c.scale(dpr, dpr);
  c.clearRect(0, 0, W, H);
  c.font = `600 ${Math.max(9, Math.round(W / 34))}px -apple-system, system-ui, sans-serif`;
  c.textBaseline = 'top';
  c.direction = 'rtl';
  c.textAlign = 'right';
  for (const pid of platforms) {
    const p = PLATFORMS[pid];
    if (!p) continue;
    for (const z of p.safeZones) {
      const x = z.x * W, y = z.y * H, w = z.w * W, h = z.h * H;
      c.fillStyle = hexA(p.color, platforms.length > 1 ? 0.16 : 0.28);
      c.fillRect(x, y, w, h);
      c.strokeStyle = hexA(p.color, 0.9);
      c.lineWidth = 1;
      c.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
      if (showLabels && platforms.length === 1 && h > 14) {
        c.fillStyle = 'rgba(0,0,0,.65)';
        const tw = c.measureText(z.label).width;
        const bw = Math.min(tw + 6, w - 6);
        c.fillRect(x + w - 3 - bw, y + 3, bw, Math.round(W / 34) + 4);
        c.fillStyle = '#fff';
        c.fillText(z.label, x + w - 6, y + 5, w - 12);
      }
    }
  }
  if (safeText) {
    const z = SAFE_TEXT_BOX;
    c.setLineDash([6, 4]);
    c.strokeStyle = '#34C759';
    c.lineWidth = 2;
    c.strokeRect(z.x * W, z.y * H, z.w * W, z.h * H);
    c.setLineDash([]);
    c.fillStyle = 'rgba(52,199,89,.10)';
    c.fillRect(z.x * W, z.y * H, z.w * W, z.h * H);
    if (showLabels) {
      c.fillStyle = '#34C759';
      c.fillText('منطقة النص الآمنة', (z.x + z.w) * W - 6, z.y * H + 6);
    }
  }
}

/** Draw the current video frame into a target-ratio canvas using fit (bars) or fill (crop). */
export function drawFraming(canvas, video, mode) {
  const W = canvas.width, H = canvas.height;
  const c = canvas.getContext('2d');
  c.fillStyle = '#000';
  c.fillRect(0, 0, W, H);
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) return;
  const s = mode === 'fit' ? Math.min(W / vw, H / vh) : Math.max(W / vw, H / vh);
  const dw = vw * s, dh = vh * s;
  try {
    c.drawImage(video, (W - dw) / 2, (H - dh) / 2, dw, dh);
  } catch {}
  if (mode === 'fill' && (dw > W + 1 || dh > H + 1)) {
    c.strokeStyle = '#FF9F0A';
    c.lineWidth = 2;
    c.setLineDash([4, 3]);
    c.strokeRect(1, 1, W - 2, H - 2);
  }
}
