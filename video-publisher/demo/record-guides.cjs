// Records the in-app explainer videos (public/guide/<id>.mp4) by driving the demo build.
// Usage: node demo/build.mjs && (serve demo/dist on :8799) && node demo/record-guides.cjs [id ...]
// Needs Playwright + ffmpeg. Test clips are read from $VP_VIDS (default ./test-vids).
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const URL_ = process.env.VP_URL || 'http://127.0.0.1:8799/video-publisher-demo.html';
const VIDS = process.env.VP_VIDS || path.join(__dirname, 'test-vids');
const OUT = path.join(__dirname, '..', 'public', 'guide');
const TMP = fs.mkdtempSync(path.join(require('os').tmpdir(), 'vp-rec-'));
const PASS = 'my secret phrase';
const VW = 390, VH = 844;
const vid = (n) => path.join(VIDS, n);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- overlay injected into the page: caption banner + tap ripple (top layer, above dialogs) ----
const OVERLAY = () => {
  if (window.__rec) return;
  const st = document.createElement('style');
  st.textContent = `
  .rec-cap,.rec-tap{position:fixed;margin:0;border:0;padding:0;inset:auto;overflow:visible;pointer-events:none;background:none}
  .rec-cap{left:12px;right:12px;top:calc(env(safe-area-inset-top) + 64px);width:auto;opacity:0;transition:opacity .25s;
    background:rgba(17,17,27,.9);color:#fff;font:600 17px/1.6 -apple-system,"Noto Sans Arabic",Tahoma,sans-serif;direction:rtl;text-align:center;
    padding:12px 14px;border-radius:16px;box-shadow:0 8px 24px rgba(0,0,0,.35)}
  .rec-cap.show{opacity:1}
  .rec-cap.bottom{top:auto;bottom:150px}
  .rec-tap{width:46px;height:46px;border-radius:50%;background:rgba(108,92,231,.35);border:3px solid #6c5ce7;transform:translate(-50%,-50%) scale(.4);opacity:0}
  .rec-tap.go{animation:rectap .7s ease-out}
  @keyframes rectap{0%{opacity:1;transform:translate(-50%,-50%) scale(.4)}60%{opacity:.9;transform:translate(-50%,-50%) scale(1)}100%{opacity:0;transform:translate(-50%,-50%) scale(1.25)}}`;
  document.head.appendChild(st);
  const cap = document.createElement('div');
  cap.className = 'rec-cap';
  cap.popover = 'manual';
  const tap = document.createElement('div');
  tap.className = 'rec-tap';
  tap.popover = 'manual';
  document.body.append(cap, tap);
  const raise = (el) => { try { el.hidePopover(); } catch {} try { el.showPopover(); } catch {} };
  window.__rec = {
    say(t, pos) { cap.textContent = t; cap.classList.toggle('bottom', pos === 'bottom'); raise(cap); cap.classList.toggle('show', !!t); },
    tap(x, y) { tap.style.left = x + 'px'; tap.style.top = y + 'px'; raise(tap); tap.classList.remove('go'); void tap.offsetWidth; tap.classList.add('go'); raise(cap); },
    raise() { raise(cap); },
  };
};

function scene(page) {
  const say = async (t, ms = 2600, pos) => { await page.evaluate(([t, p]) => window.__rec.say(t, p), [t, pos]); await sleep(ms); };
  const hide = () => page.evaluate(() => window.__rec.say(''));
  const show = async (sel) => {
    const l = typeof sel === 'string' ? page.locator(sel).first() : sel;
    await l.evaluate((el) => el.scrollIntoView({ behavior: 'smooth', block: 'center' }));
    await sleep(700);
    return l;
  };
  const tap = async (sel, { wait = 900, scroll = true } = {}) => {
    const l = typeof sel === 'string' ? page.locator(sel).first() : sel;
    if (scroll) await show(l);
    const b = await l.boundingBox();
    if (b) await page.evaluate(([x, y]) => window.__rec.tap(x, y), [b.x + b.width / 2, b.y + b.height / 2]);
    await sleep(350);
    await l.click();
    await page.evaluate(() => window.__rec.raise());
    await sleep(wait);
  };
  const type = async (sel, text, delay = 70) => {
    const l = page.locator(sel).first();
    await show(l);
    await l.click();
    await page.keyboard.type(text, { delay });
  };
  const pick = async (file, wait = 5500) => {
    await tap('#picker', { wait: 100 });
    await page.locator('#fileInput').setInputFiles(vid(file));
    await sleep(wait);
  };
  const scrollTo = (y) => page.evaluate((y) => window.scrollTo({ top: y, behavior: 'smooth' }), y).then(() => sleep(900));
  return { say, hide, show, tap, type, pick, scrollTo };
}

async function login(page) {
  await page.locator('#login:not([hidden])').waitFor();
  await page.fill('#passcode', PASS);
  await page.click('#loginForm button[type=submit]');
  await page.locator('#app:not([hidden])').waitFor();
  await sleep(600);
  await page.evaluate(() => document.querySelector('#toast').classList.remove('show'));
}
async function checkAll(page) {
  for (const cb of await page.$$('#checklist input')) if (!(await cb.isChecked())) await cb.check();
}
async function quickPublish(page, file, caption) {
  await page.locator('#fileInput').setInputFiles(vid(file));
  await sleep(4500);
  await page.fill('#caption', caption);
  await checkAll(page);
  await sleep(400);
  await page.click('#publishBtn');
  await page.locator('#confirmDlg[open]').waitFor();
  for (const cb of await page.$$('#confirmBody input[type=checkbox]')) await cb.check();
  const r = await page.$('#confirmBody [data-req=dupReason]');
  if (r) await r.fill('تجربة');
  await page.click('#confirmOk');
  await page.locator('#tab-activity:not([hidden])').waitFor({ timeout: 15000 });
}

// ---------------- scenes ----------------
const SCENES = {
  async login(page, s) {
    await page.locator('#login:not([hidden])').waitFor();
    await s.say('التطبيق خاص إلك بس — محد يدخل بدون الرمز السري', 3000);
    await s.say('أول مرة تختار رمز سري (8 أحرف أو أكثر)', 2200);
    await s.type('#passcode', 'abc', 120);
    await s.tap('#loginForm button[type=submit]', { scroll: false, wait: 900 });
    await s.say('الرمز القصير ينرفض ❌', 2300);
    await page.fill('#passcode', '');
    await s.type('#passcode', PASS, 60);
    await s.tap('#loginForm button[type=submit]', { scroll: false, wait: 1500 });
    await s.say('دخلت ✓ — وإذا أحد غلط بالرمز كذا مرة، الدخول يتقفل فترة', 3400);
    await s.say('وكل الأسرار والمفاتيح تبقى على السيرفر، مو بالمتصفح 🔐', 3200);
  },

  async pick(page, s) {
    await s.say('اضغط «اختار فيديو» واختار من الصور أو الملفات', 2600);
    await s.pick('good_vertical.mp4', 1200);
    await s.say('فحص سريع على جهازك — بدون أي رفع ⚡', 2600);
    await s.show('#fastResult');
    await s.say('الأبعاد، النسبة، المدة، الحجم، والكوديك… بأجزاء من الثانية', 3200);
    await s.show('#metaTable');
    await s.say('وهنا التفاصيل الكاملة: معدل البت، الفريمات، الصوت', 3200);
    await s.say('وإذا نفس الملف انرسل قبل، يطلعلك تنبيه حتى ما تكرر 🔁', 3200);
  },

  async setup(page, s) {
    await s.scrollTo(0);
    await s.say('الإعدادات الجاهزة: ضغطة وحدة تختار الاتجاه والمنصات', 2600);
    await s.tap('#presets .preset:nth-child(2)', { wait: 1200 });
    await s.say('هسه صار «يوتيوب أفقي» 16:9', 2000);
    await s.tap('#presets .preset:nth-child(1)', { wait: 1000 });
    await s.show('#orientSeg');
    await s.say('أو اختار الاتجاه بنفسك: عمودي 9:16 أو أفقي 16:9', 2400);
    await s.tap('#orientSeg button[data-v=horizontal]', { wait: 900 });
    await s.tap('#orientSeg button[data-v=vertical]', { wait: 900 });
    await s.show('#platformGrid');
    await s.say('فعّل أو طفّي أي منصة بضغطة', 1800);
    await s.tap('#platformGrid [data-pid=youtube_shorts]', { wait: 900 });
    await s.tap('#platformGrid [data-pid=youtube_shorts]', { wait: 900 });
    await s.say('«وضع البودكاست» يخلي فحص السكوت أشد 🎙️', 2400);
    await s.tap('#podcastMode', { wait: 1200 });
    await s.tap('#podcastMode', { wait: 700 });
    await s.say('وتگدر تحفظ اختياراتك كإعداد جاهز خاص بيك ⭐', 2200);
    await s.tap('#savePresetBtn', { wait: 1200 });
    await page.locator('#askInput').fill('');
    await page.locator('#askInput').type('ريلز يومي', { delay: 90 });
    await sleep(500);
    await s.tap('#askOk', { scroll: false, wait: 1000 });
    await s.scrollTo(0);
    await s.say('انضاف فوق ويا الإعدادات الجاهزة ✓', 2600);
  },

  async zones(page, s) {
    await page.locator('#fileInput').setInputFiles(vid('good_vertical.mp4'));
    await sleep(4000);
    await s.show('#stage');
    await s.say('على المعاينة تشوف وين تجي أزرار المنصة والكابشن', 3000);
    await s.say('لا تخلي نص أو وجه بالمناطق الملوّنة — راح يتغطى', 3000);
    await s.tap('#overlayChips .chip[data-v=tiktok]', { scroll: false, wait: 1600 });
    await s.tap('#overlayChips .chip[data-v=instagram]', { scroll: false, wait: 1600 });
    await s.say('«النص الآمن»: المنطقة المضمونة لكل المنصات', 1800);
    await s.tap('#overlayChips .chip[data-v=safetext]', { scroll: false, wait: 1800 });
    await s.tap('#overlayChips .chip[data-v=all]', { scroll: false, wait: 900 });
    await s.say('وزر المقارنة يبينلك شلون يطلع بالاتجاهين', 2000);
    await s.tap('#compareBtn', { wait: 1200 });
    await s.show('#compare');
    await s.say('احتواء = أشرطة سوداء · تعبئة = قص من الصورة', 3400);
    await s.show('#compare .verdict');
    await s.say('والخلاصة تحت: هل ملفك مطابق للاتجاه المختار ✓', 3200);
  },

  async report(page, s) {
    await page.locator('#fileInput').setInputFiles(vid('horizontal.mp4'));
    await sleep(5000);
    await s.show('#readinessSummary');
    await s.say('كل منصة تاخذ شارة: جاهز ✅ · انتباه ⚠️ · يحتاج إجراء ⛔', 3400);
    await s.show('#readiness .rcard');
    await s.say('ويا كل مشكلة: السبب وشلون تصلحها →', 3200);
    await s.say('هنا الملف أفقي بس اخترنا منصات عمودية', 2600);
    const anyway = page.locator('#readiness .choice button[data-v=anyway]').first();
    if (await anyway.count()) {
      await s.say('إذا متأكد، تگدر تختار «انشر رغم التحذير»', 2000);
      await s.tap(anyway, { wait: 1500 });
      await s.tap(page.locator('#readiness .choice button[data-v=exclude]').first(), { wait: 900 });
    }
    await s.show('#readinessSummary');
    await s.say('أو «انشر بس للمنصات المناسبة» يتخطى اللي بيها مشاكل', 2200);
    const only = page.locator('#onlyCompat');
    if (await only.count()) await s.tap(only, { wait: 1500 });
    await s.say('و«صلّح / بدّل الملف» حتى تختار نسخة مصححة', 3000);
  },

  async audio(page, s) {
    await page.locator('#podcastMode').check();
    await page.locator('#fileInput').setInputFiles(vid('podcast_silence.mp4'));
    await sleep(3000);
    await s.show('#audioPanel');
    await s.say('حارس الصوت: يحلل صوت الفيديو قبل النشر 🔊', 2400);
    await s.tap('#analyzeAudioBtn', { wait: 4500 });
    await s.show('#wave');
    await s.say('الموجة: المناطق الحمرة يعني سكوت طويل', 3200);
    await s.show('#audioSummary');
    await s.say('علو الصوت، الذروة، وعدد مقاطع السكوت ومدتها', 3200);
    const chip = page.locator('#audioSummary .segs .chip').first();
    if (await chip.count()) {
      await s.say('اضغط على مقطع السكوت حتى تروح عليه بالمعاينة', 1800);
      await s.tap(chip, { wait: 2500 });
    }
    await s.show('#readinessSummary');
    await s.say('بوضع البودكاست، السكوت الطويل يصير «يحتاج إجراء» ⛔', 3200);
    await s.say('وإذا الفيديو بدون صوت أصلاً، ينبّهك بنغمة وتحذير', 3000);
  },

  async copy(page, s) {
    await page.locator('#fileInput').setInputFiles(vid('good_vertical.mp4'));
    await sleep(4000);
    await s.show('#caption');
    await s.say('اكتب كابشن واحد لكل المنصات ✍️', 1600);
    await s.type('#caption', 'أول فيديو من ناشر الفيديو ', 45);
    await page.keyboard.type('#تجربة #بودكاست', { delay: 60 });
    await sleep(600);
    await s.show('#counters');
    await s.say('العدّاد يبين الأحرف والهاشتاكات لكل منصة', 3000);
    await s.say('ويحمّر إذا تجاوزت حد أي منصة', 2400);
    await s.say('تريد نص مختلف لمنصة معينة؟ افتح «نص خاص لكل منصة»', 2000);
    await s.tap('#overridesBox summary', { wait: 900 });
    await s.type('#overrides textarea[data-pid=instagram]', 'نسخة خاصة لإنستغرام ✨', 55);
    await sleep(800);
    await s.say('والخانة الفارغة تاخذ الكابشن الرئيسي تلقائياً', 3200);
  },

  async publish(page, s) {
    await page.locator('#fileInput').setInputFiles(vid('good_vertical.mp4'));
    await sleep(4500);
    await page.fill('#caption', 'منشور تجريبي #تجربة');
    await s.show('#checklist');
    await s.say('قائمة التحقق قبل النشر ☑️ (بعضها يتأشر تلقائياً بعد الفحص)', 3000);
    for (const id of ['safezones', 'watermark', 'original', 'platforms']) await s.tap(`#checklist input[data-id=${id}]`, { wait: 450 });
    await s.say('وتگدر تجدول النشر لوقت لاحق من خانة «جدولة»', 2800);
    await s.say('اضغط «انشر»…', 1200, 'bottom');
    await s.tap('#publishBtn', { scroll: false, wait: 1400 });
    await s.say('نافذة التأكيد تجمع كل التحذيرات بمكان واحد', 3000);
    await s.say('زر النشر يبقى مقفول لحد ما تأشر إنك راجعتها', 2600);
    for (const cb of await page.$$('#confirmBody input[type=checkbox]')) {
      await s.tap(page.locator(`#confirmBody input[data-req=${await cb.getAttribute('data-req')}]`), { wait: 700 });
    }
    await s.tap('#confirmOk', { wait: 1500 });
    await s.say('بدأ النشر ✓ وتنقلك على السجل تتابع كل منصة', 3600);
    await sleep(2500);
  },

  async activity(page, s) {
    await quickPublish(page, 'good_vertical.mp4', 'تجربة السجل #fail-instagram');
    await sleep(9000);
    await page.evaluate(() => window.scrollTo(0, 0));
    await s.say('السجل: كل عملية نشر وحالة كل منصة 📋', 2600);
    await s.show('#counterBars');
    await s.say('عدّاد النشر اليومي لكل منصة — يحميك من الحظر', 3000);
    await s.show('#jobList .job');
    await s.say('هنا تيك توك نجح… وإنستغرام فشل ❌', 2600);
    await s.show('#jobList .ferr');
    await s.say('تشوف وين فشل بالضبط ورمز الخطأ والرسالة', 3000);
    await s.say('«أعد … بس» يعيد المنصة الفاشلة بدون ما يكرر الناجحة', 2400);
    await s.tap('#jobList .prow [data-retry]', { wait: 1500 });
    await s.tap('#askOk', { scroll: false, wait: 5000 });
    await s.show('#jobList .job');
    await s.say('وبتبويب «سجل التدقيق» كل عملية محفوظة', 1800);
    await s.tap('#activitySeg button[data-v=audit]', { wait: 1000 });
    await s.tap('#verifyBtn', { wait: 1200 });
    await s.show('#verifyResult');
    await s.say('وزر التحقق يثبت إن ما أحد عدّل السجل 🔒', 3400);
  },

  async drafts(page, s) {
    await page.locator('#fileInput').setInputFiles(vid('good_vertical.mp4'));
    await sleep(4000);
    await s.type('#caption', 'فكرة فيديو أكمّلها بعدين', 45);
    await s.say('ما خلصت؟ احفظه مسودة 💾', 1600);
    await s.tap('#saveDraftBtn', { wait: 1600 });
    await s.say('تنحفظ على جهازك ويا الفيديو والكابشن والاختيارات', 2600);
    await s.tap('.tabbar [data-tab=drafts]', { scroll: false, wait: 1200 });
    await s.say('من تبويب المسودات تشوف كل مسوداتك', 2200);
    await s.tap('#draftList [data-load]', { wait: 4500 });
    await s.show('#caption');
    await s.say('ورجعت كل شي مثل ما تركته ✓', 3200);
  },

  async settings(page, s) {
    await s.tap('.tabbar [data-tab=settings]', { scroll: false, wait: 1200 });
    await s.say('الإعدادات ⚙️', 1500);
    await s.say('زر «إيقاف كل النشر»: طوارئ — يوقف أي نشر فوراً', 2000);
    await s.tap('#killSwitch', { wait: 1800 });
    await s.say('لاحظ شارة «النشر موقوف» فوق', 2400);
    await s.tap('#killSwitch', { wait: 1200 });
    await s.show('#prefChimes');
    await s.say('النغمات: صوت للنجاح والتحذير والفشل 🔔', 2800);
    await s.show('#prefSilDb');
    await s.say('وتضبط حساسية كشف السكوت وأقل مدة له', 3000);
    await s.show('#platformModes');
    await s.say('وضع كل منصة وحدها اليومي', 2800);
    await s.show('#logoutAllBtn');
    await s.say('وتگدر تطلع من كل الأجهزة بضغطة وحدة', 2000);
    await s.tap('#logoutAllBtn', { wait: 1500 });
    await s.tap('#askCancel', { scroll: false, wait: 800 });
    await s.say('خصوصيتك أولاً 🔐', 2400);
  },
};

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const only = process.argv.slice(2);
  const browser = await chromium.launch();
  const base = {
    viewport: { width: VW, height: VH }, deviceScaleFactor: 1, hasTouch: true, locale: 'ar-IQ',
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  };
  // Seed storage (passcode set, prefs) once.
  let storage;
  {
    const ctx = await browser.newContext(base);
    const p = await ctx.newPage();
    await p.goto(URL_);
    await p.evaluate(() => localStorage.setItem('vp.prefs', JSON.stringify({ chimes: false, autoAudio: true, silenceDb: -48, minSilence: 3 })));
    await p.reload();
    await login(p);
    storage = await ctx.storageState();
    await ctx.close();
  }
  for (const [id, fn] of Object.entries(SCENES)) {
    if (only.length && !only.includes(id)) continue;
    const fresh = id === 'login';
    const ctx = await browser.newContext({ ...base, storageState: fresh ? undefined : storage, recordVideo: { dir: TMP, size: { width: VW, height: VH } } });
    const page = await ctx.newPage();
    const t0 = Date.now();
    const errs = [];
    page.on('pageerror', (e) => errs.push(e.message));
    await page.goto(URL_);
    if (!fresh) await login(page);
    await page.evaluate(OVERLAY);
    if (id === 'activity') { await page.evaluate(() => window.__rec.say('')); }
    let start = (Date.now() - t0) / 1000;
    // pre-roll setup inside scenes is hidden by trimming at the first caption
    const s = scene(page);
    const say0 = s.say;
    let first = true;
    s.say = async (...a) => { if (first) { first = false; start = (Date.now() - t0) / 1000; } return say0(...a); };
    await fn(page, s);
    await s.hide();
    await sleep(600);
    const end = (Date.now() - t0) / 1000;
    const video = page.video();
    await ctx.close();
    const src = await video.path();
    const dst = path.join(OUT, id + '.mp4');
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-ss', String(Math.max(0, start - 0.3)), '-to', String(end), '-i', src,
      '-vf', 'scale=390:-2,fps=24', '-c:v', 'libx264', '-preset', 'slow', '-crf', '23', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an', dst]);
    console.log(id, (end - start).toFixed(1) + 's', (fs.statSync(dst).size / 1024).toFixed(0) + ' KB', errs.length ? 'ERRORS ' + errs.join(' | ') : '');
  }
  await browser.close();
  fs.rmSync(TMP, { recursive: true, force: true });
})();
