// Sua lan cuoi 01/12/2026 (gio VN): GĐ6b — BAN CHINH chi Rust: bo nho dem lon tdm-big-v2 (chi goi bo tinh), XOA tdm-big-v1 cu (Pyodide + numpy/scipy ~35 MB);
// khong dong vao /py/ (tdmp-*) va /beta/ (tdmb-*). Dang nhap da ghi nho + bang lieu da luu nam o IndexedDB -> khong bi xoa.
// sw.js -- Service Worker: luu san giao dien + goi bo tinh de mo nhanh va dung duoc khi mat mang.
// * Giao dien + manifest bo tinh: lay MANG TRUOC (luon nhan ban moi nhat), mat mang -> dung ban da luu.
// * Goi bo tinh (engine-<phien ban>.bin, ks-<ma>.wasm): lay BO NHO TRUOC.
// 20261201-9ce9d3f5-9ab96a duoc tools/pwa_build.py thay bang ma phien ban -> moi lan dang ban moi, cache cu duoc don.
const BUILD = '20261201-9ce9d3f5-9ab96a';
const SHELL = 'tdm-shell-' + BUILD;
const BIG = 'tdm-big-v2';
self.addEventListener('install', (e) => { self.skipWaiting(); });
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys())
      if ((k.startsWith('tdm-shell-') && k !== SHELL) || (k.startsWith('tdm-big-') && k !== BIG)) await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;     // Supabase, ... -> khong can thiep
  const scope = new URL(self.registration.scope).pathname;                      // GĐ6b: /py/ va /beta/ co service worker rieng
  if (url.pathname.startsWith(scope + 'py/') || url.pathname.startsWith(scope + 'beta/')) return;
  const big = /\/engine\/(engine-[^/]+\.bin|ks-[^/]+\.(zip|wasm))$/.test(url.pathname);
  if (big) {
    e.respondWith((async () => {
      const c = await caches.open(BIG);
      const hit = await c.match(e.request);
      if (hit) return hit;
      const r = await fetch(e.request);
      if (r.ok) {
        if (url.pathname.includes('/engine/')) {            // chi giu goi bo tinh moi nhat
          const pre = url.pathname.includes('/engine/ks-') ? '/engine/ks-' : '/engine/engine-';
          for (const k of await c.keys()) if (k.url.includes(pre)) await c.delete(k);
        }
        c.put(e.request, r.clone());
      }
      return r;
    })());
    return;
  }
  e.respondWith((async () => {
    const c = await caches.open(SHELL);
    try {
      const r = await fetch(e.request, { cache: 'no-cache' });
      if (r.ok) c.put(e.request, r.clone());
      return r;
    } catch (err) {
      const hit = await c.match(e.request, { ignoreSearch: true });
      if (hit) return hit;
      throw err;
    }
  })());
});
