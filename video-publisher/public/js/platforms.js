// Platform registry + readiness rules engine (user-facing text in Arabic).
// Shared by the browser (pre-flight) and the Node server (re-validation), so it
// must stay dependency-free and DOM-free.
//
// All numbers are practical guidance as of late 2026. Platforms change limits often:
// verify against each platform's current docs and adjust here (single source of truth).

export const ORIENTATIONS = {
  vertical: { id: 'vertical', label: 'عمودي 9:16', ratio: 9 / 16, ideal: [1080, 1920] },
  horizontal: { id: 'horizontal', label: 'أفقي 16:9', ratio: 16 / 9, ideal: [1920, 1080] },
};

// Safe zones are fractions of the frame {x, y, w, h} (0..1) that the platform UI
// commonly covers in the vertical feed. They are approximations: apps change their UI.
const VERTICAL_NAV = { x: 0, y: 0.93, w: 1, h: 0.07, label: 'شريط التنقل', nav: true };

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
      { x: 0, y: 0, w: 1, h: 0.09, label: 'تبويبات المتابَعين / For You' },
      { x: 0.84, y: 0.36, w: 0.16, h: 0.5, label: 'إعجاب · تعليق · مشاركة' },
      { x: 0, y: 0.76, w: 0.84, h: 0.17, label: 'اسم الحساب · الكابشن · الصوت' },
      VERTICAL_NAV,
    ],
    compression:
      'تيك توك يعيد ضغط كل فيديو (H.264/H.265 وعرض بحدود 1080p). الأفضل ترفع 1080×1920 بترميز H.264 High، ' +
      'بمعدل 8–15 ميغابت/ث وصوت AAC بين 128–320 كيلوبت/ث. رفع 4K أو معدل عالٍ جداً يتصغّر ويطوّل الرفع بدون فرق واضح.',
    reach: 'الفيديو الأطول من 60 ثانية مقبول بس لازم يحافظ على المشاهدة؛ أول ثانية أو ثانيتين تحدد إذا المشاهد يكمل.',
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
      { x: 0, y: 0, w: 1, h: 0.07, label: 'عنوان Reels / الكاميرا' },
      { x: 0.86, y: 0.45, w: 0.14, h: 0.42, label: 'إعجاب · تعليق · مشاركة · صوت' },
      { x: 0, y: 0.75, w: 0.86, h: 0.18, label: 'اسم الحساب · الكابشن · الصوت' },
      VERTICAL_NAV,
    ],
    compression:
      'انستغرام يضغط بقوة وأقصى عرض للعرض 1080 بكسل، فالـ 4K يتصغّر. ' +
      'H.264 بدقة 1080×1920 و30 إطار/ث وصوت AAC 48 كيلوهيرتز يعطي أضمن نتيجة. معاينة الشبكة بالبروفايل تقص الصورة إلى 4:5.',
    reach: 'الفيديوهات اللي عليها علامة مائية من تطبيق ثاني (مثل شعار تيك توك) ينقل انتشارها. والـ Reels الطويلة جداً ممكن تنعرض أقل لغير المتابعين.',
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
      { x: 0, y: 0, w: 1, h: 0.07, label: 'البحث / القائمة' },
      { x: 0.84, y: 0.42, w: 0.16, h: 0.46, label: 'إعجاب · عدم إعجاب · تعليقات · مشاركة' },
      { x: 0, y: 0.73, w: 0.84, h: 0.2, label: 'القناة · العنوان · اشتراك' },
      VERTICAL_NAV,
    ],
    compression:
      'يوتيوب يعيد ترميز كل شي (AVC1 بالبداية، وVP9/AV1 بعدين). الـ Shorts لازم تكون مربعة أو عمودية و3 دقائق أو أقل. ' +
      'نسخة عالية الجودة (1080×1920 أو أكثر بمعدل بت سخي) تصمد أحسن بعد إعادة الترميز.',
    reach: 'الفيديو الأفقي ما ينحسب Short أبداً. ومشاريع الـ API غير الموثّقة ترفع فيديوهات خاصة فقط.',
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
      { x: 0, y: 0, w: 1, h: 0.11, label: 'العنوان / أزرار الأعلى (عند التمرير)' },
      { x: 0, y: 0.86, w: 1, h: 0.14, label: 'شريط التقدم وأزرار المشغّل' },
      { x: 0.62, y: 0.6, w: 0.38, h: 0.26, label: 'عناصر الشاشة الختامية (آخر 5–20 ث)' },
    ],
    compression:
      'يوتيوب العادي يستفيد من الدقة الأعلى: رفع 1440p أو 4K ياخذ ترميز VP9/AV1 الأفضل، ويبين أوضح حتى لو انشاف على 1080p.',
    reach: 'الفيديوهات الأطول من 15 دقيقة تحتاج قناة موثّقة. والفيديو العمودي 3 دقائق أو أقل ممكن ينحسب Short.',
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
      { x: 0, y: 0, w: 1, h: 0.14, label: 'الترويسة' },
      { x: 0.85, y: 0.4, w: 0.15, h: 0.45, label: 'الأزرار' },
      { x: 0, y: 0.72, w: 0.85, h: 0.21, label: 'الكابشن · اسم الصفحة' },
      VERTICAL_NAV,
    ],
    compression: 'فيسبوك يعيد الترميز إلى H.264 بحدود 1080p. الأفضل 1080×1920 بـ H.264/AAC.',
    reach: 'الـ Reels الأطول من 90 ثانية تنشر كفيديو عادي عن طريق الـ API.',
  },
};

export const PLATFORM_IDS = Object.keys(PLATFORMS);

// "Safe-text" region recommended for on-screen text in vertical video (clear of every UI above).
export const SAFE_TEXT_BOX = { x: 0.06, y: 0.12, w: 0.76, h: 0.6, label: 'منطقة النص الآمنة' };

export const BUILTIN_PRESETS = [
  { id: 'vshort', name: 'مقطع عمودي قصير', icon: '📱', orientation: 'vertical', platforms: ['tiktok', 'instagram', 'youtube_shorts'], podcastMode: false, overlay: 'all' },
  { id: 'hstd', name: 'يوتيوب أفقي', icon: '🖥️', orientation: 'horizontal', platforms: ['youtube'], podcastMode: false, overlay: 'youtube' },
  { id: 'safetext', name: 'عمودي بنص آمن', icon: '🔤', orientation: 'vertical', platforms: ['tiktok', 'instagram', 'youtube_shorts'], podcastMode: false, overlay: 'safetext' },
  { id: 'podclip', name: 'مقطع بودكاست', icon: '🎙️', orientation: 'vertical', platforms: ['tiktok', 'instagram', 'youtube_shorts'], podcastMode: true, overlay: 'all' },
  { id: 'podfull', name: 'حلقة بودكاست كاملة', icon: '🎧', orientation: 'horizontal', platforms: ['youtube'], podcastMode: true, overlay: 'youtube' },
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
  return m ? `${m} د ${r} ث` : `${r} ث`;
};

const CODEC_NAMES = {
  avc1: 'H.264', avc3: 'H.264', hvc1: 'HEVC/H.265', hev1: 'HEVC/H.265', vp09: 'VP9', vp08: 'VP8', av01: 'AV1',
  apch: 'ProRes 422 HQ', apcn: 'ProRes 422', apcs: 'ProRes 422 LT', apco: 'ProRes Proxy', ap4h: 'ProRes 4444',
  mp4a: 'AAC', Opus: 'Opus', opus: 'Opus', lpcm: 'PCM', sowt: 'PCM', 'ac-3': 'AC-3', 'ec-3': 'E-AC-3', '.mp3': 'MP3', mp3: 'MP3',
};
export const codecName = (c) => (c ? CODEC_NAMES[c] || c : 'غير معروف');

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
  if (!p) return { platform: pid, status: 'action', issues: [{ level: 'action', code: 'unknown_platform', msg: 'منصة غير معروفة' }] };

  const w = meta.width, h = meta.height;
  const haveDims = w > 0 && h > 0;
  const ar = haveDims ? w / h : null;
  const vertical = haveDims && h > w;
  const square = haveDims && Math.abs(ar - 1) < 0.02;
  const target = ORIENTATIONS[p.preferred];
  const orientName = (o) => (o === 'vertical' ? 'عمودي' : o === 'horizontal' ? 'أفقي' : 'مربع');

  if (meta.decodable === false || !haveDims) {
    add('action', 'not_decodable', 'المتصفح ما كدر يقرا أبعاد الفيديو، ممكن الملف خربان أو بترميز غير مدعوم.', 'صدّره من جديد بصيغة MP4 (H.264 + AAC).');
  }

  // ---- Orientation & aspect ----
  if (haveDims && ctx.orientation) {
    const sel = ORIENTATIONS[ctx.orientation];
    const fileOrient = square ? 'square' : vertical ? 'vertical' : 'horizontal';
    if (fileOrient !== 'square' && fileOrient !== ctx.orientation) {
      add('action', 'orientation_mismatch', `اخترت ${sel.label}، بس الملف ${w}×${h} (${orientName(fileOrient)}).`, 'غيّر اختيار الاتجاه أو اختار التصدير الصحيح.');
    }
  }
  if (haveDims) {
    const dev = Math.abs(ar - target.ratio) / target.ratio;
    if (pid === 'youtube_shorts' && !vertical && !square) {
      add('action', 'shorts_horizontal', 'الفيديو الأفقي ما راح ينحسب Short.', 'استخدم تصدير 9:16 أو انشره على يوتيوب العادي.');
    } else if (p.preferred === 'vertical' && !vertical && !square) {
      add('caution', 'aspect_bars', `فيديو أفقي ${w}×${h} بواجهة عمودية يطلع بيه أشرطة سودة كبيرة (≈${Math.round((1 - 9 / (16 * ar)) * 100)}% من الشاشة أشرطة، والموضوع يبين صغير).`, 'استخدم تصدير عمودي 9:16 للمقاطع القصيرة.');
    } else if (p.preferred === 'horizontal' && vertical) {
      add('caution', 'aspect_pillar', `فيديو عمودي ${w}×${h} على يوتيوب العادي يطلع بأشرطة جانبية على الكمبيوتر والتلفزيون${meta.duration <= 180 ? '، وغالباً راح ينحسب Short' : ''}.`, 'انشره على YouTube Shorts، أو استخدم تصدير 16:9.');
    } else if (dev > 0.03 && !square) {
      add('caution', 'aspect_off', `نسبة العرض للارتفاع ${ar.toFixed(3)} مو بالضبط ${p.preferred === 'vertical' ? '9:16' : '16:9'}، فتوقع أشرطة رفيعة أو قص من الأطراف.`, 'صدّر بالضبط ' + target.ideal.join('×') + '.');
    }
  }
  const bars = frames.bars;
  if (bars && (bars.top + bars.bottom > 0.06 || bars.left + bars.right > 0.06)) {
    const which = bars.top + bars.bottom > 0.06 ? 'فوق وجوّه' : 'على الجوانب';
    add('caution', 'burned_bars', `أكو أشرطة سودة ${which} محروقة داخل الفيديو (${Math.round((bars.top + bars.bottom + bars.left + bars.right) * 100)}% من الإطار). المنصة راح تبقيها وتعبّي الباقي بأزرارها.`, 'قصّ أو عدّل التأطير بالمونتاج قبل التصدير.');
  }

  // ---- Resolution ----
  if (haveDims) {
    const shortSide = Math.min(w, h), longSide = Math.max(w, h);
    if (shortSide < 720) add('action', 'res_low', `الدقة ${w}×${h} أقل من 720p، راح تبين مضببة بعد ضغط المنصة.`, 'صدّر بدقة 1080p.');
    else if (shortSide < 1080) add('caution', 'res_sub1080', `الدقة ${w}×${h} أقل من 1080p.`, `صدّر بدقة ${p.recommended.width}×${p.recommended.height}.`);
    if (shortSide > 1080 && (pid === 'instagram' || pid === 'tiktok' || pid === 'facebook_reels')) {
      add('info', 'res_downscale', `${p.name} راح يصغّر ${w}×${h} إلى حدود 1080 بكسل. ماكو فرق واضح والرفع أطول.`, 'اختياري: صدّر 1080×1920 حتى توفر بيانات.');
    }
    if (pid === 'youtube' && longSide >= 2560) add('info', 'res_yt_hq', 'رفع 1440p أو 4K: يوتيوب راح يستخدم ترميز VP9/AV1 الأعلى جودة. ممتاز.');
    if (w % 2 || h % 2) add('caution', 'odd_dims', `الأبعاد فردية (${w}×${h}) وبعض المرمّزات ترفضها أو تغيّر حجمها.`, 'استخدم أبعاد زوجية.');
    if (longSide > 4096 && pid !== 'youtube') add('caution', 'res_huge', `الإطار كبير جداً (${w}×${h}) وممكن ينرفض.`, 'صدّر بحد أقصى 1080p أو 4K.');
  }

  // ---- Duration ----
  const d = meta.duration;
  if (isFinite(d) && d > 0) {
    if (d < p.limits.minDuration) add('action', 'too_short', `المدة ${fmtDur(d)} أقل من الحد الأدنى ${p.limits.minDuration} ث.`, 'طوّل المقطع.');
    if (d > p.limits.maxDuration) add('action', 'too_long', `المدة ${fmtDur(d)} أكثر من حد ${p.name} (${fmtDur(p.limits.maxDuration)}).`, 'قصّ المقطع أو اختار منصة ثانية.');
    if (pid === 'youtube' && d > (p.limits.unverifiedMaxDuration || Infinity) && !ctx.youtubeVerified) {
      add('caution', 'yt_verify', 'أطول من 15 دقيقة: لازم تكون قناة يوتيوب موثّقة برقم الهاتف.', 'وثّق القناة، أو أشّر إنها موثّقة من الإعدادات.');
    }
    if (pid === 'instagram' && d > 180) add('caution', 'ig_long', 'الـ Reels الأطول من 3 دقائق ممكن انتشارها يقل.', 'فكّر بنسخة أقصر للوصول لناس جدد.');
    if (pid === 'facebook_reels' && d > 60) add('info', 'fb_long', 'الـ Reels بفيسبوك الأطول من 60–90 ث ممكن تنشر كفيديو عادي.');
  } else {
    add('caution', 'duration_unknown', 'ما انقرت مدة الفيديو.', 'صدّر الملف من جديد.');
  }

  // ---- Size / container / codecs ----
  if (meta.size) {
    const mb = meta.size / 1048576;
    if (mb > p.limits.maxSizeMB) add('action', 'too_big', `حجم الملف ${mb.toFixed(0)} ميغابايت، و${p.name} يقبل لحد ${p.limits.maxSizeMB} ميغابايت.`, 'صدّر بمعدل بت أقل.');
    else if (mb > 500 && pid !== 'youtube') add('info', 'big_upload', `ملف كبير (${mb.toFixed(0)} ميغابايت)، الرفع راح يكون بطيء على بيانات الموبايل.`, 'استخدم واي فاي أو تصدير أخف.');
  }
  if (meta.container && !p.containers.includes(meta.container)) {
    add('action', 'container', `صيغة .${meta.container} ما يقبلها ${p.name} (يقبل: ${p.containers.join(', ')}).`, 'صدّر بصيغة MP4.');
  }
  if (meta.videoCodec) {
    const prores = /^ap(c[hnso]|4h)$/.test(meta.videoCodec);
    if (!p.videoCodecs.includes(meta.videoCodec)) {
      add(prores ? 'action' : 'caution', 'vcodec', `ترميز الفيديو ${codecName(meta.videoCodec)} مو منصوح بيه لـ ${p.name}.`, 'صدّر H.264 (High profile).');
    } else if (prores) {
      add('caution', 'prores', 'ملف ProRes: مقبول بس حجمه ضخم، الرفع بطيء وماكو فائدة بعد إعادة الترميز.', 'صدّر H.264 أو HEVC للنشر.');
    } else if (meta.videoCodec !== 'avc1' && meta.videoCodec !== 'avc3' && pid !== 'youtube' && pid !== 'youtube_shorts') {
      add('info', 'vcodec_hevc', `${codecName(meta.videoCodec)} مقبول، بس H.264 يعطي نتيجة أضمن بعد ضغط ${p.name}.`);
    }
  } else if (meta.decodable !== false) {
    add('info', 'vcodec_unknown', 'المتصفح ما كدر يحدد ترميز الفيديو (السيرفر راح يتأكد منه بـ ffprobe).');
  }
  if (meta.hasAudio && meta.audioCodec && !p.audioCodecs.includes(meta.audioCodec)) {
    add('caution', 'acodec', `ترميز الصوت ${codecName(meta.audioCodec)} مو مثالي لـ ${p.name}.`, 'صدّر الصوت AAC بتردد 48 كيلوهيرتز.');
  }
  if (meta.fps) {
    const [lo, hi] = p.recommended.fps;
    if (meta.fps < lo - 0.5) add(pid === 'instagram' ? 'action' : 'caution', 'fps_low', `${meta.fps.toFixed(2)} إطار/ث أقل من ${lo}.`, 'صدّر بـ 24 أو 25 أو 30 إطار/ث.');
    if (meta.fps > hi + 0.5) add('caution', 'fps_high', `${meta.fps.toFixed(0)} إطار/ث راح ينزل إلى ${hi}.`, 'صدّر بـ 30 أو 60 إطار/ث.');
  }
  if (meta.vfr) add('caution', 'vfr', 'معدل الإطارات متغيّر (شائع بتصوير الموبايل)، وممكن يسبب تأخير بين الصوت والصورة بعد إعادة الترميز.', 'صدّر بمعدل إطارات ثابت.');
  if (meta.hdr) add('caution', 'hdr', `فيديو HDR (${meta.hdr}): ${pid.startsWith('youtube') ? 'مدعوم، بس اللي شاشاتهم عادية يشوفون نسخة محوّلة تلقائياً' : 'ممكن يطلع باهت أو مشبّع زيادة بعد ما يحوّله ' + p.name}.`, 'صدّر SDR (Rec.709) حتى تضمن الألوان، أو جرّبه على الجهاز.');
  if (meta.bitrateKbps && haveDims) {
    const mbps = meta.bitrateKbps / 1000;
    const pixelsRatio = (w * h) / (1080 * 1920);
    const [lo, hi] = p.recommended.bitrateMbps;
    if (mbps < lo * Math.min(1, pixelsRatio) * 0.75) add('caution', 'bitrate_low', `معدل البت واطي (${mbps.toFixed(1)} ميغابت/ث)، وضغط المنصة راح يزيد التكسّر والتدرجات.`, `صدّر بحدود ${lo}–${hi} ميغابت/ث.`);
    if (mbps > hi * Math.max(1, pixelsRatio) * 1.5 && !/^ap/.test(meta.videoCodec || '')) add('info', 'bitrate_high', `معدل البت عالي (${mbps.toFixed(0)} ميغابت/ث): رفع أثقل، والمنصة تعيد الترميز على كل حال.`);
  }

  // ---- Audio & silence guard ----
  const pod = !!ctx.podcastMode;
  if (meta.hasAudio === false) {
    add(pod ? 'action' : 'caution', 'no_audio', 'ماكو مسار صوت بهذا الملف.' + (pod ? ' مقطع بودكاست أو كلام بدون صوت غالباً غلط بالتصدير.' : ''), 'صدّره مع الصوت، أو تأكد إن السكوت مقصود.');
  } else if (audio && audio.analyzed) {
    if (audio.muted) {
      add(pod ? 'action' : 'caution', 'muted', `مسار الصوت موجود بس ساكت (الذروة ${audio.peakDb?.toFixed?.(0) ?? '?'} dBFS)، يمكن التصدير صار وهو مكتوم؟`, 'افحص كتم الصوت ومستوياته بالمونتاج.');
    } else {
      const longest = audio.longestSilence || 0;
      const lim = pod ? 2 : 4;
      if (longest >= lim) {
        const level = pod && (longest >= 5 || audio.silentRatio > 0.2) ? 'action' : 'caution';
        add(level, 'dead_air', `${audio.silentSegments.length} مقطع سكوت؛ أطولها ${longest.toFixed(1)} ث${audio.silentRatio ? `، يعني ${(audio.silentRatio * 100).toFixed(0)}% من المدة` : ''}.`, 'قصّ السكتات أو تأكد إن مسار الصوت ما سقط.');
      }
      if ((audio.leadingSilence || 0) >= 1.5) add('caution', 'lead_silence', `الفيديو يبدي بـ ${audio.leadingSilence.toFixed(1)} ث سكوت، والمشاهد يطلع من أول ثانية.`, 'قصّ البداية.');
      if (audio.loudnessDb != null && audio.loudnessDb < -30) add('caution', 'quiet', `الصوت واطي (بحدود ${audio.loudnessDb.toFixed(0)} dBFS). المنصات توحّد مستوى الصوت (حوالي ‎-14 LUFS) فترفع الضوضاء وياه.`, 'خلّي مستوى الصوت بحدود ‎-14 LUFS وذروة ‎-1 dBTP.');
      if (audio.clipRatio > 0.001) add('caution', 'clipping', `أكو تشويه بالصوت بسبب الارتفاع (${(audio.clipRatio * 100).toFixed(2)}% من العينات بأعلى مستوى).`, 'نزّل مستوى الصوت أو حط Limiter.');
    }
  } else if (audio && audio.error) {
    add('caution', 'audio_unchecked', `الصوت ما انفحص: ${audio.error}`, 'شغّل المعاينة وافحص الصوت بنفسك.');
  } else if (pod) {
    add('caution', 'audio_pending', 'وضع البودكاست: افحص الصوت قبل النشر.', 'اضغط "افحص الصوت".');
  }

  // ---- Distribution risk: watermarks / originality ----
  if (frames.watermark) add('caution', 'watermark', `يحتمل أكو شعار أو علامة مائية ثابتة بالزاوية ${cornerName(frames.watermark.corner)} (فحص تقديري).${pid === 'instagram' || pid === 'youtube_shorts' ? ` ${p.name} يقلل انتشار المحتوى اللي عليه علامة تطبيق ثاني.` : ''}`, 'صدّر الملف الأصلي بدون علامة مائية.');
  if (ctx.fileName && WATERMARK_NAME_HINTS.test(ctx.fileName)) add('caution', 'reupload_name', `اسم الملف "${ctx.fileName}" يشبه فيديو منزّل أو معاد رفعه.`, 'استخدم تصديرك الأصلي؛ إعادة الرفع ممكن تنحجب أو يجيها بلاغ حقوق.');
  if (ctx.originalContent === false) add('caution', 'unverified_original', 'ما أكدت إن المحتوى أصلي إلك، والمحتوى المعاد رفعه ممكن انتشاره يقل أو يجيه بلاغ حقوق.', 'أكّد الملكية بقائمة التحقق.');

  // ---- Safe zones (heuristic detail in covered areas) ----
  const hits = frames.zoneHits && frames.zoneHits[pid];
  if (hits && hits.length) add('caution', 'safe_zone', `أكو تفاصيل أو نص تحت أزرار ${p.name}: ${hits.join('، ')} (فحص تقديري).`, 'شوف طبقة المناطق الآمنة ونقّل النص لمنطقة النص الآمنة.');

  // ---- Copy ----
  const { caption, title } = textFor(pid, ctx.copy || {});
  if (caption.length > p.limits.maxCaption) add('action', 'caption_long', `الكابشن ${caption.length} حرف، و${p.name} يقبل ${p.limits.maxCaption}.`, 'قصّره أو اكتب نص خاص لهذي المنصة.');
  const tags = hashtagsIn(caption);
  if (p.limits.maxHashtags && tags.length > p.limits.maxHashtags) add('action', 'hashtags', `${tags.length} هاشتاك، و${p.name} يقبل ${p.limits.maxHashtags}.`, 'شيل قسم من الهاشتاكات.');
  if (pid.startsWith('youtube')) {
    if (!title.trim()) add('action', 'yt_title', 'يوتيوب يحتاج عنوان.', 'اكتب عنوان (أول سطر من الكابشن ينستخدم إذا ماكو عنوان).');
    if (title.length > 100) add('action', 'yt_title_long', 'عنوان يوتيوب حده 100 حرف.', 'قصّر العنوان.');
    if (/[<>]/.test(title + caption)) add('action', 'yt_angle', 'يوتيوب يرفض العلامتين "<" و ">" بالعنوان والوصف.', 'شيل الأقواس.');
    if (tags.length > 60) add('caution', 'yt_tags', 'أكثر من 60 هاشتاك: يوتيوب يتجاهلها كلها.', 'استخدم من 3 إلى 15 هاشتاك.');
  }
  if (!caption.trim() && !pid.startsWith('youtube')) add('info', 'no_caption', 'ماكو كابشن، الوصول راح يعتمد على الصوت والصورة بس.');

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
      ? `نعم، ${w}×${h} يطابق تأطير ${p.name}؛ بس راح يصير الضغط الاعتيادي للمنصة.`
      : 'لا، شوف الملاحظات الخاصة بالأبعاد أو الدقة أو الترميز تحت.',
    compression: p.compression,
    reach: p.reach,
  };
}

function cornerName(c) {
  return { 'top-left': 'العليا اليسرى', 'top-right': 'العليا اليمنى', 'bottom-left': 'السفلى اليسرى', 'bottom-right': 'السفلى اليمنى' }[c] || c;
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
    const barsPct = ar > t ? (1 - t / ar) * 100 : (1 - ar / t) * 100;
    res[id] = {
      exact: Math.abs(ar - t) / t < 0.01,
      barsPct: Math.max(0, barsPct),
      barsAxis: ar > t ? 'فوق وجوّه' : 'على الجوانب',
      cropPct: Math.max(0, barsPct),
      cropAxis: ar > t ? 'من الجوانب' : 'من فوق وجوّه',
    };
  }
  return res;
}
