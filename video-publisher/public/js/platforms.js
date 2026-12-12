// Platform registry + readiness rules engine.
// Shared by the browser (pre-flight) and the Node server (re-validation), so it
// must stay dependency-free and DOM-free.
//
// All numbers are practical guidance as of late 2026. Platforms change limits often:
// verify against each platform's current docs and adjust here (single source of truth).

export const ORIENTATIONS = {
  vertical: { id: 'vertical', label: 'Vertical 9:16', ratio: 9 / 16, ideal: [1080, 1920] },
  horizontal: { id: 'horizontal', label: 'Horizontal 16:9', ratio: 16 / 9, ideal: [1920, 1080] },
};

// Safe zones are fractions of the frame {x, y, w, h} (0..1) that the platform UI
// commonly covers in the vertical feed. They are approximations: apps change their UI.
const VERTICAL_NAV = { x: 0, y: 0.93, w: 1, h: 0.07, label: 'App nav bar' };

export const PLATFORMS = {
  tiktok: {
    id: 'tiktok', name: 'TikTok', color: '#25F4EE', short: 'TT',
    preferred: 'vertical',
    recommended: { width: 1080, height: 1920, fps: [24, 60], bitrateMbps: [4, 16] },
    videoCodecs: ['avc1', 'hvc1', 'hev1'], audioCodecs: ['mp4a'],
    containers: ['mp4', 'mov', 'webm'],
    limits: { minDuration: 3, maxDuration: 600, maxSizeMB: 4096, maxCaption: 2200 },
    dailySoft: 15, // TikTok API caps posts per creator per day (~15, shared across all apps)
    safeZones: [
      { x: 0, y: 0, w: 1, h: 0.09, label: 'Following / For You tabs' },
      { x: 0.84, y: 0.36, w: 0.16, h: 0.5, label: 'Like · Comment · Share' },
      { x: 0, y: 0.76, w: 0.84, h: 0.17, label: 'Username · caption · sound' },
      VERTICAL_NAV,
    ],
    compression:
      'TikTok re-encodes every upload (H.264/H.265, ~1080p delivery). Upload 1080×1920, H.264 High, ' +
      '~8–15 Mbps, AAC 128–320 kbps. 4K or very high bitrate is downscaled and adds upload time without visible gain.',
    reach: 'Longer videos (>60 s) are fine but must hold retention; the first 1–2 s decide the swipe.',
  },
  instagram: {
    id: 'instagram', name: 'Instagram Reels', color: '#E1306C', short: 'IG',
    preferred: 'vertical',
    recommended: { width: 1080, height: 1920, fps: [23, 60], bitrateMbps: [3.5, 25] },
    videoCodecs: ['avc1', 'hvc1', 'hev1'], audioCodecs: ['mp4a'],
    containers: ['mp4', 'mov'],
    limits: { minDuration: 3, maxDuration: 900, maxSizeMB: 300, maxCaption: 2200, maxHashtags: 30 }, // 300 MB is the conservative Reels API figure
    dailySoft: 50, // Graph API content_publishing_limit (query it live; 50/24 h is a conservative default)
    safeZones: [
      { x: 0, y: 0, w: 1, h: 0.07, label: 'Reels header / camera' },
      { x: 0.86, y: 0.45, w: 0.14, h: 0.42, label: 'Like · Comment · Share · Audio' },
      { x: 0, y: 0.75, w: 0.86, h: 0.18, label: 'Username · caption · audio' },
      VERTICAL_NAV,
    ],
    compression:
      'Instagram compresses aggressively and caps delivery at 1080 px wide. 4K uploads are downscaled. ' +
      'H.264, 1080×1920, 30 fps, AAC 48 kHz gives the most predictable result. Feed preview crops to 4:5 on the grid.',
    reach: 'Visible watermarks from other apps (e.g. TikTok logo) are deprioritised in recommendations. Very long Reels may be recommended less to non-followers.',
  },
  youtube_shorts: {
    id: 'youtube_shorts', name: 'YouTube Shorts', color: '#FF0033', short: 'YS',
    preferred: 'vertical',
    recommended: { width: 1080, height: 1920, fps: [24, 60], bitrateMbps: [6, 20] },
    videoCodecs: ['avc1', 'hvc1', 'hev1', 'vp09', 'av01', 'apch', 'apcn'], audioCodecs: ['mp4a', 'Opus', 'opus', 'lpcm', 'sowt'],
    containers: ['mp4', 'mov', 'webm'],
    limits: { minDuration: 1, maxDuration: 180, maxSizeMB: 262144, maxCaption: 5000, maxTitle: 100 },
    dailySoft: 6, // Data API default quota 10,000 units/day; videos.insert = 1,600 units → ~6 uploads/day
    safeZones: [
      { x: 0, y: 0, w: 1, h: 0.07, label: 'Search / menu' },
      { x: 0.84, y: 0.42, w: 0.16, h: 0.46, label: 'Like · Dislike · Comments · Share' },
      { x: 0, y: 0.73, w: 0.84, h: 0.2, label: 'Channel · title · subscribe' },
      VERTICAL_NAV,
    ],
    compression:
      'YouTube re-encodes everything (AVC1 at low views, VP9/AV1 later). Shorts must be square or vertical and ≤ 3 min. ' +
      'A higher-quality master (1080×1920+ at a generous bitrate) survives re-encoding best.',
    reach: 'Horizontal videos are never classified as Shorts. Unverified API projects can only upload as private.',
  },
  youtube: {
    id: 'youtube', name: 'YouTube', color: '#FF0000', short: 'YT',
    preferred: 'horizontal',
    recommended: { width: 1920, height: 1080, fps: [24, 60], bitrateMbps: [8, 68] },
    videoCodecs: ['avc1', 'hvc1', 'hev1', 'vp09', 'av01', 'apch', 'apcn', 'apcs', 'ap4h'], audioCodecs: ['mp4a', 'Opus', 'opus', 'lpcm', 'sowt'],
    containers: ['mp4', 'mov', 'webm', 'mkv'],
    limits: { minDuration: 1, maxDuration: 43200, maxSizeMB: 262144, maxCaption: 5000, maxTitle: 100, unverifiedMaxDuration: 900 },
    dailySoft: 6,
    safeZones: [
      { x: 0, y: 0, w: 1, h: 0.11, label: 'Title / top controls (on hover)' },
      { x: 0, y: 0.86, w: 1, h: 0.14, label: 'Progress bar & player controls' },
      { x: 0.62, y: 0.6, w: 0.38, h: 0.26, label: 'End-screen elements (last 5–20 s)' },
    ],
    compression:
      'Standard YouTube benefits from higher resolution: 1440p/4K uploads get the VP9/AV1 encode, which looks much better even when watched at 1080p.',
    reach: 'Videos longer than 15 min need a verified account. Vertical videos ≤ 3 min may be classified as Shorts.',
  },
  // Example of an extension platform. Any platform with mode "webhook" works through
  // your automation layer (n8n/Make) without code changes here beyond this entry.
  facebook_reels: {
    id: 'facebook_reels', name: 'Facebook Reels', color: '#1877F2', short: 'FB', extension: true,
    preferred: 'vertical',
    recommended: { width: 1080, height: 1920, fps: [24, 60], bitrateMbps: [3.5, 20] },
    videoCodecs: ['avc1', 'hvc1', 'hev1'], audioCodecs: ['mp4a'],
    containers: ['mp4', 'mov'],
    limits: { minDuration: 3, maxDuration: 90, maxSizeMB: 1024, maxCaption: 2200 },
    dailySoft: 25,
    safeZones: [
      { x: 0, y: 0, w: 1, h: 0.14, label: 'Header' },
      { x: 0.85, y: 0.4, w: 0.15, h: 0.45, label: 'Actions' },
      { x: 0, y: 0.72, w: 0.85, h: 0.21, label: 'Caption · page name' },
      VERTICAL_NAV,
    ],
    compression: 'Facebook re-encodes to H.264 ~1080p. Match 1080×1920 H.264/AAC.',
    reach: 'Reels over 90 s are posted as regular videos via the API.',
  },
};

export const PLATFORM_IDS = Object.keys(PLATFORMS);

// "Safe-text" region recommended for on-screen text in vertical video (clear of every UI above).
export const SAFE_TEXT_BOX = { x: 0.06, y: 0.12, w: 0.76, h: 0.6, label: 'Safe-text area' };

export const BUILTIN_PRESETS = [
  { id: 'vshort', name: 'Vertical Short', icon: '📱', orientation: 'vertical', platforms: ['tiktok', 'instagram', 'youtube_shorts'], podcastMode: false, overlay: 'all' },
  { id: 'hstd', name: 'Horizontal Standard', icon: '🖥️', orientation: 'horizontal', platforms: ['youtube'], podcastMode: false, overlay: 'youtube' },
  { id: 'safetext', name: 'Safe-Text Vertical', icon: '🔤', orientation: 'vertical', platforms: ['tiktok', 'instagram', 'youtube_shorts'], podcastMode: false, overlay: 'safetext' },
  { id: 'podclip', name: 'Podcast Clip', icon: '🎙️', orientation: 'vertical', platforms: ['tiktok', 'instagram', 'youtube_shorts'], podcastMode: true, overlay: 'all' },
  { id: 'podfull', name: 'Full Podcast Episode', icon: '🎧', orientation: 'horizontal', platforms: ['youtube'], podcastMode: true, overlay: 'youtube' },
];

const WATERMARK_NAME_HINTS = /(snaptik|ssstik|tiktok[_-]|savefrom|musicaldown|tikmate|instadownload|igram|reelsaver|y2mate|ytmp4|watermark|capcut_template|repost)/i;

export function hashtagsIn(text = '') {
  return (text.match(/(^|\s)#[\p{L}\p{N}_]+/gu) || []).map((t) => t.trim());
}

export function textFor(platformId, copy = {}) {
  const o = (copy.overrides && copy.overrides[platformId]) || {};
  const caption = (o.caption ?? '').trim() ? o.caption : copy.caption || '';
  const firstLine = (caption.split('\n')[0] || '').replace(/#[\p{L}\p{N}_]+/gu, '').trim();
  const title = (o.title ?? '').trim() ? o.title : (copy.title || firstLine).slice(0, 100);
  return { caption, title };
}

const fmtDur = (s) => {
  if (!isFinite(s)) return '?';
  const m = Math.floor(s / 60), r = Math.round(s % 60);
  return m ? `${m}m ${r}s` : `${r}s`;
};

const CODEC_NAMES = {
  avc1: 'H.264', avc3: 'H.264', hvc1: 'HEVC/H.265', hev1: 'HEVC/H.265', vp09: 'VP9', vp08: 'VP8', av01: 'AV1',
  apch: 'ProRes 422 HQ', apcn: 'ProRes 422', apcs: 'ProRes 422 LT', apco: 'ProRes Proxy', ap4h: 'ProRes 4444',
  mp4a: 'AAC', Opus: 'Opus', opus: 'Opus', lpcm: 'PCM', sowt: 'PCM', 'ac-3': 'AC-3', 'ec-3': 'E-AC-3', '.mp3': 'MP3', mp3: 'MP3',
};
export const codecName = (c) => (c ? CODEC_NAMES[c] || c : 'unknown');

/**
 * Evaluate one platform.
 * meta:   { width, height, duration, size, container, videoCodec, audioCodec, hasAudio, fps, vfr, bitrateKbps, hdr, decodable }
 * audio:  { analyzed, muted, silentSegments:[{start,end}], longestSilence, leadingSilence, silentRatio, loudnessDb, peakDb, clipRatio, error }
 * frames: { bars:{top,bottom,left,right}, watermark:{corner,score}|null, zoneHits:{platformId:[labels]} }
 * ctx:    { orientation, podcastMode, copy, originalContent, fileName, youtubeVerified }
 */
export function evaluatePlatform(pid, meta = {}, audio = {}, frames = {}, ctx = {}) {
  const p = PLATFORMS[pid];
  const issues = [];
  const add = (level, code, msg, fix) => issues.push({ level, code, msg, fix });
  if (!p) return { platform: pid, status: 'action', issues: [{ level: 'action', code: 'unknown_platform', msg: 'Unknown platform' }] };

  const w = meta.width, h = meta.height;
  const haveDims = w > 0 && h > 0;
  const ar = haveDims ? w / h : null;
  const vertical = haveDims && h > w;
  const square = haveDims && Math.abs(ar - 1) < 0.02;
  const target = ORIENTATIONS[p.preferred];

  if (meta.decodable === false || !haveDims) {
    add('action', 'not_decodable', 'This browser could not read the video dimensions — the file may be corrupt or use an unsupported codec.', 'Re-export as MP4 (H.264 + AAC).');
  }

  // ---- Orientation & aspect ----
  if (haveDims && ctx.orientation) {
    const sel = ORIENTATIONS[ctx.orientation];
    const fileOrient = square ? 'square' : vertical ? 'vertical' : 'horizontal';
    if (fileOrient !== 'square' && fileOrient !== ctx.orientation) {
      add('action', 'orientation_mismatch', `You selected ${sel.label}, but the file is ${w}×${h} (${fileOrient}).`, 'Switch the orientation selector or pick the right export.');
    }
  }
  if (haveDims) {
    const dev = Math.abs(ar - target.ratio) / target.ratio;
    if (pid === 'youtube_shorts' && !vertical && !square) {
      add('action', 'shorts_horizontal', 'Horizontal video will NOT be classified as a Short.', 'Use a 9:16 export or publish to standard YouTube instead.');
    } else if (p.preferred === 'vertical' && !vertical && !square) {
      add('caution', 'aspect_bars', `Horizontal ${w}×${h} in a vertical feed shows heavy letterboxing (≈${Math.round((1 - 9 / (16 * ar)) * 100)}% of the screen is bars, the subject looks small).`, 'Use a vertical 9:16 export for short-form feeds.');
    } else if (p.preferred === 'horizontal' && vertical) {
      add('caution', 'aspect_pillar', `Vertical ${w}×${h} on standard YouTube is pillarboxed on desktop/TV${meta.duration <= 180 ? ' and will likely be classified as a Short' : ''}.`, 'Publish to YouTube Shorts instead, or use a 16:9 export.');
    } else if (dev > 0.03 && !square) {
      add('caution', 'aspect_off', `Aspect ratio ${ar.toFixed(3)} is not exactly ${p.preferred === 'vertical' ? '9:16' : '16:9'} — expect thin bars or edge cropping.`, 'Export at exactly ' + target.ideal.join('×') + '.');
    }
  }
  const bars = frames.bars;
  if (bars && (bars.top + bars.bottom > 0.06 || bars.left + bars.right > 0.06)) {
    const which = bars.top + bars.bottom > 0.06 ? 'letterbox (top/bottom)' : 'pillarbox (left/right)';
    add('caution', 'burned_bars', `Black ${which} bars are baked into the video (${Math.round((bars.top + bars.bottom + bars.left + bars.right) * 100)}% of the frame). The platform will keep them and fill the rest with more UI.`, 'Crop/re-frame in your editor before exporting.');
  }

  // ---- Resolution ----
  if (haveDims) {
    const shortSide = Math.min(w, h), longSide = Math.max(w, h);
    if (shortSide < 720) add('action', 'res_low', `Resolution ${w}×${h} is below 720p — it will look soft after platform compression.`, 'Export at 1080p.');
    else if (shortSide < 1080) add('caution', 'res_sub1080', `Resolution ${w}×${h} is below 1080p.`, `Export at ${p.recommended.width}×${p.recommended.height}.`);
    if (shortSide > 1080 && (pid === 'instagram' || pid === 'tiktok' || pid === 'facebook_reels')) {
      add('info', 'res_downscale', `${w}×${h} will be downscaled to ~1080 px by ${p.name}. No visible gain, longer upload.`, 'Optional: export 1080×1920 to save bandwidth.');
    }
    if (pid === 'youtube' && longSide >= 2560) add('info', 'res_yt_hq', '1440p/4K upload — YouTube will use its higher-quality VP9/AV1 encode. Good.');
    if (w % 2 || h % 2) add('caution', 'odd_dims', `Odd dimensions (${w}×${h}) can be rejected or rescaled by encoders.`, 'Use even dimensions.');
    if (longSide > 4096 && pid !== 'youtube') add('caution', 'res_huge', `Very large frame (${w}×${h}) may be rejected.`, 'Export at 1080p or 4K max.');
  }

  // ---- Duration ----
  const d = meta.duration;
  if (isFinite(d) && d > 0) {
    if (d < p.limits.minDuration) add('action', 'too_short', `Duration ${fmtDur(d)} is under the ${p.limits.minDuration}s minimum.`, 'Extend the clip.');
    if (d > p.limits.maxDuration) add('action', 'too_long', `Duration ${fmtDur(d)} exceeds ${p.name}'s ${fmtDur(p.limits.maxDuration)} limit.`, 'Trim or choose another platform.');
    if (pid === 'youtube' && d > (p.limits.unverifiedMaxDuration || Infinity) && !ctx.youtubeVerified) {
      add('caution', 'yt_verify', 'Longer than 15 min: the YouTube channel must be phone-verified.', 'Verify the channel, or mark it verified in Settings.');
    }
    if (pid === 'instagram' && d > 180) add('caution', 'ig_long', 'Reels over 3 min may get reduced recommendation reach.', 'Consider a tighter cut for discovery.');
    if (pid === 'facebook_reels' && d > 60) add('info', 'fb_long', 'Facebook Reels over 60–90 s may be posted as a regular video.');
  } else {
    add('caution', 'duration_unknown', 'Duration could not be read.', 'Re-export the file.');
  }

  // ---- Size / container / codecs ----
  if (meta.size) {
    const mb = meta.size / 1048576;
    if (mb > p.limits.maxSizeMB) add('action', 'too_big', `File is ${mb.toFixed(0)} MB; ${p.name} allows ${p.limits.maxSizeMB} MB.`, 'Re-export at a lower bitrate.');
    else if (mb > 500 && pid !== 'youtube') add('info', 'big_upload', `Large file (${mb.toFixed(0)} MB) — slow on mobile data.`, 'Use Wi-Fi or a lighter export.');
  }
  if (meta.container && !p.containers.includes(meta.container)) {
    add('action', 'container', `Container .${meta.container} is not accepted by ${p.name} (${p.containers.join(', ')}).`, 'Re-export as MP4.');
  }
  if (meta.videoCodec) {
    const prores = /^ap(c[hnso]|4h)$/.test(meta.videoCodec);
    if (!p.videoCodecs.includes(meta.videoCodec)) {
      add(prores ? 'action' : 'caution', 'vcodec', `Video codec ${codecName(meta.videoCodec)} is not recommended for ${p.name}.`, 'Export H.264 (High profile).');
    } else if (prores) {
      add('caution', 'prores', 'ProRes master: accepted but enormous; upload is slow and gives no gain after re-encode.', 'Export H.264/HEVC for publishing.');
    } else if (meta.videoCodec !== 'avc1' && meta.videoCodec !== 'avc3' && pid !== 'youtube' && pid !== 'youtube_shorts') {
      add('info', 'vcodec_hevc', `${codecName(meta.videoCodec)} is accepted, but H.264 gives the most predictable re-encode on ${p.name}.`);
    }
  } else if (meta.decodable !== false) {
    add('info', 'vcodec_unknown', 'Video codec could not be identified in the browser (server ffprobe will verify).');
  }
  if (meta.hasAudio && meta.audioCodec && !p.audioCodecs.includes(meta.audioCodec)) {
    add('caution', 'acodec', `Audio codec ${codecName(meta.audioCodec)} is not ideal for ${p.name}.`, 'Export AAC 48 kHz.');
  }
  if (meta.fps) {
    const [lo, hi] = p.recommended.fps;
    if (meta.fps < lo - 0.5) add(pid === 'instagram' ? 'action' : 'caution', 'fps_low', `${meta.fps.toFixed(2)} fps is below ${lo} fps.`, 'Export at 24/25/30 fps.');
    if (meta.fps > hi + 0.5) add('caution', 'fps_high', `${meta.fps.toFixed(0)} fps will be reduced to ${hi} fps.`, 'Export at 30 or 60 fps.');
  }
  if (meta.vfr) add('caution', 'vfr', 'Variable frame rate detected (typical of phone recordings) — can cause audio drift after re-encoding.', 'Export with constant frame rate.');
  if (meta.hdr) add('caution', 'hdr', `HDR video (${meta.hdr}) — ${pid.startsWith('youtube') ? 'supported, but SDR viewers get an automatic tone-map' : 'may look washed-out or over-bright after ' + p.name + ' converts it'}.`, 'Export SDR (Rec.709) for predictable color, or check on device.');
  if (meta.bitrateKbps && haveDims) {
    const mbps = meta.bitrateKbps / 1000;
    const pixelsRatio = (w * h) / (1080 * 1920);
    const [lo, hi] = p.recommended.bitrateMbps;
    if (mbps < lo * Math.min(1, pixelsRatio) * 0.75) add('caution', 'bitrate_low', `Low bitrate (${mbps.toFixed(1)} Mbps) — platform re-encode will amplify blocking/banding.`, `Export around ${lo}–${hi} Mbps.`);
    if (mbps > hi * Math.max(1, pixelsRatio) * 1.5 && !/^ap/.test(meta.videoCodec || '')) add('info', 'bitrate_high', `High bitrate (${mbps.toFixed(0)} Mbps): bigger upload, re-encoded anyway.`);
  }

  // ---- Audio & silence guard ----
  const pod = !!ctx.podcastMode;
  if (meta.hasAudio === false) {
    add(pod ? 'action' : 'caution', 'no_audio', 'No audio track in this file.' + (pod ? ' A podcast/talking clip without audio is almost certainly an export mistake.' : ''), 'Re-export with audio, or confirm silence is intended.');
  } else if (audio && audio.analyzed) {
    if (audio.muted) {
      add(pod ? 'action' : 'caution', 'muted', `Audio track is present but silent (peak ${audio.peakDb?.toFixed?.(0) ?? '?'} dBFS) — muted export?`, 'Check the audio mute/levels in your editor.');
    } else {
      const longest = audio.longestSilence || 0;
      const lim = pod ? 2 : 4;
      if (longest >= lim) {
        const level = pod && (longest >= 5 || audio.silentRatio > 0.2) ? 'action' : 'caution';
        add(level, 'dead_air', `${audio.silentSegments.length} silent segment(s); longest ${longest.toFixed(1)} s${audio.silentRatio ? `, ${(audio.silentRatio * 100).toFixed(0)}% of runtime` : ''}.`, 'Tighten the cut or check for a dropped audio track.');
      }
      if ((audio.leadingSilence || 0) >= 1.5) add('caution', 'lead_silence', `Video starts with ${audio.leadingSilence.toFixed(1)} s of silence — viewers swipe away in the first second.`, 'Trim the start.');
      if (audio.loudnessDb != null && audio.loudnessDb < -30) add('caution', 'quiet', `Audio is quiet (~${audio.loudnessDb.toFixed(0)} dBFS RMS). Platforms normalize loudness (~-14 LUFS), boosting noise.`, 'Normalize to about -14 LUFS / -1 dBTP.');
      if (audio.clipRatio > 0.001) add('caution', 'clipping', `Audio clipping detected (${(audio.clipRatio * 100).toFixed(2)}% of samples at full scale).`, 'Lower the master level / add a limiter.');
    }
  } else if (audio && audio.error) {
    add('caution', 'audio_unchecked', `Audio not analyzed: ${audio.error}`, 'Play the preview to check audio manually.');
  } else if (pod) {
    add('caution', 'audio_pending', 'Podcast mode: run the audio check before publishing.', 'Tap "Analyze audio".');
  }

  // ---- Distribution risk: watermarks / originality ----
  if (frames.watermark) add('caution', 'watermark', `Possible static logo/watermark in the ${frames.watermark.corner} corner (heuristic).${pid === 'instagram' || pid === 'youtube_shorts' ? ` ${p.name} reduces reach for content watermarked by other apps.` : ''}`, 'Export the original, watermark-free file.');
  if (ctx.fileName && WATERMARK_NAME_HINTS.test(ctx.fileName)) add('caution', 'reupload_name', `File name "${ctx.fileName}" looks like a downloaded/re-uploaded video.`, 'Use your original export; re-uploads can be suppressed or claimed.');
  if (ctx.originalContent === false) add('caution', 'unverified_original', 'Not confirmed as your original content — re-uploaded content risks reduced reach or copyright claims.', 'Confirm ownership in the checklist.');

  // ---- Safe zones (heuristic detail in covered areas) ----
  const hits = frames.zoneHits && frames.zoneHits[pid];
  if (hits && hits.length) add('caution', 'safe_zone', `Detail/text detected under ${p.name} UI: ${hits.join(', ')} (heuristic).`, 'Check the Safe Zones overlay and move text into the safe-text area.');

  // ---- Copy ----
  const { caption, title } = textFor(pid, ctx.copy || {});
  if (caption.length > p.limits.maxCaption) add('action', 'caption_long', `Caption is ${caption.length} chars; ${p.name} allows ${p.limits.maxCaption}.`, 'Shorten it or add a per-platform override.');
  const tags = hashtagsIn(caption);
  if (p.limits.maxHashtags && tags.length > p.limits.maxHashtags) add('action', 'hashtags', `${tags.length} hashtags; ${p.name} allows ${p.limits.maxHashtags}.`, 'Remove some hashtags.');
  if (pid.startsWith('youtube')) {
    if (!title.trim()) add('action', 'yt_title', 'YouTube needs a title.', 'Add a title (first caption line is used by default).');
    if (title.length > 100) add('action', 'yt_title_long', 'YouTube titles are limited to 100 characters.', 'Shorten the title.');
    if (/[<>]/.test(title + caption)) add('action', 'yt_angle', 'YouTube rejects "<" and ">" in titles/descriptions.', 'Remove angle brackets.');
    if (tags.length > 60) add('caution', 'yt_tags', 'More than 60 hashtags: YouTube ignores all of them.', 'Use 3–15 hashtags.');
  }
  if (!caption.trim() && !pid.startsWith('youtube')) add('info', 'no_caption', 'No caption — discoverability will rely on audio/visuals only.');

  const status = issues.some((i) => i.level === 'action') ? 'action' : issues.some((i) => i.level === 'caution') ? 'caution' : 'ready';
  const fidelity =
    haveDims &&
    !issues.some((i) => /^(aspect_|res_low|res_sub1080|burned_bars|odd_dims|vcodec|fps_|bitrate_low|hdr|orientation_mismatch|shorts_horizontal)/.test(i.code));
  return {
    platform: pid,
    status,
    issues,
    fidelity,
    fidelityText: fidelity
      ? `Yes — ${w}×${h} matches ${p.name}'s framing; expect only the platform's normal re-encode.`
      : 'No — see the items marked aspect/resolution/codec below.',
    compression: p.compression,
    reach: p.reach,
  };
}

export function evaluateAll(pids, meta, audio, frames, ctx) {
  const out = {};
  for (const pid of pids) out[pid] = evaluatePlatform(pid, meta, audio, frames, ctx);
  return out;
}

// Compare a frame in 9:16 vs 16:9 containers: how much is cropped (fill) or bars (fit).
export function framingComparison(w, h) {
  if (!(w > 0 && h > 0)) return null;
  const ar = w / h;
  const res = {};
  for (const [id, o] of Object.entries(ORIENTATIONS)) {
    const t = o.ratio;
    // fit: letter/pillar bars as % of the container; fill: % of the source cropped away
    const barsPct = ar > t ? (1 - t / ar) * 100 : (1 - ar / t) * 100;
    const cropPct = barsPct; // symmetric for same ratios
    res[id] = {
      exact: Math.abs(ar - t) / t < 0.01,
      barsPct: Math.max(0, barsPct),
      barsAxis: ar > t ? 'top/bottom (letterbox)' : 'left/right (pillarbox)',
      cropPct: Math.max(0, cropPct),
      cropAxis: ar > t ? 'left/right edges' : 'top/bottom edges',
    };
  }
  return res;
}
