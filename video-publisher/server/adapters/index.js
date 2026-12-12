import * as simulate from './simulate.js';
import * as webhook from './webhook.js';
import * as tiktok from './tiktok.js';
import * as youtube from './youtube.js';
import * as instagram from './instagram.js';
export { PublishError } from './errors.js';

const DIRECT = { tiktok, youtube, youtube_shorts: youtube, instagram };

export function adapterFor(pid, mode) {
  if (mode === 'simulate') return simulate;
  if (mode === 'webhook') return webhook;
  if (mode === 'direct' && DIRECT[pid]) return DIRECT[pid];
  return null;
}
