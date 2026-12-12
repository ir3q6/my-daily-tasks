// Builds a single self-contained HTML demo (no server): the real UI + demo/mock-api.js.
// Usage: node demo/build.mjs   → demo/dist/video-publisher-demo.html
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pub = path.join(root, 'public');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-demo-'));
fs.cpSync(path.join(pub, 'js'), tmp, { recursive: true });
fs.copyFileSync(path.join(root, 'demo', 'mock-api.js'), path.join(tmp, 'api.js'));
const out = path.join(tmp, 'bundle.js');
execFileSync('npx', ['-y', 'esbuild@0.24.0', path.join(tmp, 'app.js'), '--bundle', '--format=iife', '--target=safari15', '--minify', `--outfile=${out}`], { stdio: 'inherit' });

const icon = 'data:image/png;base64,' + fs.readFileSync(path.join(pub, 'icons', 'icon-192.png')).toString('base64');
const css = fs.readFileSync(path.join(pub, 'css', 'app.css'), 'utf8');
const js = fs.readFileSync(out, 'utf8').replace(/<\/script/gi, '<\\/script');
let html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
const swap = (a, b) => {
  if (!html.includes(a)) throw new Error('missing: ' + a);
  html = html.replace(a, b);
};
swap('<title>Video Publisher</title>', '<title>Video Publisher</title>\n<meta name="claude:search" content="A private, phone-first video publishing console. Pick a pre-edited video to get an instant pre-flight report on resolution, aspect ratio, codec, audio silence and safe zones for TikTok, Instagram Reels and YouTube, then run a simulated multi-platform publish with confirmations, duplicate guards and a per-platform activity log with retry. Also known as a social media scheduler or upload checker.">');
swap('<link rel="manifest" href="/manifest.webmanifest">\n', '');
swap('<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">\n', '');
swap('<link rel="icon" href="/icons/icon-192.png">\n', '');
swap('<link rel="stylesheet" href="/css/app.css">', `<style>\n${css}\n</style>`);
swap('<script type="module" src="/js/app.js"></script>\n', '');
swap('src="/icons/icon-192.png"', `src="${icon}"`);
swap('</body>', `<script>\n${js}\n</script>\n</body>`);
const dist = path.join(root, 'demo', 'dist');
fs.mkdirSync(dist, { recursive: true });
fs.writeFileSync(path.join(dist, 'video-publisher-demo.html'), html);
fs.rmSync(tmp, { recursive: true, force: true });
console.log('Wrote demo/dist/video-publisher-demo.html', (html.length / 1024).toFixed(0) + ' KB');
