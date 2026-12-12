// Local drafts in IndexedDB (stays on this device; the video Blob never leaves it until you publish).
const DB = 'vp-drafts', STORE = 'drafts';
function open() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function tx(mode, fn) {
  const db = await open();
  return new Promise((res, rej) => {
    const t = db.transaction(STORE, mode);
    const out = fn(t.objectStore(STORE));
    t.oncomplete = () => res(out && out.result !== undefined ? out.result : out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error('Storage quota exceeded?'));
  });
}
export const saveDraft = (d) => tx('readwrite', (s) => s.put(d));
export const deleteDraft = (id) => tx('readwrite', (s) => s.delete(id));
export const listDrafts = () => tx('readonly', (s) => s.getAll()).then((a) => (a || []).sort((x, y) => y.savedAt - x.savedAt));
