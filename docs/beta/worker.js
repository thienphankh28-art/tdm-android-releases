// Sua lan cuoi 01/12/2026 (gio VN): BAN THU (BETA) — bo tinh Rust (tdm_engine.wasm, nam trong goi bo tinh da ma hoa).
// GĐ1: Tab 4 Vancomycin (tru 4 mo hinh tucuxi.*) chay bang Rust, KHONG can numpy/scipy; phan con lai van chay Python (Pyodide).
// GĐ2 (30/11/2026): «Nhap nhieu lieu» (cl_plan) chay bang Rust.
// GĐ4 (30/11/2026): 4 mo hinh tucuxi.* + ca mau Vancomycin chay Rust — Tab 1 va Tab 4 khong con dung Python (chi con Tinh lieu KS).
// GĐ3 (30/11/2026): Tab 1 Aminoglycosid (Sawchuk–Zaske + Bayesian 9 mo hinh, luu/tra cuu Cloud) chay bang Rust — Tab 1 khong con can numpy/scipy.
// GĐ5 (01/12/2026): «Tinh lieu khang sinh» (ks_*) chay bang Rust — truoc dang nhap dung tdm_ks.wasm (chi KS, trong goi KS cong khai),
//   sau dang nhap dung tdm_engine.wasm day du. Python (Pyodide) chi con dung de giai nen goi bo tinh.
// Ban chinh (pwa/web/worker.js) khong doi. Tac gia: Duoc si Thien Phan Tai (thienphankh28@gmail.com).
// worker.js -- Bo tinh Python cua app (cung cac file voi app Android) chay trong Web Worker bang Pyodide.
// Giao dien (app.js) gui {id, cmd, ...} -> worker tra {id, ok, result | error}. Python chay o day nen man hinh khong bi dung.
// Pyodide 0.27.7 = Python 3.12 -> goi .pyc phai bien dich bang Python 3.12 (tools/pwa_build.py kiem tra).
'use strict';
const PYODIDE_VERSION = '0.27.7';
let py = null;              // doi tuong Pyodide
let heavyLoaded = false;    // numpy + scipy da nap chua (chi can cho Tab 1 / Tab 4)
let progress = (m) => postMessage({ progress: m });

async function loadRuntime(base) {
  if (py) return;
  progress('Đang khởi động Python…');
  importScripts(base + '../pyodide/pyodide.js');
  py = await loadPyodide({ indexURL: base + '../pyodide/' });
}

async function loadHeavy() {
  if (heavyLoaded) return;
  progress('Đang nạp numpy + scipy (lần đầu tải khoảng 18 MB)…');
  await py.loadPackage(['numpy', 'scipy']);
  heavyLoaded = true;
}

// Cai goi bo tinh (zip da giai ma) vao /engine
function installEngine(zipBytes) {
  py.FS.writeFile('/tmp/engine.zip', zipBytes);
  py.runPython(`
import sys, zipfile, shutil, os, importlib
if os.path.isdir('/engine'):
    shutil.rmtree('/engine')
os.makedirs('/engine')
zipfile.ZipFile('/tmp/engine.zip').extractall('/engine')
os.remove('/tmp/engine.zip')
for m in [k for k in list(sys.modules) if k.split('.')[0] in ('mobile_api', 'mobile_db', 'mobile_vanco', 'mobile_lieu_ks',
          'ks_engine', 'lieu_ks_rules', 'xl_runtime', 'pk_calculations', 'amg_bayesian_calculations', 'vanco_calculations',
          'tucuxi_engine', 'pwa_glue')]:
    del sys.modules[m]
if '/engine' not in sys.path:
    sys.path.insert(0, '/engine')
importlib.invalidate_caches()
`);
}

// Lop "transport" cho mobile_db.py: XMLHttpRequest DONG BO (chi duoc phep trong Worker) -- giong lop Http.kt cua Android.
const GLUE = `
import json, sys
import mobile_db
from js import XMLHttpRequest

def _transport(method, url, headers, body):
    x = XMLHttpRequest.new()
    x.open(method, url, False)
    for k, v in headers.items():
        x.setRequestHeader(k, v)
    try:
        x.send(body)
    except Exception:
        return 0, "mất kết nối mạng"
    return int(x.status), str(x.responseText)

def pwa_setup(url, key, token, user, pw, role, remember=None):
    mobile_db.configure(url, key, _transport)
    mobile_db._SESSION.update(token=token, u=user, p=pw, gateway=bool(token), role=role or "", remember=remember or None)

def pwa_logout():
    mobile_db.logout()

def pwa_call(fn, req):
    # Giong Py.kt: ham "v_" / run_vanco_demo -> mobile_vanco; "ks_" -> mobile_lieu_ks; con lai -> mobile_api
    if fn.startswith("v_") or fn == "run_vanco_demo":
        import mobile_vanco as m
    elif fn.startswith("ks_"):
        import mobile_lieu_ks as m
    elif fn.startswith("cl_"):
        import mobile_chuoi_lieu as m
    else:
        import mobile_api as m
    f = getattr(m, fn)
    return f() if fn in ("run_demo_case", "run_vanco_demo") else f(req)
`;


// ------------------------------------------------------------------ BETA: bo tinh Rust (WebAssembly)
let rs = null;                 // ham goi: rs(fn, reqText) -> chuoi JSON
let rsFull = false;            // GĐ5: true = bo tinh day du (sau dang nhap); false = chi tinh lieu KS (tdm_ks.wasm)
function rustHttp(req) {       // giong _transport cua GLUE: XMLHttpRequest DONG BO
  const x = new XMLHttpRequest();
  x.open(req.method, req.url, false);
  for (const k in req.headers) x.setRequestHeader(k, req.headers[k]);
  try { x.send(req.body == null ? null : req.body); } catch (e) { return { status: 0, text: 'mất kết nối mạng' }; }
  return { status: x.status, text: String(x.responseText) };
}
function loadRust(bytes, setup) {
  const enc = new TextEncoder(), dec = new TextDecoder();
  let inst = null, last = new Uint8Array(0);
  const env = {
    host_now_ms: () => Date.now() - new Date().getTimezoneOffset() * 60000,
    host_utc_ms: () => Date.now(),                                   // GĐ3: saved_at (UTC) khi luu Sawchuk–Zaske
    host_http: (p, n) => {
      const req = JSON.parse(dec.decode(new Uint8Array(inst.exports.memory.buffer, p, n)));
      let res; try { res = rustHttp(req); } catch (e) { res = { status: 0, text: 'mất kết nối mạng' }; }
      last = enc.encode(JSON.stringify(res)); return last.length;
    },
    host_http_take: (p) => { new Uint8Array(inst.exports.memory.buffer, p, last.length).set(last); },
  };
  inst = new WebAssembly.Instance(new WebAssembly.Module(bytes), { env });
  const put = (s) => { const b = enc.encode(s); const p = inst.exports.mem_alloc(b.length); new Uint8Array(inst.exports.memory.buffer, p, b.length).set(b); return [p, b.length]; };
  rs = (fn, req) => {
    const [fp, fl] = put(fn), [rp, rl] = put(req);
    const n = inst.exports.engine_call(fp, fl, rp, rl);
    const out = dec.decode(new Uint8Array(inst.exports.memory.buffer, inst.exports.out_ptr(), n).slice());
    inst.exports.mem_free(fp, fl); inst.exports.mem_free(rp, rl);
    return out;
  };
  rs('db_setup', JSON.stringify(setup));
}
function installRust(setup, file) {
  rs = null; rsFull = false;
  try {
    const p = '/engine/' + (file || 'tdm_engine.wasm');
    if (py.FS.analyzePath(p).exists) { loadRust(py.FS.readFile(p), setup); rsFull = !file; }
  } catch (e) { rs = null; rsFull = false; }       // khong nap duoc -> moi ham chay Python nhu ban chinh
}
const TAB1_RUST = new Set(['meta', 'sz_population', 'sz_check', 'sz_calc', 'sz_newdose', 'sz_save3', 'sz_save', 'sz_save4',
  'bayes_models', 'bayes_solve', 'bayes_newdose', 'bayes_save', 'bayes_history', 'lookup', 'run_demo_case']);
// Chon bo tinh (giong hybrid.py / hybrid_api.py dung khi kiem thu)
function engineFor(fn, reqText) {
  if (!rs) return 'py';
  if (fn.startsWith('ks_')) return 'rust';                              // GĐ5: Tinh lieu khang sinh (ca truoc va sau dang nhap)
  if (!rsFull) return 'py';
  if (fn.startsWith('v_') || fn === 'run_vanco_demo') return 'rust';   // GĐ4: Tab 4 tron ven (ke ca 4 mo hinh tucuxi.*)
  if (fn === 'cl_plan') return 'rust';                                  // GĐ2: nhap nhieu lieu (Tab 1 + Tab 4)
  if (TAB1_RUST.has(fn)) return 'rust';                                // GĐ3: Tab 1 Aminoglycosid (Sawchuk–Zaske + Bayesian 9 mo hinh)
  return 'py';
}

async function handle(msg) {
  switch (msg.cmd) {
    case 'init':
      await loadRuntime(msg.base);
      return { python: py.runPython('import sys; sys.version.split()[0]') };
    case 'engine':
      installEngine(msg.zip);
      py.runPython(GLUE);
      py.globals.get('pwa_setup')(msg.url, msg.key, msg.token, msg.user, msg.pw, msg.role, msg.remember || null);
      installRust({ url: msg.url, key: msg.key, token: msg.token || '', user: msg.user || null, pw: msg.pw || null, role: msg.role || '', remember: msg.remember || null });
      return { installed: true, rust: !!rs };
    case 'ks_engine':          // v0.12.0: goi tinh lieu KS (chua dang nhap) -- khong ma phien
      installEngine(msg.zip);
      py.runPython(GLUE);
      py.globals.get('pwa_setup')(msg.url, msg.key, null, null, null, '');
      installRust({ url: msg.url, key: msg.key, token: '', user: null, pw: null, role: '', remember: null }, 'tdm_ks.wasm');   // GĐ5
      return { installed: true, rust: !!rs };
    case 'heavy':
      await loadHeavy();
      return { heavy: true };
    case 'call': {
      if (engineFor(msg.fn, msg.req) === 'rust') return JSON.parse(rs(msg.fn, msg.req || '{}'));    // BETA: Rust, khong can numpy/scipy
      // Tab 1 / Tab 4 (mobile_api, mobile_vanco) can numpy + scipy; Tinh lieu KS thi khong
      if (!msg.fn.startsWith('ks_') && !msg.fn.startsWith('cl_')) await loadHeavy();
      const out = py.globals.get('pwa_call')(msg.fn, msg.req || '{}');
      return JSON.parse(String(out));
    }
    case 'logout':
      try { py.globals.get('pwa_logout')(); } catch (e) { /* bo qua */ }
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
