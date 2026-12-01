// Sua lan cuoi 01/12/2026 (gio VN): GĐ6b — BAN CHINH dung bo tinh Rust (WebAssembly), KHONG con Python/Pyodide (truoc la beta GĐ6a).
// Ban Python cu giu o /py/ (pwa/py/worker.js) lam du phong.
// Lich su: GĐ1 Tab 4 Vancomycin; GĐ2 «Nhap nhieu lieu» (cl_plan); GĐ3 Tab 1 Aminoglycosid; GĐ4 4 mo hinh tucuxi.* + ca mau Vancomycin;
// GĐ5 «Tinh lieu khang sinh» (truoc dang nhap: tdm_ks.wasm chi co phan KS; sau dang nhap: tdm_engine.wasm day du);
// GĐ6a: goi bo tinh (da giai ma trong app.js bang WebCrypto) = dung 1 file WASM -> nap thang, khong giai nen, khong Pyodide.
// Tac gia: Duoc si Thien Phan Tai (thienphankh28@gmail.com).
// Giao dien (app.js) gui {id, cmd, ...} -> worker tra {id, ok, result | error} (giu nguyen giao tiep cua ban Python).
'use strict';
let rs = null;                 // ham goi: rs(fn, reqText) -> chuoi JSON
let rsFull = false;            // true = bo tinh day du (sau dang nhap); false = chi tinh lieu KS (tdm_ks.wasm)

function rustHttp(req) {       // XMLHttpRequest DONG BO (chi duoc phep trong Worker) -- giong lop Http.kt cua Android
  const x = new XMLHttpRequest();
  x.open(req.method, req.url, false);
  for (const k in req.headers) x.setRequestHeader(k, req.headers[k]);
  try { x.send(req.body == null ? null : req.body); } catch (e) { return { status: 0, text: 'mất kết nối mạng' }; }
  return { status: x.status, text: String(x.responseText) };
}
function loadRust(bytes, setup, full) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (!(b.length > 8 && b[0] === 0 && b[1] === 0x61 && b[2] === 0x73 && b[3] === 0x6d))   // "\0asm"
    throw new Error('Gói bộ tính không đúng định dạng (cần bản Rust/WebAssembly) — hãy tải lại trang.');
  const enc = new TextEncoder(), dec = new TextDecoder();
  let inst = null, last = new Uint8Array(0);
  const env = {
    host_now_ms: () => Date.now() - new Date().getTimezoneOffset() * 60000,   // gio dia phuong
    host_utc_ms: () => Date.now(),                                           // saved_at (UTC)
    host_http: (p, n) => {
      const req = JSON.parse(dec.decode(new Uint8Array(inst.exports.memory.buffer, p, n)));
      let res; try { res = rustHttp(req); } catch (e) { res = { status: 0, text: 'mất kết nối mạng' }; }
      last = enc.encode(JSON.stringify(res)); return last.length;
    },
    host_http_take: (p) => { new Uint8Array(inst.exports.memory.buffer, p, last.length).set(last); },
  };
  inst = new WebAssembly.Instance(new WebAssembly.Module(b), { env });
  const put = (s) => { const x = enc.encode(s); const p = inst.exports.mem_alloc(x.length); new Uint8Array(inst.exports.memory.buffer, p, x.length).set(x); return [p, x.length]; };
  const call = (fn, req) => {
    const [fp, fl] = put(fn), [rp, rl] = put(req);
    const n = inst.exports.engine_call(fp, fl, rp, rl);
    const out = dec.decode(new Uint8Array(inst.exports.memory.buffer, inst.exports.out_ptr(), n).slice());
    inst.exports.mem_free(fp, fl); inst.exports.mem_free(rp, rl);
    return out;
  };
  call('db_setup', JSON.stringify(setup));
  rs = call; rsFull = full;
}

async function handle(msg) {
  switch (msg.cmd) {
    case 'init':               // ban Python khoi dong Pyodide o day; ban Rust khong can gi
      return { python: null, engine: 'rust' };
    case 'engine':             // sau dang nhap: bo tinh day du
      loadRust(msg.zip, { url: msg.url, key: msg.key, token: msg.token || '', user: msg.user || null, pw: msg.pw || null,
        role: msg.role || '', remember: msg.remember || null }, true);
      return { installed: true, rust: true };
    case 'ks_engine':          // chua dang nhap: chi tinh lieu KS (goi cong khai) -- khong ma phien
      loadRust(msg.zip, { url: msg.url, key: msg.key, token: '', user: null, pw: null, role: '', remember: null }, false);
      return { installed: true, rust: true };
    case 'heavy':              // ban Python nap numpy/scipy; ban Rust khong can
      return { heavy: true };
    case 'call': {
      if (!rs) throw new Error('Bộ tính chưa được cài — hãy tải lại trang.');
      if (!rsFull && !msg.fn.startsWith('ks_')) throw new Error('Chức năng này cần đăng nhập.');
      return JSON.parse(rs(msg.fn, msg.req || '{}'));
    }
    case 'logout':
      try { if (rs) rs('db_logout', '{}'); } catch (e) { /* bo qua */ }
      return { ok: true };
    default:
      throw new Error('Lệnh không hợp lệ: ' + msg.cmd);
  }
}

self.onmessage = async (e) => {
  const msg = e.data;
  try {
    const result = await handle(msg);
    postMessage({ id: msg.id, ok: true, result });
  } catch (err) {
    postMessage({ id: msg.id, ok: false, error: String(err && err.message || err).slice(-1500) });
  }
};
