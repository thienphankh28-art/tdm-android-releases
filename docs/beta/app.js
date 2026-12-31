// app.js -- Ban iPhone (PWA) cua app TDM. Giao dien chuyen tu app Android (MainActivity.kt, SzSteps.kt, BayesSteps.kt,
// VancoSteps.kt, KsSteps.kt); MOI phep tinh / kiem tra / thong bao / luu Cloud do CUNG bo tinh Python cua app lam
// (chay trong worker.js bang Pyodide). File nay chi lo giao dien, dang nhap, tai + giai ma bo tinh.
'use strict';

const CFG = window.TDM_CONFIG || {};
const BASE = new URL('./', location.href).href;

// ================================================================== cau noi toi Python (worker)
const worker = new Worker(BASE + 'worker.js');
let msgId = 0;
const pending = new Map();
let progressCb = null;
worker.onmessage = (e) => {
  const d = e.data;
  if (d.progress) { if (progressCb) progressCb(d.progress); return; }
  const p = pending.get(d.id);
  if (!p) return;
  pending.delete(d.id);
  d.ok ? p.resolve(d.result) : p.reject(new Error(d.error));
};
function callWorker(cmd, data = {}, transfer = []) {
  return new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, cmd, ...data }, transfer);
  });
}
let runtimeReady = null;
function ensureRuntime() {
  if (!runtimeReady) {
    runtimeReady = callWorker('init', { base: BASE });
    runtimeReady.then(() => { if (!busyCount) setBusyText(''); }, () => { runtimeReady = null; if (!busyCount) setBusyText(''); });
  }
  return runtimeReady;
}

// ================================================================== Supabase (chi dung truc tiep cho dang nhap + khoa bo tinh)
async function rpc(fn, body) {
  const r = await fetch(`${CFG.url}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: CFG.key, Authorization: `Bearer ${CFG.key}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) {
    let m = text;
    try { m = JSON.parse(text).message || text; } catch (e) { /* giu nguyen */ }
    throw new Error(`Lỗi Cloud (${r.status}): ${m}`);
  }
  return text ? JSON.parse(text) : null;
}

// ================================================================== luu tru tren may (IndexedDB) + MA HOA (Web Crypto)
// Khoa AES-GCM tao 1 lan, dat che do KHONG XUAT RA DUOC (extractable = false), luu trong IndexedDB cua trang:
// chi trang nay tren chinh trinh duyet nay giai ma duoc ban sao bang lieu (giong KsCache.kt dung Android Keystore).
const IDB = {
  db: null,
  open() {
    if (this.db) return Promise.resolve(this.db);
    return new Promise((res, rej) => {
      const r = indexedDB.open('tdm-pwa', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => { this.db = r.result; res(this.db); };
      r.onerror = () => rej(r.error);
    });
  },
  async get(k) {
    const db = await this.open();
    return new Promise((res, rej) => { const q = db.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
  },
  async set(k, v) {
    const db = await this.open();
    return new Promise((res, rej) => { const t = db.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = () => res(); t.onerror = () => rej(t.error); });
  },
  async del(k) {
    const db = await this.open();
    return new Promise((res) => { const t = db.transaction('kv', 'readwrite'); t.objectStore('kv').delete(k); t.oncomplete = () => res(); t.onerror = () => res(); });
  },
};
const Secure = {
  async key() {
    let k = await IDB.get('aes_key');
    if (!k) {
      k = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      await IDB.set('aes_key', k);
    }
    return k;
  },
  async save(name, text) {
    try {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await this.key(), new TextEncoder().encode(text));
      await IDB.set(name, { iv, ct });
    } catch (e) { /* luu that bai -> lan sau tai lai tu may chu */ }
  },
  async del(name) { try { await IDB.del(name); } catch (e) { /* bo qua */ } },
  async load(name) {
    try {
      const v = await IDB.get(name);
      if (!v) return null;
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: v.iv }, await this.key(), v.ct);
      return new TextDecoder().decode(pt);
    } catch (e) { await IDB.del(name); return null; }
  },
};

// ================================================================== tai + giai ma bo tinh
const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const hex = (buf) => Array.from(new Uint8Array(buf)).map((x) => x.toString(16).padStart(2, '0')).join('');
let engineInfo = null;

async function loadEngine(session) {
  setBusyText('Đang tải bộ tính…');
  const man = await (await fetch(BASE + 'engine/manifest.json', { cache: 'no-cache' })).json();
  const binP = fetch(BASE + 'engine/' + man.file).then((r) => { if (!r.ok) throw new Error('Không tải được gói bộ tính'); return r.arrayBuffer(); });
  const jwkText = await rpc('amg_engine_get_key', { p_token: session.token });
  if (!jwkText) throw new Error('Máy chủ chưa có khóa bộ tính (chưa chạy file SQL E1).');
  const priv = await crypto.subtle.importKey('jwk', JSON.parse(jwkText), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['decrypt']);
  const raw = await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, priv, b64(man.key));
  const aes = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
  const zip = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64(man.iv) }, aes, await binP);
  if (hex(await crypto.subtle.digest('SHA-256', zip)) !== man.sha256) throw new Error('Gói bộ tính bị lỗi (sai mã kiểm tra).');
  await ensureRuntime();
  setBusyText('Đang cài bộ tính…');
  await callWorker('engine', { zip: new Uint8Array(zip), url: CFG.url, key: CFG.key, token: session.token,
    user: session.user, pw: session.pw, role: session.role, remember: session.remember || null }, []);
  engineInfo = man;
}

// v0.12.0: goi tinh lieu khang sinh (khong ma hoa) cho nguoi CHUA dang nhap. Da dang nhap -> bo tinh day du da co san.
let ksEngineReady = null;
function loadKsEngine() {
  if (engineInfo) return Promise.resolve();
  if (!ksEngineReady) {
    ksEngineReady = (async () => {
      setBusyText('Đang tải bộ tính liều kháng sinh…');
      const man = await (await fetch(BASE + 'engine/manifest.json', { cache: 'no-cache' })).json();
      if (!man.ks) throw new Error('Bản này chưa có gói tính liều không cần đăng nhập.');
      const r = await fetch(BASE + 'engine/' + man.ks.file);
      if (!r.ok) throw new Error('Không tải được gói tính liều');
      const zip = await r.arrayBuffer();
      if (hex(await crypto.subtle.digest('SHA-256', zip)) !== man.ks.sha256) throw new Error('Gói tính liều bị lỗi (sai mã kiểm tra).');
      await ensureRuntime();
      await callWorker('ks_engine', { zip: new Uint8Array(zip), url: CFG.url, key: CFG.key }, []);
    })();
    ksEngineReady.catch(() => { ksEngineReady = null; });
  }
  return ksEngineReady;
}
function goHome() { if (App.user) showHome(); else showLogin(); }
// v0.21.0: vai trò admin (4 mô hình tucuxi.* chỉ hiện với admin — giống bản máy tính 10/11/2026)
function isAdmin() { return !!App.user && (App.user.role || '').trim().toLowerCase() === 'admin'; }

// ================================================================== khung man hinh
const $ = (id) => document.getElementById(id);
let busyCount = 0;
function busy(on) {
  busyCount = Math.max(0, busyCount + (on ? 1 : -1));
  const b = busyCount > 0;
  $('spin').style.display = b ? '' : 'none';
  $('back').disabled = b; $('next').disabled = b;
  if (!b) setBusyText('');
}
function setBusyText(s) { const t = $('busytext'); t.textContent = s || ''; t.style.display = s ? '' : 'none'; }
progressCb = (m) => setBusyText(m);

/** Goi bo tinh Python (giong a.py(...) cua app Android). */
function py(fn, req, done) {
  busy(true);
  callWorker('call', { fn, req: JSON.stringify(req || {}) })
    .then((r) => { busy(false); done(r); })
    .catch((e) => { busy(false); done({ ok: false, level: 'error', message: '❌ Lỗi gọi bộ tính: ' + e.message }); });
}

const App = {
  user: null, meta: null, vmeta: null, st: null, vs: null, ks: null,
  module: 'amg', steps: [], stepIdx: -2, amgStarted: false, vancoStarted: false,
};

function page(title, sub, showNav) {
  $('title').textContent = title; $('sub').textContent = sub;
  const body = $('body');
  body.innerHTML = '';
  $('nav').style.display = showNav ? '' : 'none'; $('next').style.display = '';   // v0.31.0: trang danh sách ca ẩn nút «Tiếp»
  window.scrollTo(0, 0);
  return body;
}
function scrollToBottom() { setTimeout(() => window.scrollTo(0, document.body.scrollHeight), 50); }

// ================================================================== dang nhap
// AppInfo (tác giả, chức danh, email bản quyền, miễn trừ trách nhiệm): xem appinfo.js — nạp trước app.js.

// v0.17.0: ghi nho dang nhap tren may (SQL C4). KHONG luu mat khau: chi luu "ma ghi nho" ma hoa AES-GCM (Secure).
let loginNotice = '';
const deviceName = () => {
  const ua = navigator.userAgent || '';
  const m = ua.match(/\(([^;)]+)/);
  return ((/iPhone|iPad/.test(ua) ? 'iPhone/iPad' : (m ? m[1] : 'Trình duyệt')) + ' — web').slice(0, 100);
};
async function tryResume() {
  const tok = await Secure.load('remember');
  if (!tok) { showLogin(); return; }
  page('TDM Aminoglycosid', 'Đang đăng nhập tự động…', false);
  busy(true);
  ensureRuntime().catch(() => {});
  try {
    const rows = await rpc('amg_remember_resume', { p_remember: tok, p_rotate: true });
    const row = Array.isArray(rows) ? rows[0] : rows;
    if (!row || !row.token) {
      await Secure.del('remember');
      busy(false); loginNotice = 'ℹ️ Phiên ghi nhớ đã hết hạn hoặc bị thu hồi — vui lòng đăng nhập lại.'; showLogin(); return;
    }
    await Secure.save('remember', row.remember_token);
    const session = { token: row.token, user: row.username, pw: null, role: row.role || '', remember: row.remember_token };
    await loadEngine(session);
    App.user = { username: row.username, fullname: row.fullname || row.username, role: row.role || '' };
    App.remembered = true;
    busy(false);
    showHome();
  } catch (e) {
    busy(false);
    if (/PGRST202|Could not find the function/.test(e.message)) await Secure.del('remember');
    const offline = !navigator.onLine || /Failed to fetch|NetworkError|Load failed/i.test(e.message);
    loginNotice = offline ? '❌ Không kết nối được máy chủ để đăng nhập tự động — kiểm tra mạng.' : '❌ ' + e.message;
    showLogin();
  }
}

function showLogin() {
  App.stepIdx = -2;
  const body = page('TDM Aminoglycosid', 'Tính liều kháng sinh · Đăng nhập để làm TDM', false);
  // v0.12.0: tinh lieu + chuc nang than KHONG can dang nhap
  const k = ui.card(body, 12);
  ui.header(k, '🧪 Tính liều kháng sinh');
  ui.hint(k, 'Chức năng thận (Cockcroft–Gault / Schwartz) và chế độ liều kháng sinh, cách pha truyền. Không cần đăng nhập, không lưu dữ liệu.');
  const kst = ui.status(k);
  ui.button(k, 'Mở tính liều kháng sinh', Col.greenBtn, 10, () => {
    busy(true);
    loadKsEngine().then(() => { busy(false); App.module = 'ks'; startWizard(); })
      .catch((e) => {
        busy(false);
        const offline = !navigator.onLine || /Failed to fetch|NetworkError|Load failed/i.test(e.message);
        ui.setStatus(kst, offline ? '❌ Chưa tải được bộ tính — cần có mạng ở lần mở đầu tiên.' : '❌ ' + e.message, 'error');
      });
  });
  const c = ui.card(body, 16);
  ui.header(c, '🔐 Đăng nhập');
  ui.hint(c, 'Đăng nhập để làm TDM (Aminoglycosid, Vancomycin) hoặc quản lý bảng liều (admin).');
  let u = localStorage.getItem('tdm_user') || '';
  let p = '';
  ui.field(c, 'Tên đăng nhập', u, (v) => { u = v; }, { numeric: false, autocomplete: 'username' });
  const pw = ui.field(c, 'Mật khẩu', '', (v) => { p = v; }, { numeric: false, password: true, autocomplete: 'current-password' });
  // v0.17.0: ghi nho dang nhap -- MAC DINH TAT
  let remember = false;
  ui.check(c, 'Ghi nhớ đăng nhập trên máy này (14 ngày)', false, (v) => { remember = v; });
  ui.hint(c, 'Chỉ bật trên điện thoại cá nhân, không bật trên máy dùng chung. Đăng xuất để bỏ ghi nhớ.');
  const status = ui.status(c);
  if (loginNotice) { ui.setStatus(status, loginNotice, 'warn'); loginNotice = ''; }
  const go = async () => {
    u = u.trim();
    if (!u || !p) { ui.setStatus(status, '⚠️ Nhập tên đăng nhập và mật khẩu.', 'warn'); return; }
    ui.setStatus(status, 'Đang đăng nhập…');
    busy(true);
    try {
      const rows = await rpc('amg_login_session', { p_username: u, p_password: p });
      const row = Array.isArray(rows) ? rows[0] : rows;
      if (!row || !row.token) { busy(false); ui.setStatus(status, '❌ Sai tên đăng nhập hoặc mật khẩu.', 'error'); return; }
      const session = { token: row.token, user: u, pw: p, role: row.role || '', remember: null };
      const old = await Secure.load('remember');
      if (old) { rpc('amg_remember_revoke', { p_remember: old }).catch(() => {}); await Secure.del('remember'); }
      App.remembered = false;
      if (remember) {
        try {
          const rr = await rpc('amg_remember_issue', { p_token: row.token, p_device: deviceName(), p_platform: 'web' });
          const r0 = Array.isArray(rr) ? rr[0] : rr;
          if (r0 && r0.remember_token) { session.remember = r0.remember_token; await Secure.save('remember', r0.remember_token); App.remembered = true; }
        } catch (e) {
          toast(/PGRST202|Could not find the function/.test(e.message) ? 'Máy chủ chưa có chức năng ghi nhớ (cần chạy SQL C4).' : 'Không ghi nhớ được đăng nhập trên máy này.');
        }
      }
      await loadEngine(session);
      App.user = { username: u, fullname: row.fullname || u, role: row.role || '' };
      try { localStorage.setItem('tdm_user', u); } catch (e) { /* bo qua */ }
      busy(false);
      showHome();
    } catch (e) {
      busy(false);
      const offline = !navigator.onLine || /Failed to fetch|NetworkError|Load failed/i.test(e.message);
      ui.setStatus(status, offline ? '❌ Không kết nối được máy chủ — kiểm tra mạng (cần có mạng khi đăng nhập).' : '❌ ' + e.message, 'error');
    }
  };
  pw.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') go(); });
  ui.button(c, 'Đăng nhập', Col.greenBtn, 14, go);
  const info = ui.card(body, 16);
  ui.header(info, 'ℹ️ Thông tin phần mềm & Bản quyền');
  ui.text(info, '💊 Phần mềm TDM Aminoglycosid', 15, Col.text, true, 2);
  [`Phiên bản: bản iPhone (web)${CFG.build ? ' — ' + CFG.build : ''}`,
    `Tác giả: ${AppInfo.TITLE} ${AppInfo.AUTHOR}`, `Năm phát triển: ${AppInfo.YEAR}`,
    `Bản quyền sở hữu và phát triển: ${AppInfo.AUTHOR} — ${AppInfo.EMAIL}`,
    'Cơ sở dữ liệu: Supabase Cloud Database'].forEach((s) => ui.text(info, '•  ' + s, 14, Col.text, false, 2));
  ui.text(info, '⚠️ Miễn trừ trách nhiệm', 14, Col.amber, true, 10);
  ui.text(info, AppInfo.DISCLAIMER, 13, Col.muted, false, 2);
  ui.hint(body, '\nTài khoản do quản trị viên cấp (giống phần mềm trên máy tính và app Android).');
  ensureRuntime().catch(() => {});      // khoi dong Python ngay trong luc nguoi dung go mat khau
}

// ================================================================== man hinh chinh
function ensureMeta(done) {
  if (App.meta && App.vmeta) { done(); return; }
  py('meta', {}, (m) => {
    if (!m.ok && m.ok !== undefined && m.message) { toast(m.message); return; }
    App.meta = m;
    py('v_meta', {}, (vm) => { App.vmeta = vm; done(); });
  });
}

function showHome() {
  App.stepIdx = -1;
  const body = page('TDM — Trang chính', 'Xin chào ' + (App.user ? App.user.fullname : ''), false);
  const st = App.st || (App.st = new Tab1State());
  ui.text(body, '💊 TAB 1 — AMINOGLYCOSID', 14, Col.blue, true, 10);
  const c = ui.card(body, 6);
  ui.header(c, '🔍 Tra cứu bệnh nhân từ Cloud');
  let msyt = '';
  ui.field(c, 'MSYT', '', (v) => { msyt = v.trim(); }, { numeric: false });
  let method = st.method;
  ui.choice(c, 'Phương pháp', ['Sawchuk–Zaske', 'Bayesian'], method === 'sz' ? 'Sawchuk–Zaske' : 'Bayesian', (i) => { method = i === 0 ? 'sz' : 'bayes'; });
  const status = ui.status(c);
  ui.button(c, 'Tải dữ liệu bệnh nhân', Col.blue, 8, () => ensureMeta(() => {
    py('lookup', { msyt, method }, (r) => {
      if (r.ok) {
        App.st = new Tab1State(); App.st.msyt = msyt;
        App.st.applyForm(r.method, r.form || {});
        if (!App.st.msyt) App.st.msyt = msyt;
        App.st.history = r.history || null;
        toast(r.message || ''); App.module = 'amg'; startWizard();
      } else ui.setStatus(status, r.message, r.level || 'error');
    });
  }));
  const c2 = ui.card(body, 12);
  ui.header(c2, '➕ Bệnh nhân mới');
  ui.hint(c2, 'Nhập lần lượt từng bước: thông tin bệnh nhân → liều → nồng độ → kết quả → hiệu chỉnh liều.');
  ui.button(c2, 'Bắt đầu nhập bệnh nhân mới', Col.greenBtn, 8, () => ensureMeta(() => {
    App.st = new Tab1State(); App.st.method = method; App.module = 'amg'; startWizard();
  }));
  if (App.amgStarted) ui.button(c2, `↩ Tiếp tục bệnh nhân đang nhập (${App.st.msyt || 'chưa có MSYT'})`, Col.gray, 8, () => { App.module = 'amg'; startWizard(); });

  ui.text(body, '💉 TAB 4 — VANCOMYCIN', 14, Col.purple, true, 18);
  const v = ui.card(body, 6);
  ui.header(v, '💉 Bệnh nhân Vancomycin');
  ui.button(v, '📋 Danh sách ca TDM', Col.blue, 8, () => ensureMeta(() => showVancoList()));      // v0.31.0: thay ô MSYT + nút tải
  ui.button(v, 'Bắt đầu bệnh nhân Vancomycin mới', Col.greenBtn, 8, () => ensureMeta(() => { App.vs = new VancoState(); App.module = 'vanco'; startWizard(); }));
  if (App.vancoStarted && App.vs) ui.button(v, `↩ Tiếp tục bệnh nhân đang nhập (${App.vs.msyt || 'chưa có MSYT'})`, Col.gray, 8, () => { App.module = 'vanco'; startWizard(); });

  ui.text(body, '🧪 TÍNH LIỀU KHÁNG SINH', 14, Col.green, true, 18);
  const k = ui.card(body, 6);
  ui.hint(k, 'Chức năng thận (Cockcroft–Gault / Schwartz) và chế độ liều kháng sinh theo bảng của tổ Dược lâm sàng. Không lưu dữ liệu.');
  ui.button(k, 'Mở tính liều kháng sinh', Col.greenBtn, 8, () => { App.module = 'ks'; startWizard(); });
  if ((App.user.role || '').trim().toLowerCase() === 'admin')
    ui.hint(k, 'Quản lý bảng liều & cách pha truyền (admin): dùng app Android.');

  const c3 = ui.card(body, 18);
  ui.hint(c3, `Bản iPhone (web) — tự cập nhật khi mở. Bộ tính phiên bản ${engineInfo ? engineInfo.version : '?'}.`);
  if (App.remembered) ui.hint(c3, '🔒 Đăng nhập được ghi nhớ trên máy này (14 ngày kể từ lần dùng cuối). Đăng xuất để bỏ ghi nhớ.');
  const chk = ui.status(c3);
  const r = ui.row(c3);
  ui.smallButton(r, 'Kiểm tra bộ tính (ca mẫu)', Col.gray, () => {
    ui.setStatus(chk, 'Đang chạy ca mẫu…');
    py('run_demo_case', {}, (res) => py('run_vanco_demo', {}, (vres) => {
      const ok = res.ok && vres.ok;
      ui.setStatus(chk, (res.ok ? `✅ Aminoglycosid khớp bản máy tính (${res.seconds} s).` : '❌ Aminoglycosid KHÔNG khớp bản máy tính.') + '\n' +
        (vres.ok ? `✅ Vancomycin (4 mô hình) khớp bản máy tính (${vres.seconds} s).` : `❌ Vancomycin KHÔNG khớp bản máy tính. ${vres.err || vres.message || ''}`),
      ok ? 'info' : 'error');
    }));
  });
  ui.smallButton(r, 'Đăng xuất', Col.red, () => {
    busy(true);
    callWorker('logout').finally(async () => {
      await Secure.del('remember'); App.remembered = false;
      busy(false);
      App.user = null; App.st = null; App.vs = null; App.ks = null; App.vl = null; App.amgStarted = false; App.vancoStarted = false;
      showLogin();
    });
  });
}

// ================================================================== v0.31.0: danh sách ca Vancomycin (giống thanh bên Tab 4 V31.12.26)
const VL_MAX = 100;                               // số dòng vẽ mỗi lượt («Xem thêm» để vẽ tiếp)
const dmyShort = (d) => (/^\d{4}-\d\d-\d\d$/.test(d || '') ? `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(2, 4)}` : '—');
/** Xếp theo 1 cột ngày ('date' | 'next'); dòng không có ngày luôn nằm cuối. rows đã xếp TDM mới nhất trước. */
function vlSort(rows, col, desc) {
  const co = rows.filter((r) => r[col]), ko = rows.filter((r) => !r[col]);
  co.sort((a, b) => (a[col] === b[col] ? 0 : (a[col] < b[col]) !== desc ? -1 : 1));
  return co.concat(ko);
}
function showVancoList() {
  App.stepIdx = -3;
  const S = App.vl || (App.vl = { col: 'date', desc: true });      // giữ kiểu xếp trong phiên đăng nhập
  S.rows = null; S.q = ''; S.max = VL_MAX; S.err = '';
  const body = page('Danh sách ca Vancomycin', 'Đang tải danh sách…', true);
  $('back').textContent = '🏠 Trang chính'; $('next').style.display = 'none';
  const c = ui.card(body, 8);
  ui.field(c, '🔍 Tìm nhanh MSYT', '', (v) => { S.q = v.trim(); S.max = VL_MAX; draw(); }, { numeric: false });
  const st = ui.status(c), box = add(c, ui.vbox());
  const open = (m, date) => {
    const cu = App.vancoStarted && App.vs ? `\n\nCa đang nhập trên màn hình (${App.vs.msyt || 'chưa có MSYT'}) sẽ được thay bằng hồ sơ này.` : '';
    if (confirm(`Tải hồ sơ MSYT ${m}${date ? ' (TDM ' + dmyShort(date) + ')' : ''}?${cu}`)) loadVanco(m, st);
  };
  const draw = () => {
    box.innerHTML = '';
    if (!S.rows && !S.err) return;
    const q = S.q.toLowerCase(), now = nowHourIso().slice(0, 10);
    const rows = vlSort((S.rows || []).filter((r) => !q || r.msyt.toLowerCase().includes(q)), S.col, S.desc);
    if (S.rows) {
      const h = add(box, el('div', 'ds ds-h'));
      add(h, el('div', null, 'MSYT'));
      [['date', 'Ngày TDM'], ['next', 'TDM tiếp']].forEach(([k, t]) => {
        const x = add(h, el('button', S.col === k ? 'on' : null, t + (S.col === k ? (S.desc ? ' ▼' : ' ▲') : '')));
        // chạm cột khác: Ngày TDM -> mới nhất trước, TDM tiếp -> hẹn sớm nhất trước; chạm lại -> đảo chiều
        x.addEventListener('click', () => { if (S.col === k) S.desc = !S.desc; else { S.col = k; S.desc = k === 'date'; } S.max = VL_MAX; draw(); });
      });
    }
    rows.slice(0, S.max).forEach((r) => {
      const e = add(box, el('button', 'ds ds-r' + (!r.next ? '' : r.next < now ? ' qua' : r.next === now ? ' nay' : '')));
      [r.msyt, dmyShort(r.date), dmyShort(r.next)].forEach((x) => add(e, el('div', null, x)));
      e.addEventListener('click', () => open(r.msyt, r.date));
    });
    if (rows.length > S.max) ui.smallButton(box, `Xem thêm (còn ${rows.length - S.max} ca)`, Col.gray, () => { S.max += VL_MAX; draw(); });
    if (!rows.length && S.q) {                                       // hồ sơ còn trên Cloud nhưng đã xoá hết lịch sử -> không có trong danh sách
      ui.text(box, S.rows ? 'Không có trong danh sách.' : 'Chưa tải được danh sách.', 14, Col.muted, false, 10);
      ui.button(box, `Tải hồ sơ MSYT ${S.q}`, Col.blue, 6, () => open(S.q, ''));
    } else if (!rows.length && S.rows) ui.hint(box, 'Chưa có ca nào.');
    if (rows.length) ui.hint(box, 'Đỏ: quá ngày hẹn · Vàng: hẹn hôm nay · «—»: không hẹn. Chạm tiêu đề cột ngày để sắp xếp, chạm 1 dòng để tải hồ sơ.').style.marginTop = '8px';
  };
  const load = () => {
    ui.setStatus(st, '');
    py('v_list', {}, (r) => {
      if (App.stepIdx !== -3 || App.vl !== S) return;                // đã rời trang trong lúc chờ
      if (r.ok) {
        S.rows = r.rows || []; S.err = '';
        const t = new Date();
        $('sub').textContent = `${S.rows.length} ca · cập nhật lúc ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
      } else {
        S.err = r.message || 'Lỗi'; ui.setStatus(st, S.err, 'error');
        if (!S.rows) $('sub').textContent = 'Chưa tải được danh sách';
      }
      draw();
    });
  };
  ui.smallButton(ui.row(body), '↻ Tải lại', Col.gray, load);
  load();
}
/** Tải hồ sơ Vancomycin theo MSYT rồi mở bước 1 (trước v0.31.0 nằm ở nút «Tải dữ liệu bệnh nhân» của trang chính). */
function loadVanco(msyt, status) {
  py('v_load', { msyt }, (r) => {
    if (!r.ok) { ui.setStatus(status, r.message, r.level || 'error'); return; }
    App.vs = new VancoState(); App.vs.applyForm(r.form || {}); App.vs.history = r.history || null;
    // v0.21.0: người không phải admin mở hồ sơ lưu bằng tucuxi.* -> chuyển Goti 2018
    const tucx = (!isAdmin() && String(App.vs.method || '').startsWith('tucuxi.')) ? App.vs.method : null;
    if (tucx) App.vs.method = 'Goti 2018';
    App.module = 'vanco'; startWizard();
    if (tucx) alert(`Hồ sơ được lưu bằng mô hình ${tucx} (chỉ tài khoản admin dùng được) — đã chuyển sang Goti 2018; bấm «Chạy tối ưu Bayes» để tính lại.`);
    else if (r.level === 'warn') alert(r.message || ''); else toast(r.message || '');   // v0.19.0: mô hình đã lưu chưa hỗ trợ
  });
}

// ================================================================== dieu huong tung buoc
function startWizard() {
  if (App.module === 'vanco') App.vancoStarted = true; else if (App.module === 'amg') App.amgStarted = true;
  rebuildSteps();
  go(0);
}
function rebuildSteps() {
  if (App.module === 'ks') App.steps = KsSteps.steps();
  else if (App.module === 'vanco') App.steps = VancoSteps.steps();
  else App.steps = [{ title: 'Bệnh nhân & thuốc', build: buildPatient }].concat(App.st.method === 'sz' ? SzSteps.steps() : BayesSteps.steps());
}
function go(i) {
  App.stepIdx = i;
  const s = App.steps[i];
  const st = App.st, vs = App.vs;
  const sub = App.module === 'ks' ? 'Chức năng thận & liều kháng sinh'
    : App.module === 'vanco' ? `Vancomycin · ${vs.method}${vs.msyt ? ' · MSYT ' + vs.msyt : ''}`
      : `${st.method === 'sz' ? 'Sawchuk–Zaske' : 'Bayesian'} · ${st.drug}${st.msyt ? ' · MSYT ' + st.msyt : ''}`;
  const body = page(`Bước ${i + 1}/${App.steps.length}: ${s.title}`, sub, true);
  $('back').textContent = i === 0 ? '🏠 Trang chính' : '◀ Quay lại';
  $('next').textContent = i === App.steps.length - 1 ? '✔ Xong' : 'Tiếp ▶';
  s.build(body);
}
function redraw(keep = true) {
  if (!App.steps[App.stepIdx]) return;                               // v0.31.0: đã về trang chính / danh sách ca trong lúc chờ
  const y = window.scrollY;
  go(App.stepIdx);
  if (keep) setTimeout(() => window.scrollTo(0, y), 0);
}
function next() { if (App.stepIdx < 0) return; if (App.stepIdx < App.steps.length - 1) go(App.stepIdx + 1); else goHome(); }
function back() { if (App.stepIdx === -3) goHome(); else if (App.stepIdx > 0) go(App.stepIdx - 1); else if (App.stepIdx === 0) goHome(); }

function saveWithConfirm(fn, req, status, after = () => {}) {
  py(fn, req, (r) => {
    if (r.need_confirm) {
      if (confirm('Xác nhận lưu\n\n' + r.message)) {
        req.overwrite = true;
        py(fn, req, (r2) => { ui.setStatus(status, r2.message, r2.level); after(r2); });
      } else ui.setStatus(status, 'Đã hủy thao tác lưu.', 'info');
    } else { ui.setStatus(status, r.message, r.level); after(r); }
  });
}

// ================================================================== du lieu nhap (giong Model.kt)
class SzBlock {
  constructor(o = {}) {
    this.start = o.start ?? nowHourIso(); this.scr = o.scr ?? '80'; this.dose = o.dose ?? '400'; this.tau = o.tau ?? '24';
    this.tinf = o.tinf ?? '1'; this.s1t = o.s1t ?? ''; this.s1c = o.s1c ?? ''; this.s2t = o.s2t ?? ''; this.s2c = o.s2c ?? '';
    this.resultText = ''; this.resultLevel = 'info';
  }
  toJson() {
    return { start: this.start, scr_umol: this.scr, dose_mg: this.dose, tau_h: this.tau, t_inf_h: this.tinf,
      s1_time: this.s1t, s1_conc: this.s1c, s2_time: this.s2t, s2_conc: this.s2c };
  }
  static fromJson(o) {
    const t = (v) => (v === null || v === undefined || v === 'null') ? '' : String(v).slice(0, 16);
    return new SzBlock({ start: t(o.start), scr: optStr(o, 'scr_umol'), dose: optStr(o, 'dose_mg'), tau: optStr(o, 'tau_h', '24'),
      tinf: optStr(o, 't_inf_h', '1'), s1t: t(o.s1_time), s1c: optStr(o, 's1_conc'), s2t: t(o.s2_time), s2c: optStr(o, 's2_conc') });
  }
}
// v0.16.0: ure (mmol/L, tuy chon) -- chi Komatsu 2025 (Tab 4) dung
const ScrRow = (value = '80', unit = 'μmol/L', at = nowHourIso(), ure = '') => ({ value, unit, at, ure, toJson() { const o = { scr: this.value, unit: this.unit, measured_at: this.at }; if (String(this.ure || '').trim()) o.ure = this.ure; return o; } });
const DoseRow = (at = nowHourIso(), dose = '400', tinf = '1', tau = '24') => ({ at, dose, tinf, tau, toJson() { return { given_at: this.at, dose_mg: this.dose, t_inf_h: this.tinf, tau_h: this.tau }; } });
const MeasRow = (cobs = '', at = nowHourIso()) => ({ cobs, at, assign: '', warn: false, toJson() { return { c_obs: this.cobs, t_obs: this.at }; } });
const NewDose = (dose = '', tau = '24', tinf = '1') => ({ dose, tau, tinf, result: '' });

class Tab1State {
  constructor() {
    this.msyt = ''; this.gender = 'nam'; this.age = '50'; this.weight = '70'; this.height = '170';
    this.drug = 'Gentamicin'; this.severity = 'Không đe dọa tính mạng'; this.targetCp = '20'; this.targetCtr = '1';
    this.mic = ''; this.method = 'sz';
    this.doseMgKg = '5'; this.pop = null; this.blocks = [new SzBlock()];
    this.szCalc = null; this.checkMsg = ''; this.checkLevel = 'info';
    this.newDose = '400'; this.newTau = '36'; this.newTinf = '1'; this.sz4 = null; this.cycles = 10;
    this.prevRegimen = null; this.calcMsyt = '';   // v0.18.0: phác đồ lần trước; MSYT lúc tính (chống lưu nhầm)
    this.setting = ''; this.albumin = ''; this.urineCrcl = '';
    this.cf = false; this.ntm = false; this.openAbdomen = false; this.crrt = false; this.vanco = false;
    this.auto = true; this.modelKey = 'AA2020'; this.models = null;
    this.scr = [ScrRow()]; this.doses = [DoseRow()]; this.meas = [MeasRow()];
    this.bayes = null; this.newDoses = []; this.history = null;
  }
  patientJson() {
    return { msyt: this.msyt, gender: this.gender, age: this.age, weight: this.weight, height: this.height, drug: this.drug,
      severity: this.severity, target_cp: this.targetCp, target_ctr: this.targetCtr, mic: this.mic };
  }
  clinicalJson() {
    return { setting: this.setting, albumin_gl: this.albumin, urine_crcl: this.urineCrcl, cf: this.cf, ntm: this.ntm,
      open_abdomen: this.openAbdomen, crrt: this.crrt, vanco: this.vanco };
  }
  szJson() {
    return Object.assign(this.patientJson(), { dose_mg_kg: this.doseMgKg, blocks: this.blocks.map((b) => b.toJson()),
      total_dose_first: this.pop ? this.pop.total_dose : null, dosing_weight: this.pop ? this.pop.dosing_weight : null });
  }
  bayesJson() {
    return Object.assign(this.patientJson(), { clinical: this.clinicalJson(), auto: this.auto, model_key: this.modelKey,
      current: this.modelKey, scr: this.scr.map((r) => r.toJson()), doses: this.doses.map((r) => r.toJson()),
      measurements: this.meas.map((r) => r.toJson()) });
  }
  applyForm(method, f) {
    this.method = method;
    this.msyt = f.msyt || this.msyt; this.gender = f.gender || this.gender;
    if ('age' in f) this.age = optStr(f, 'age'); if ('weight' in f) this.weight = optStr(f, 'weight');
    if ('height' in f) this.height = optStr(f, 'height'); if ('drug' in f) this.drug = f.drug;
    this.mic = optStr(f, 'mic', '');
    if (method === 'sz') {
      if ('severity' in f) this.severity = f.severity;
      this.doseMgKg = optStr(f, 'dose_mg_kg', this.doseMgKg); this.targetCp = optStr(f, 'target_cp', this.targetCp);
      this.targetCtr = optStr(f, 'target_ctr', this.targetCtr);
      if (Array.isArray(f.blocks)) { this.blocks = f.blocks.map(SzBlock.fromJson); if (!this.blocks.length) this.blocks.push(new SzBlock()); }
      this.szCalc = null; this.sz4 = null; this.checkMsg = ''; this.calcMsyt = '';
      this.prevRegimen = f.prev_regimen || null;
      if ('new_dose' in f) this.newDose = optStr(f, 'new_dose'); if ('new_tau' in f) this.newTau = optStr(f, 'new_tau');
      if ('new_t_inf' in f) this.newTinf = optStr(f, 'new_t_inf');
    } else {
      this.modelKey = f.model_key || this.modelKey; this.auto = !!f.auto;
      const c = f.clinical;
      if (c) {
        this.setting = c.setting || ''; this.albumin = c.albumin_gl ?? ''; this.urineCrcl = c.urine_crcl ?? '';
        this.cf = !!c.cf; this.ntm = !!c.ntm; this.openAbdomen = !!c.open_abdomen; this.crrt = !!c.crrt; this.vanco = !!c.vanco;
      }
      this.scr = (f.scr || []).map((o) => ScrRow(optStr(o, 'scr'), o.unit || 'μmol/L', o.measured_at || ''));
      this.doses = (f.doses || []).map((o) => DoseRow(o.given_at || '', optStr(o, 'dose_mg'), optStr(o, 't_inf_h', '1'), optStr(o, 'tau_h', '24')));
      this.meas = (f.measurements || []).map((o) => MeasRow(optStr(o, 'c_obs'), o.t_obs || ''));
      if (!this.scr.length) this.scr.push(ScrRow()); if (!this.doses.length) this.doses.push(DoseRow()); if (!this.meas.length) this.meas.push(MeasRow());
      this.bayes = null; this.newDoses = [];
    }
  }
}

const VDoseRow = (at = nowHourIso(), dose = '1000', tau = '12', tinf = '1') => ({ at, dose, tau, tinf, toJson() { return { given_at: this.at, dose_mg: this.dose, tau_h: this.tau, t_inf_h: this.tinf }; } });
// v0.20.0: «Chọn gộp» (selected) thay «Gộp với liều kế tiếp» — giống Tab 4 v08.11.26
const VMeasRow = (cobs = '15', at = nowHourIso(), selected = false) => ({ cobs, at, selected, toJson() { return { c_obs: this.cobs, t_obs: this.at, selected: this.selected }; } });

const KOMATSU = 'Komatsu 2025 (BMI ≥ 25)';   // v0.16.0
const MAA = 'MAA (TB đều)';                  // v0.29.0: trung bình đều Goti, Collin, Yamamoto (giống Tab 4 V27.12.26)
const CURVE_COL = { 'Goti 2018': '#0969da', 'Collin 2019': '#d4602f', 'Yamamoto 2009': '#1a7f37', [KOMATSU]: '#bf8700', [MAA]: '#24292f' };

class VancoState {
  constructor() {
    this.msyt = ''; this.gender = 'nam'; this.age = '50'; this.height = '165'; this.weight = '60';
    this.method = 'Goti 2018'; this.dialysis = false; this.malignancy = false; this.heelprick = false; this.gpos = true;
    this.hf = false; this.infection = 'Chung'; this.lastMsg = '';   // v0.19.0: Yamamoto 2009
    // v0.22.0: chế độ Trẻ em (giống Tab 4 v11.11.26)
    this.child = false; this.ageY = '0'; this.ageM = '0'; this.ga = '40'; this.autoReg = null;
    this.scr = [ScrRow()]; this.doses = []; this.meas = [];
    this.newDose = '1000'; this.newTau = '12'; this.newTinf = '1'; this.target = '';
    this.result = null; this.newRes = null; this.history = null; this.selected = new Set();
    this.stop = false; this.stopThr = '10'; this.stopRes = null; this.stopSel = 0;   // v0.28.0: «Tạm ngưng» (giống Tab 4 V22.12.26)
    // v0.29.0: so sánh mô hình + MAA — kết quả v_models, dòng đang mở, đường vẽ thêm, mô hình dùng ở bước «Liều mới» ('' = đang chọn)
    this.models = null; this.mdOpen = ''; this.curves = new Set([MAA]); this.projModel = '';
    // v0.30.0: «Đã ngưng thuốc sau liều cuối đã nhập» (giống Tab 4 V30.12.26b) + giờ bắt đầu liều mới
    this.ngung = false; this.ngungTay = false; this.ngungNote = ''; this.ngungKey = ''; this.start = '';
    // v0.31.0: ngày TDM tiếp theo (yyyy-MM-dd, '' = không hẹn; giống Tab 4 V31.12.26) + thông báo lưu (giữ khi vẽ lại bước)
    this.hen = ''; this.henGoc = null; this.henNote = ''; this.henLoi = false; this.saveMsg = null;
    // v0.26.0: Gợi ý liều khởi đầu (giống Tab 4 V28.11.26d) — trong VancoState nên tự reset khi mở BN khác
    this.dhAuc = '500'; this.dhTau = ''; this.dhRound = ''; this.dhLd = ''; this.dhCustom = false;
    this.cLd = ''; this.cLdTi = ''; this.cMd = ''; this.cMdTi = ''; this.cTau = '';
    const now = nowHourIso();
    this.doses.push(VDoseRow(now, '1000', '12')); this.doses.push(VDoseRow(isoPlusHours(now, 12), '1000', '12'));
    this.meas.push(VMeasRow('15', isoPlusHours(now, 13)));
    this.ngungKey = this.lastAt();
  }
  lastAt() { const d = lastByTime(this.doses, (x) => x.at); return d ? d.at : ''; }
  /** Liều cuối đổi (thêm / xoá / sửa giờ) -> tự bỏ tích «Đã ngưng thuốc»; giờ bắt đầu không còn sau liều cuối -> xoá. */
  ngungSync() {
    const k = this.lastAt();
    if (k === this.ngungKey) return;
    this.ngungKey = k; this.ngung = false; this.ngungTay = false; this.ngungNote = '';
    const s = parseIso(this.start), l = parseIso(k);
    if (this.start && (!s || !l || s <= l)) this.start = '';
  }
  json() {
    return { msyt: this.msyt, gender: this.gender, age: this.age, height: this.height, weight: this.weight, method: this.method,
      dialysis: this.dialysis, malignancy: this.malignancy, heelprick: this.heelprick, gpos: this.gpos, hf: this.hf,
      infection: this.infection, new_dose: this.newDose, new_tau: this.newTau, scr: this.scr.map((r) => r.toJson()),
      child: this.child, age_y: this.ageY, age_m: this.ageM, ga_weeks: this.ga, ngung: this.ngung, ngung_tay: this.ngungTay,
      hen: this.hen, hen_goc: this.henGoc,
      doses: this.doses.map((r) => r.toJson()), measurements: this.meas.map((r) => r.toJson()) };
  }
  applyForm(f) {
    this.msyt = f.msyt ?? this.msyt; this.gender = f.gender ?? this.gender;
    if ('age' in f) this.age = optStr(f, 'age'); if ('height' in f) this.height = optStr(f, 'height');
    if ('weight' in f) this.weight = optStr(f, 'weight');
    this.method = f.method || this.method; this.dialysis = !!f.dialysis; this.malignancy = !!f.malignancy;
    this.heelprick = !!f.heelprick; this.gpos = f.gpos === undefined ? true : !!f.gpos; this.hf = !!f.hf;
    this.infection = f.infection || 'Chung';
    this.child = !!f.child;                                         // v0.22.0
    if (this.child) { this.ageY = optStr(f, 'age_y', '0'); this.ageM = optStr(f, 'age_m', '0'); this.ga = optStr(f, 'ga_weeks', '40'); }
    else this.heelprick = false;
    this.scr = (f.scr || []).map((o) => ScrRow(optStr(o, 'scr'), o.unit || 'μmol/L', o.measured_at || '', o.ure == null ? '' : optStr(o, 'ure')));
    this.doses = (f.doses || []).map((o) => VDoseRow(o.given_at || '', optStr(o, 'dose_mg'), optStr(o, 'tau_h', '12'), optStr(o, 't_inf_h', '1')));
    this.meas = (f.measurements || []).map((o) => VMeasRow(optStr(o, 'c_obs'), o.t_obs || '', !!o.selected));
    if (!this.scr.length) this.scr.push(ScrRow()); if (!this.doses.length) this.doses.push(VDoseRow()); if (!this.meas.length) this.meas.push(VMeasRow());
    this.result = null; this.newRes = null; this.selected = new Set(); this.stop = false; this.stopRes = null;
    this.models = null; this.mdOpen = ''; this.projModel = '';   // v0.29.0
    this.ngung = !!f.ngung; this.ngungTay = !!f.ngung_tay; this.ngungNote = f.ngung_note || ''; this.ngungKey = this.lastAt(); this.start = '';   // v0.30.0
    this.hen = f.hen || ''; this.henGoc = f.hen_goc || null; this.henNote = f.hen_note || ''; this.henLoi = false; this.saveMsg = null;   // v0.31.0
  }
}

const jsonList = (a) => Array.isArray(a) ? a.map(String) : [];
const headRow = (c, title) => { const h = ui.row(c); const t = ui.text(h, title, 16, Col.text, true, 0); t.style.flex = '1'; return h; };

// ================================================================== Nhap nhieu lieu (v0.10.1, giong MultiDose.kt)
function lastByTime(list, at) {
  let best = null, bt = -Infinity;
  list.forEach((x) => { const d = parseIso(at(x)); if (d && d.getTime() >= bt) { bt = d.getTime(); best = x; } });
  return best;
}
/** «📋 Nhập nhiều liều»: chuỗi liều giống nhau, chỉ khác giờ bắt đầu truyền. Lập lịch do Python (mobile_chuoi_lieu). */
function multiDose(o) {
  const S = Object.assign({ mode: 'last', last: '', count: '' }, o);
  const form = () => {
    const m = openModal('📋 Nhập nhiều liều', [
      { label: 'Hủy', color: Col.gray, onClick: (close) => close() },
      { label: 'Xem trước ▶', color: Col.blue, onClick: (close) => {
        const dv = toNum(S.dose);
        if (dv === null || dv <= 0) { toast('⚠️ Liều phải là số > 0.'); return; }
        if (S.scr !== null && S.scr !== undefined && String(S.scr).trim() && toNum(S.scr) === null) { toast('⚠️ SCr phải là số (hoặc để trống).'); return; }
        py('cl_plan', { first: S.first, tau: S.tau, tinf: S.tinf, mode: S.mode, last: S.last, count: S.count,
          existing: S.existing.map(([at, tinf]) => ({ at, tinf })) }, (r) => {
          if (!r.ok) { toast(r.message); return; }
          close(); preview(r);
        });
      } }]);
    const b = m.body;
    const draw = () => {
      b.innerHTML = '';
      ui.hint(b, 'Các liều giống nhau, chỉ khác thời điểm bắt đầu truyền.');
      const r1 = ui.row(b);
      ui.field(ui.cell(r1), 'Liều (mg)', S.dose, (v) => { S.dose = v; });
      ui.field(ui.cell(r1), 'τ (h)', S.tau, (v) => { S.tau = v; });
      ui.field(ui.cell(r1), 'Tinf (h)', S.tinf, (v) => { S.tinf = v; });
      if (S.scr !== null && S.scr !== undefined) ui.field(b, 'SCr (μmol/L)', S.scr, (v) => { S.scr = v; });
      ui.dateTime(b, 'Bắt đầu truyền LIỀU ĐẦU', S.first, (v) => { S.first = v; });
      const opts = ['Giờ bắt đầu truyền LIỀU CUỐI', 'Số liều'];
      ui.choice(b, 'Kết thúc chuỗi theo', opts, S.mode === 'last' ? opts[0] : opts[1], (i) => { S.mode = i === 0 ? 'last' : 'count'; draw(); });
      if (S.mode === 'last') ui.dateTime(b, 'Bắt đầu truyền LIỀU CUỐI', S.last, (v) => { S.last = v; }, true);
      else ui.field(b, 'Số liều', S.count, (v) => { S.count = v; }, { hint: 'vd 5' });
    };
    draw();
  };
  const preview = (r) => {
    let checks = [];
    const m = openModal('Xác nhận các liều sẽ thêm', [
      { label: '◀ Sửa lại', color: Col.gray, onClick: (close) => { close(); form(); } },
      { label: 'Thêm', color: Col.greenBtn, onClick: (close) => {
        const times = r.items.filter((_, i) => checks[i].checked).map((x) => x.at);
        if (!times.length) return;
        close(); S.onAdd(times, S.dose, S.tau, S.tinf, S.scr ?? '');
      } }]);
    const b = m.body;
    const summary = ui.text(b, '', 14, Col.text, false, 4);
    if (r.notes && r.notes.length) { const t = ui.text(b, r.notes.map((x) => 'ℹ️ ' + x).join('\n'), 13, Col.amber, false, 6); t.style.whiteSpace = 'pre-line'; }
    const refresh = () => {
      const k = checks.filter((c) => c.checked).length;
      summary.textContent = `Sẽ thêm ${k}/${checks.length} liều ${g(toNum(S.dose))} mg, Tinf ${S.tinf} h, cách nhau τ = ${S.tau} h. Bỏ tick liều bị bỏ hoặc trễ thực tế (sửa giờ sau khi thêm).`;
      m.btns[1].textContent = `Thêm ${k} liều`; m.btns[1].disabled = k === 0;
    };
    r.items.forEach((it, i) => {
      checks.push(ui.check(b, `${i + 1}. ${it.label}`, it.on, refresh));
      if (it.warn) ui.text(b, '⚠️ ' + it.warn, 12, Col.amber, false, 0).style.paddingLeft = '28px';
    });
    refresh();
  };
  form();
}

// ================================================================== Tab 1: buoc 1 benh nhan
function invalidateResults() { const st = App.st; st.pop = null; st.szCalc = null; st.sz4 = null; st.bayes = null; }
function buildPatient(p) {
  const st = App.st;
  const c = ui.card(p);
  ui.field(c, 'MSYT (bắt buộc để lưu)', st.msyt, (v) => { st.msyt = v.trim(); }, { numeric: false });
  const r1 = ui.row(c);
  ui.choice(ui.cell(r1), 'Giới tính', ['nam', 'nữ'], st.gender, (_, v) => { st.gender = v; invalidateResults(); });
  ui.field(ui.cell(r1), 'Tuổi', st.age, (v) => { st.age = v; invalidateResults(); });
  const r2 = ui.row(c);
  ui.field(ui.cell(r2), 'Cân nặng (kg)', st.weight, (v) => { st.weight = v; invalidateResults(); });
  ui.field(ui.cell(r2), 'Chiều cao (cm)', st.height, (v) => { st.height = v; invalidateResults(); });
  const drugs = jsonList(App.meta.drugs).length ? jsonList(App.meta.drugs) : ['Gentamicin', 'Tobramycin', 'Amikacin'];
  ui.choice(c, 'Aminoglycosid', drugs, st.drug, (_, v) => { st.drug = v; invalidateResults(); st.models = null; });
  ui.field(c, 'MIC (mg/L) — bỏ trống = mặc định 4', st.mic, (v) => { st.mic = v; st.newDoses.forEach((n) => { n.result = ''; }); }, { hint: '4' });
  const c2 = ui.card(p);
  ui.choice(c2, 'Phương pháp tính TDM', ['Sawchuk–Zaske', 'Bayesian'], st.method === 'sz' ? 'Sawchuk–Zaske' : 'Bayesian', (i) => {
    st.method = i === 0 ? 'sz' : 'bayes'; rebuildSteps(); go(0);
  });
  if (st.method === 'sz') {
    const sev = jsonList(App.meta.severities).length ? jsonList(App.meta.severities) : [st.severity];
    ui.choice(c2, 'Mức độ nhiễm khuẩn', sev, st.severity, (_, v) => { st.severity = v; st.pop = null; });
    const r3 = ui.row(c2);
    ui.field(ui.cell(r3), 'Cp kỳ vọng (μg/mL)', st.targetCp, (v) => { st.targetCp = v; });
    ui.field(ui.cell(r3), 'Ctr kỳ vọng (μg/mL)', st.targetCtr, (v) => { st.targetCtr = v; });
    ui.hint(c2, 'Sawchuk–Zaske: 2 mẫu trong cùng một khoảng liều; phần mềm tự cộng dồn tồn dư các liều trước.');
  } else {
    ui.hint(c2, 'Bayesian: dùng mô hình dược động học quần thể làm tiền nghiệm; nhập được nhiều lần đo SCr, nhiều liều, nhiều mẫu. Các mô hình chỉ dành cho người lớn.');
  }
}

// ================================================================== Tab 1: Sawchuk-Zaske (SzSteps.kt)
const SzSteps = {
  steps() {
    return [{ title: 'Liều khởi đầu theo quy trình', build: this.buildPopulation.bind(this) },
      { title: 'Các liều thực tế & mẫu TDM', build: this.buildBlocks.bind(this) },
      { title: 'Kết quả cá thể hóa', build: this.buildResult.bind(this) },
      { title: 'Hiệu chỉnh liều', build: this.buildAdjust.bind(this) }];
  },
  timer: null,
  schedule(f) { clearTimeout(this.timer); this.timer = setTimeout(f, 350); },
  buildPopulation(p) {
    const st = App.st;
    const c = ui.card(p);
    let box, note;
    ui.field(c, 'Liều khởi đầu (mg/kg) — người dùng nhập', st.doseMgKg, (v) => { st.doseMgKg = v; this.schedule(() => this.refreshPop(box, note)); });
    box = add(c, ui.vbox());
    note = ui.status(c);
    this.refreshPop(box, note);
    ui.hint(p, 'Cân nặng tính liều, giới hạn liều tối đa và bước làm tròn theo quy trình (giống bản máy tính). Liều này được điền sẵn cho liều thứ 1 ở bước sau.');
  },
  refreshPop(box, note) {
    const st = App.st;
    py('sz_population', st.szJson(), (r) => {
      if (!r.ok) { ui.setStatus(note, r.message, 'error'); return; }
      st.pop = r;
      box.innerHTML = '';
      ui.metrics(box, [['BMI', num(r.bmi, 2)], ['IBW (kg)', num(r.ibw, 2)], ['Cân nặng tính liều (kg)', num(r.dosing_weight, 2)],
        ['Tổng liều đầu (mg)', g(r.total_dose)]]);
      ui.setStatus(note, r.note, r.level);
      const b0 = st.blocks[0];
      if (st.blocks.length === 1 && b0 && !b0.s1c && !b0.s2c) b0.dose = g(r.total_dose);
    });
  },
  hoursBetween(a0, b0) {
    const x = parseIso(a0), y = parseIso(b0);
    return (x && y) ? ` = ${num((y - x) / 3600000, 2)} h kể từ lúc bắt đầu truyền` : '';
  },
  changed() { App.st.szCalc = null; App.st.sz4 = null; },
  prevRegimenText(rg) {     // v0.18.0 (giống bản máy tính V31.10.26)
    const n = (k, d) => (rg[k] === null || rg[k] === undefined) ? null : num(Number(rg[k]), d);
    const pred = [n('cp_pred', 1) && 'Cp ' + n('cp_pred', 1), n('ctr_pred', 2) && 'Ctr ' + n('ctr_pred', 2),
      n('auc24_pred', 1) && 'AUC24 ' + n('auc24_pred', 1)].filter(Boolean);
    return `📌 Lần TDM trước${rg.date ? ' (' + rg.date + ')' : ''} đã chọn: ${g(Number(rg.dose))} mg q${g(Number(rg.tau || 0))}h` +
      (rg.t_inf ? `, truyền ${g(Number(rg.t_inf))} h` : '') + (pred.length ? ` → ${pred.join(' · ')} (dự đoán lúc đó)` : '');
  },
  buildBlocks(p) {
    const st = App.st;
    if (st.prevRegimen) {
      const rg = st.prevRegimen, c = ui.card(p, 4);
      ui.text(c, this.prevRegimenText(rg), 14, Col.amber, true);
      ui.button(c, '➕ Thêm các liều theo phác đồ này', Col.blue, 8, () => {
        const valid = st.blocks.filter((b) => parseIso(b.start) && toNum(b.tau) !== null);
        const last = lastByTime(valid, (b) => b.start);
        // người dùng TỰ NHẬP giờ truyền liều đầu của phác đồ (không tự điền) — yêu cầu 31/10
        multiDose({ first: '', dose: g(Number(rg.dose)), tau: g(Number(rg.tau || 24)), tinf: g(Number(rg.t_inf || 1)),
          scr: last ? (last.scr || '80') : '80', existing: valid.map((b) => [b.start, b.tinf]),
          onAdd: (times, dose, t, tinf, scr) => {
            if (st.blocks.length === 1 && !valid.length) st.blocks = [];
            times.forEach((at) => st.blocks.push(new SzBlock({ start: at, scr, dose, tau: t, tinf })));
            st.blocks.sort((x, y) => (parseIso(x.start) || new Date(8.64e15)) - (parseIso(y.start) || new Date(8.64e15)));
            this.changed(); redraw(); toast(`Đã thêm ${times.length} liều.`);
          } });
      });
      ui.hint(c, 'Nhập thời điểm THỰC TẾ bắt đầu truyền liều đầu tiên của phác đồ này trong hộp thoại.');
    }
    ui.hint(p, 'Nhập LẦN LƯỢT từng liều thực tế (kể cả liều không lấy máu). Với liều có lấy máu, nhập thêm 2 thời điểm định lượng + nồng độ. Phần mềm tự sắp theo thời gian, tự cộng dồn tồn dư các liều trước.');
    st.blocks.forEach((b, i) => {
      const c = ui.card(p, 10);
      const head = headRow(c, `Liều thứ ${i + 1}`);
      ui.smallButton(head, '🗑 Xóa', Col.red, () => { st.blocks.splice(i, 1); if (!st.blocks.length) st.blocks.push(new SzBlock()); this.changed(); redraw(); });
      ui.dateTime(c, 'Bắt đầu truyền', b.start, (v) => { b.start = v; this.changed(); });
      const r1 = ui.row(c);
      ui.field(ui.cell(r1), 'SCr (μmol/L)', b.scr, (v) => { b.scr = v; this.changed(); });
      ui.field(ui.cell(r1), 'Tổng liều thực tế (mg)', b.dose, (v) => { b.dose = v; this.changed(); });
      const r2 = ui.row(c);
      ui.field(ui.cell(r2), 'τ (h)', b.tau, (v) => { b.tau = v; this.changed(); });
      ui.field(ui.cell(r2), 'Tinf (h)', b.tinf, (v) => { b.tinf = v; this.changed(); });
      let h1, h2;
      ui.dateTime(c, 'Thời điểm định lượng 1', b.s1t, (v) => { b.s1t = v; this.changed(); h1.textContent = v ? 'T1' + this.hoursBetween(b.start, v) : ''; }, true);
      h1 = ui.text(c, b.s1t ? 'T1' + this.hoursBetween(b.start, b.s1t) : '', 12, Col.muted, false, 2);
      ui.field(c, 'Nồng độ AG mẫu 1 (μg/mL)', b.s1c, (v) => { b.s1c = v; this.changed(); });
      ui.dateTime(c, 'Thời điểm định lượng 2', b.s2t, (v) => { b.s2t = v; this.changed(); h2.textContent = v ? 'T2' + this.hoursBetween(b.start, v) : ''; }, true);
      h2 = ui.text(c, b.s2t ? 'T2' + this.hoursBetween(b.start, b.s2t) : '', 12, Col.muted, false, 2);
      ui.field(c, 'Nồng độ AG mẫu 2 (μg/mL)', b.s2c, (v) => { b.s2c = v; this.changed(); });
      if (b.resultText) ui.text(c, b.resultText, 13, ui.levelColor(b.resultLevel, b.resultText), false, 8);
    });
    ui.button(p, '➕ Thêm liều kế tiếp', Col.blue, 12, () => {
      const prev = st.blocks[st.blocks.length - 1];
      const ok = prev && parseIso(prev.start) && toNum(prev.tau) !== null && toNum(prev.dose) !== null && toNum(prev.tinf) !== null;
      st.blocks.push(ok ? new SzBlock({ start: isoPlusHours(prev.start, toNum(prev.tau)), scr: prev.scr || '80', dose: prev.dose, tau: prev.tau, tinf: prev.tinf }) : new SzBlock());
      this.changed(); redraw(); scrollToBottom();
    });
    ui.button(p, '📋 Nhập nhiều liều', Col.gray, 8, () => {
      const valid = st.blocks.filter((b) => parseIso(b.start) && toNum(b.tau) !== null);
      const last = lastByTime(valid, (b) => b.start);
      const tau = (last && toNum(last.tau) > 0) ? toNum(last.tau) : 24;
      multiDose({ first: last ? isoPlusHours(last.start, tau) : nowHourIso(),
        dose: last ? last.dose : g(st.pop ? st.pop.total_dose : 400), tau: g(tau), tinf: last ? last.tinf : '1',
        scr: last ? (last.scr || '80') : '80', existing: valid.map((b) => [b.start, b.tinf]),
        onAdd: (times, dose, t, tinf, scr) => {
          if (st.blocks.length === 1 && !valid.length) st.blocks = [];
          times.forEach((at) => st.blocks.push(new SzBlock({ start: at, scr, dose, tau: t, tinf })));
          st.blocks.sort((x, y) => (parseIso(x.start) || new Date(8.64e15)) - (parseIso(y.start) || new Date(8.64e15)));
          this.changed(); redraw(); toast(`Đã thêm ${times.length} liều.`);
        } });
    });
    const status = ui.status(p);
    if (st.checkMsg) ui.setStatus(status, st.checkMsg, st.checkLevel);
    ui.button(p, '🔎 Kiểm tra T1/T2 theo SOP', Col.gray, 8, () => {
      py('sz_check', st.szJson(), (r) => { st.checkMsg = r.message; st.checkLevel = r.level; ui.setStatus(status, st.checkMsg, st.checkLevel); });
    });
  },
  buildResult(p) {
    const st = App.st;
    const status = ui.status(p);
    const box = add(p, ui.vbox());
    ui.setStatus(status, 'Đang tính…');
    py('sz_calc', st.szJson(), (r) => {
      if (Array.isArray(r.order)) { const sorted = r.order.map((k) => st.blocks[k]); st.blocks = sorted; }
      if (Array.isArray(r.blocks)) r.blocks.forEach((o, i) => { if (st.blocks[i]) { st.blocks[i].resultText = o.text || ''; st.blocks[i].resultLevel = o.level || 'info'; } });
      ui.setStatus(status, r.message, r.level);
      st.szCalc = r.ok ? r : null;
      if (!r.ok) { this.showPerBlock(box); return; }
      const s = r.sec3;
      ui.metrics(box, [['Ke cá thể (h⁻¹)', num(s.ke, 4)], ['T1/2 cá thể (h)', num(s.thalf, 2)], ['Vd cá thể (L)', num(s.vd, 2)],
        ['Cp thật (μg/mL)', num(s.cp, 2)], ['Ctrough thật (μg/mL)', num(s.ctr, 3)]]);
      if (r.auc) {
        ui.metrics(box, [['AUCτ liều đã đo (mg·h/L)', optNum(r.auc, 'auc_tau', 1)], ['AUC24 (mg·h/L)', optNum(r.auc, 'auc24', 1)], ['AUC24/MIC', optNum(r.auc, 'auc_mic', 1)]]);
        ui.hint(box, r.auc.note || '');
      }
      ui.hint(box, r.which || '');
      this.showPerBlock(box);
      st.calcMsyt = st.msyt;
      ui.hint(box, 'Lưu lên Cloud ở bước «Hiệu chỉnh liều» (lưu chung kết quả này + phác đồ mới).');
    });
  },
  showPerBlock(box) {
    ui.header(box, 'Chi tiết từng liều');
    App.st.blocks.forEach((b, i) => {
      const t = b.resultText || `Liều thứ ${i + 1}: không có mẫu — chỉ dùng để cộng dồn.`;
      ui.text(box, t, 13, ui.levelColor(b.resultLevel, t), false, 6);
    });
  },
  buildAdjust(p) {
    const st = App.st;
    const calc = st.szCalc;
    if (!calc) { ui.text(p, '❌ Chưa có kết quả cá thể hóa hợp lệ — quay lại bước trước.', 15, Col.red, false, 12); return; }
    const c = ui.card(p);
    const r1 = ui.row(c);
    if (st.prevRegimen) ui.text(c, this.prevRegimenText(st.prevRegimen), 13, Col.amber, false, 0);
    ui.field(ui.cell(r1), 'Liều mới (mg)', st.newDose, (v) => { st.newDose = v; st.sz4 = null; });
    ui.field(ui.cell(r1), 'τ mới (h)', st.newTau, (v) => { st.newTau = v; st.sz4 = null; });
    ui.field(c, "Thời gian truyền mới t' (h)", st.newTinf, (v) => { st.newTinf = v; st.sz4 = null; });
    const status = ui.status(c);
    const res = add(c, ui.vbox());
    let chartBox;
    const compute = () => {
      const req = { sec3: calc.sec3, new_dose: st.newDose, new_tau: st.newTau, new_t_inf: st.newTinf, drug: st.drug,
        target_cp: st.targetCp, target_ctr: st.targetCtr, cycles: st.cycles, mic: st.mic };
      py('sz_newdose', req, (r) => {
        ui.setStatus(status, r.message, r.level);
        res.innerHTML = '';
        if (!r.ok) { st.sz4 = null; return; }
        st.sz4 = r;
        ui.metrics(res, [["C'p dự đoán SS (μg/mL)", num(r.cp_pred, 2)], ["C'tr dự đoán SS (μg/mL)", num(r.ctr_pred, 3)],
          ['AUC24 dự đoán SS (mg·h/L)', optNum(r, 'auc24', 1)], ['AUC24/MIC dự đoán', optNum(r, 'auc_mic', 1)]]);
        ui.hint(res, r.mic_note || '');
        chartBox.innerHTML = '';
        if (r.chart) drawChart(chartBox, r.chart, Col.blue);
      });
    };
    ui.button(c, '🧮 TÍNH TOÁN LIỀU MỚI', Col.blue, 10, compute);
    const cc = ui.card(p);
    ui.header(cc, 'Đồ thị nồng độ qua nhiều chu kỳ liều');
    ui.choice(cc, 'Số chu kỳ', Array.from({ length: 19 }, (_, i) => String(i + 2)), String(st.cycles), (_, v) => { st.cycles = +v; compute(); });
    chartBox = add(cc, ui.vbox());
    const sv = ui.status(p);
    const dd = String(calc.sec3.date || '');
    const day = dd.length >= 10 ? `${dd.slice(8, 10)}/${dd.slice(5, 7)}/${dd.slice(0, 4)}` : dd;
    // v0.18.0: MỘT nút lưu = kết quả cá thể hóa + phác đồ đã chọn (giống bản máy tính V31.10.26)
    ui.button(p, `💾 Lưu TDM lên Cloud — bản ghi ngày ${day}`, Col.greenBtn, 14, () => {
      saveWithConfirm('sz_save', Object.assign(st.szJson(), { sec3: calc.sec3, calc_msyt: st.calcMsyt, with_regimen: !!st.sz4,
        new_dose: st.newDose, new_tau: st.newTau, new_t_inf: st.newTinf, cycles: st.cycles }), sv);
    });
    ui.hint(p, 'Lưu kết quả cá thể hóa + phác đồ vừa tính ở trên. Chưa tính phác đồ vẫn lưu được (phần mềm hỏi lại). Mỗi ngày TDM là 1 bản ghi, lưu lại cùng ngày sẽ ghi đè.');
    compute();
  },
};

// ================================================================== Tab 1: Bayesian (BayesSteps.kt)
const BayesSteps = {
  steps() {
    return [{ title: 'Các lần đo SCr', build: this.buildScr.bind(this) },
      { title: 'Lâm sàng & mô hình', build: this.buildClinical.bind(this) },
      { title: 'Liều đã dùng', build: this.buildDoses.bind(this) },
      { title: 'Nồng độ đo được', build: this.buildMeas.bind(this) },
      { title: 'Kết quả Bayesian', build: this.buildResult.bind(this) },
      { title: 'Liều mới & lưu', build: this.buildNewDose.bind(this) }];
  },
  changed() { App.st.bayes = null; },
  buildScr(p) {
    const st = App.st;
    ui.hint(p, 'Nhập mọi lần đo SCr trong đợt điều trị và chọn đúng đơn vị — phần mềm quy đổi sang mg/dL. Chức năng thận biến thiên theo các lần đo (nội suy theo thời gian).');
    st.scr.forEach((r, i) => {
      const c = ui.card(p, 10);
      const head = headRow(c, `Lần đo SCr thứ ${i + 1}`);
      ui.smallButton(head, '🗑 Xóa', Col.red, () => { st.scr.splice(i, 1); this.changed(); redraw(); });
      const r1 = ui.row(c);
      ui.field(ui.cell(r1), 'SCr', r.value, (v) => { r.value = v; this.changed(); });
      ui.choice(ui.cell(r1), 'Đơn vị', ['μmol/L', 'mg/dL'], r.unit, (_, v) => { r.unit = v; this.changed(); });
      ui.dateTime(c, 'Thời điểm đo', r.at, (v) => { r.at = v; this.changed(); });
    });
    ui.button(p, '➕ Thêm lần đo SCr', Col.blue, 12, () => {
      const last = st.scr[st.scr.length - 1];
      st.scr.push(ScrRow(last ? last.value : '80', last ? last.unit : 'μmol/L', nowHourIso()));
      this.changed(); redraw(); scrollToBottom();
    });
  },
  meta(k) {
    const arr = App.meta[k];
    if (!Array.isArray(arr)) return [['', '— chưa chọn —']];
    return arr.map((o) => [o.key, o.label]);
  },
  modelTimer: null,
  buildClinical(p) {
    const st = App.st;
    const c = ui.card(p);
    ui.hint(c, 'Để trống albumin / CrCl nước tiểu nếu chưa có. Thiếu thông tin cần thiết → phần mềm không tự chọn được, hãy tự chọn mô hình bên dưới.');
    const settings = this.meta('settings');
    const keys = settings.map((x) => x[0]), labels = settings.map((x) => x[1]);
    let modelBox;
    const later = () => { clearTimeout(this.modelTimer); this.modelTimer = setTimeout(() => this.refreshModels(modelBox), 450); };
    ui.choice(c, 'Bối cảnh điều trị', labels, labels[keys.indexOf(st.setting)] ?? labels[0], (i) => { st.setting = keys[i]; this.refreshModels(modelBox); });
    const r1 = ui.row(c);
    ui.field(ui.cell(r1), 'Albumin máu (g/L)', st.albumin, (v) => { st.albumin = v; later(); });
    ui.field(ui.cell(r1), 'CrCl nước tiểu 6 giờ (mL/phút)', st.urineCrcl, (v) => { st.urineCrcl = v; later(); });
    ui.check(c, 'Xơ nang (cystic fibrosis)', st.cf, (b) => { st.cf = b; this.refreshModels(modelBox); });
    ui.check(c, 'Bệnh phổi do NTM (mycobacteria không lao)', st.ntm, (b) => { st.ntm = b; this.refreshModels(modelBox); });
    ui.check(c, 'Bụng hở + hút áp lực âm (NPT)', st.openAbdomen, (b) => { st.openAbdomen = b; this.refreshModels(modelBox); });
    ui.check(c, 'Đang lọc máu liên tục (CRRT/CVVH)', st.crrt, (b) => { st.crrt = b; this.refreshModels(modelBox); });
    ui.check(c, 'Dùng kèm vancomycin', st.vanco, (b) => { st.vanco = b; this.refreshModels(modelBox); });
    const c2 = ui.card(p);
    ui.header(c2, 'Mô hình Bayesian');
    modelBox = add(c2, ui.vbox());
    this.refreshModels(modelBox);
  },
  refreshModels(box) {
    const st = App.st;
    this.changed();
    py('bayes_models', st.bayesJson(), (r) => {
      st.models = r;
      if (r.key && r.key !== 'null') st.modelKey = r.key;
      this.renderModels(box, r);
    });
  },
  renderModels(box, r) {
    const st = App.st;
    box.innerHTML = '';
    const ms = r.models;
    if (!Array.isArray(ms) || !ms.length) { ui.text(box, r.note || '', 14, Col.red); return; }
    const keys = ms.map((m) => m.key), labels = ms.map((m) => m.label);
    ui.choice(box, 'Mô hình', labels, labels[keys.indexOf(st.modelKey)] ?? labels[0], (i) => { st.modelKey = keys[i]; st.auto = false; this.refreshModels(box); });
    ui.check(box, 'Tự động chọn theo thông tin bệnh nhân', st.auto, (b) => { st.auto = b; this.refreshModels(box); });
    ui.text(box, r.note || '', 13, ui.levelColor(r.level), false, 6);
    const extra = [r.population, r.reference].filter((x) => x && String(x).trim());
    if (extra.length) ui.hint(box, extra.join('\n'));
  },
  buildDoses(p) {
    const st = App.st;
    ui.hint(p, 'Nhập đầy đủ các liều trước thời điểm lấy mẫu (mô hình giả định biết toàn bộ lịch sử liều). τ chỉ dùng cho nút «Liều kế tiếp» và tính Cpeak/Ctrough hiện tại. «📋 Nhập nhiều liều» thêm cả chuỗi liều giống nhau.');
    st.doses.sort((a, b) => (parseIso(a.at) || new Date(8.64e15)) - (parseIso(b.at) || new Date(8.64e15)));
    st.doses.forEach((d, i) => {
      const c = ui.card(p, 10);
      const head = headRow(c, `Liều thứ ${i + 1}`);
      ui.smallButton(head, '🗑', Col.red, () => { st.doses.splice(i, 1); this.changed(); redraw(); });
      ui.dateTime(c, 'Bắt đầu truyền', d.at, (v) => { d.at = v; this.changed(); });
      const r1 = ui.row(c);
      ui.field(ui.cell(r1), 'Liều (mg)', d.dose, (v) => { d.dose = v; this.changed(); });
      ui.field(ui.cell(r1), 'Tinf (h)', d.tinf, (v) => { d.tinf = v; this.changed(); });
      ui.field(ui.cell(r1), 'τ (h)', d.tau, (v) => { d.tau = v; this.changed(); });
      ui.smallButton(c, '➕ Liều kế tiếp (tự động, cách τ)', Col.blue, () => {
        const tau = (toNum(d.tau) > 0) ? toNum(d.tau) : 24;
        if (!parseIso(d.at) || toNum(d.dose) === null) { toast('⚠️ Liều dùng để nhân bản chưa hợp lệ — kiểm tra thời điểm/liều/Tinf.'); return; }
        st.doses.push(DoseRow(isoPlusHours(d.at, tau), d.dose, d.tinf, g(tau))); this.changed(); redraw();
      });
    });
    ui.button(p, '📋 Nhập nhiều liều', Col.gray, 12, () => {
      const last = lastByTime(st.doses, (d) => d.at);
      const tau = (last && toNum(last.tau) > 0) ? toNum(last.tau) : 24;
      multiDose({ first: last ? isoPlusHours(last.at, tau) : nowHourIso(), dose: last ? last.dose : '400', tau: g(tau),
        tinf: last ? last.tinf : '1', scr: null, existing: st.doses.map((d) => [d.at, d.tinf]),
        onAdd: (times, dose, t, tinf) => {
          times.forEach((at) => st.doses.push(DoseRow(at, dose, tinf, t)));
          this.changed(); redraw(); toast(`Đã thêm ${times.length} liều.`);
        } });
    });
  },
  buildMeas(p) {
    const st = App.st;
    ui.hint(p, 'Chỉ nhập Cobs và thời điểm lấy mẫu — phần mềm tự xác định mẫu thuộc liều thứ mấy. KHÔNG nhập mẫu dưới ngưỡng định lượng của máy đo (không có giá trị định lượng).');
    const lq = App.meta.lloq ? App.meta.lloq[st.drug] : null;
    ui.text(p, (lq !== null && lq !== undefined) ? `Ngưỡng định lượng ${st.drug}: ${g(lq)} mg/L — mẫu thấp hơn sẽ bị chặn.`
      : `⚠️ Chưa cấu hình ngưỡng định lượng (giới hạn phát hiện của máy) cho ${st.drug}: phần mềm chưa chặn được mẫu dưới ngưỡng, chỉ cảnh báo khi Cobs < 0,3 mg/L.`,
    13, (lq !== null && lq !== undefined) ? Col.muted : Col.amber);
    st.meas.forEach((m, i) => {
      const c = ui.card(p, 10);
      const head = headRow(c, `Mẫu ${i + 1}`);
      ui.smallButton(head, '🗑', Col.red, () => { st.meas.splice(i, 1); this.changed(); redraw(); });
      ui.field(c, 'Cobs (μg/mL)', m.cobs, (v) => { m.cobs = v; this.changed(); });
      ui.dateTime(c, 'Thời điểm lấy mẫu (Tobs)', m.at, (v) => { m.at = v; this.changed(); });
      if (m.assign) ui.text(c, m.assign, 13, m.warn ? Col.amber : Col.muted, false, 6);
    });
    ui.button(p, '➕ Thêm điểm đo', Col.blue, 12, () => { st.meas.push(MeasRow()); this.changed(); redraw(); scrollToBottom(); });
  },
  label(key) {
    const arr = App.meta.models;
    if (!Array.isArray(arr)) return key;
    const m = arr.find((o) => o.key === key);
    return m ? m.label : key;
  },
  buildResult(p) {
    const st = App.st;
    const head = ui.text(p, '', 16, Col.purple, true, 8);
    const note = ui.text(p, '', 13, Col.muted);
    const status = ui.status(p);
    const box = add(p, ui.vbox());
    ui.setStatus(status, 'Đang chạy tối ưu Bayesian…');
    py('bayes_models', st.bayesJson(), (m) => {
      st.models = m;
      if (st.auto && m.key && m.key !== 'null') st.modelKey = m.key;
      note.textContent = m.note || ''; note.style.color = ui.levelColor(m.level);
      py('bayes_solve', st.bayesJson(), (r) => this.show(r, head, status, box));
    });
  },
  show(r, head, status, box) {
    const st = App.st;
    head.textContent = '💊 Mô hình ' + this.label(r.model_key || st.modelKey);
    ui.setStatus(status, r.message, r.level);
    if (Array.isArray(r.assign)) r.assign.forEach((a, i) => { if (st.meas[i]) { st.meas[i].assign = a.text || ''; st.meas[i].warn = !!a.warn; } });
    if (r.warnings) ui.text(box, r.warnings, 13, ui.levelColor(r.warn_level), false, 8);
    if (!r.ok) {
      st.bayes = null;
      if (Array.isArray(r.assign)) ui.hint(box, 'Xem ghi chú dưới từng mẫu ở bước «Nồng độ đo được».');
      return;
    }
    st.bayes = r;
    const cards = r.cards, cur = r.current;
    // v0.18.0: mô hình 2 ngăn -> V1 · V2 · β; 1 ngăn -> Vd · Ke
    const post = (cards.n_cmt === 2 && cards.v2 !== undefined)
      ? [['CL_post (L/h)', num(cards.cl, 4)], ['V1_post (L)', num(cards.vd, 2)], ['V2_post (L)', num(cards.v2, 2)],
        ['β (h⁻¹)', optNum(cards, 'beta', 4)], ['OFV_final', num(cards.ofv, 4)]]
      : [['CL_post (L/h)', num(cards.cl, 4)], ['Vd_post (L)', num(cards.vd, 2)], ['Ke (h⁻¹)', num(cards.ke, 4)], ['OFV_final', num(cards.ofv, 4)]];
    const items = [];
    if (cur) items.push(['Cpeak hiện tại (μg/mL)', num(cur.cpeak, 2)], ['Ctrough hiện tại (μg/mL)', num(cur.ctrough, 2)],
      ['Liều đang dùng (mg)', g(cur.dose)], ['τ đang dùng (h)', g(cur.tau)], ['AUC24h khi cân bằng (mg·h/L)', optNum(cur, 'auc24', 1)],
      ['AUC24h/MIC khi cân bằng', optNum(cur, 'auc_mic', 1)]);
    if (items.length) ui.metrics(box, items);
    if (cur) ui.hint(box, r.mic_note || '');
    // v0.11.1: tien nghiem (eta_text) + hau nghiem thu gon, bam de xem
    const fb = ui.fold(ui.card(box), 'Tham số tiền nghiệm / Kết quả hậu nghiệm');
    ui.metrics(fb, post);
    ui.text(fb, r.eta_text || '', 13, Col.muted, false, 10);
    ui.text(fb, r.points_text || '', 13, Col.muted, false, 8);
    if (r.chart) {
      const cc = ui.card(box);
      ui.header(cc, 'Đường cong nồng độ mô phỏng (hậu nghiệm)');
      ui.hint(cc, 'Đường tím: C(t) dự đoán; chấm đỏ: Cobs đo được.');
      drawChart(cc, r.chart, Col.purple);
    }
    if (!st.newDoses.length && cur) st.newDoses.push(NewDose(g(cur.dose), g(cur.tau), g(cur.tinf)));
  },
  buildNewDose(p) {
    const st = App.st;
    let histBox;
    if (!st.bayes) {
      ui.text(p, '⚠️ Chưa có kết quả Bayesian hợp lệ — quay lại bước «Kết quả Bayesian».', 15, Col.amber, false, 12);
    } else {
      ui.hint(p, 'Nhập nhiều tổ hợp (liều mới, τ mới, Tinf mới) để so sánh Cpeak/Ctrough dự đoán ở trạng thái ổn định (dùng thông số cá thể vừa tối ưu).');
      st.newDoses.forEach((nd, i) => {
        const c = ui.card(p, 8);
        const r1 = ui.row(c);
        ui.field(ui.cell(r1), 'Liều mới (mg)', nd.dose, (v) => { nd.dose = v; });
        ui.field(ui.cell(r1), 'τ mới (h)', nd.tau, (v) => { nd.tau = v; });
        ui.field(ui.cell(r1), 'Tinf mới (h)', nd.tinf, (v) => { nd.tinf = v; });
        const res = ui.text(c, nd.result || 'Cpeak: --   Ctrough: --', 15, Col.blue, true, 6);
        res.style.whiteSpace = 'pre-line';
        const r2 = ui.row(c);
        const calc = () => py('bayes_newdose', { dose: nd.dose, tau: nd.tau, tinf: nd.tinf, mic: st.mic }, (r) => {
          if (r.ok) {
            nd.result = `Cpeak: ${num(r.cpeak, 2)} μg/mL   Ctrough: ${num(r.ctrough, 2)} μg/mL\nAUC24h khi cân bằng: ${optNum(r, 'auc24', 1)} mg·h/L   AUC24h/MIC: ${optNum(r, 'auc_mic', 1)}`;
            res.textContent = nd.result;
          } else toast(r.message);
        });
        ui.smallButton(r2, '🧮 Tính', Col.blue, calc);
        ui.smallButton(r2, '🗑', Col.red, () => { st.newDoses.splice(i, 1); redraw(); });
        if (!nd.result) calc();
      });
      ui.button(p, '➕ Thêm tổ hợp liều mới', Col.gray, 10, () => {
        const cur = st.bayes && st.bayes.current;
        st.newDoses.push(cur ? NewDose(g(cur.dose), g(cur.tau), '1') : NewDose());
        redraw(); scrollToBottom();
      });
      const sv = ui.status(p);
      ui.button(p, '💾 Lưu kết quả TDM Bayesian lên Cloud', Col.greenBtn, 16, () => {
        py('bayes_save', st.bayesJson(), (r) => { ui.setStatus(sv, r.message, r.level); if (r.ok) this.loadHistory(histBox); });
      });
    }
    const hc = ui.card(p, 16);
    ui.header(hc, `Lịch sử kết quả Bayesian (MSYT ${st.msyt || '—'})`);
    histBox = add(hc, ui.vbox());
    this.renderHistory(histBox);
    if (st.msyt) ui.smallButton(hc, '↻ Tải lại lịch sử', Col.gray, () => this.loadHistory(histBox));
  },
  loadHistory(box) {
    const st = App.st;
    if (!st.msyt) return;
    py('bayes_history', { msyt: st.msyt }, (r) => { st.history = r.history || null; this.renderHistory(box); });
  },
  renderHistory(box) {
    box.innerHTML = '';
    const h = App.st.history;
    if (!Array.isArray(h) || !h.length) { ui.hint(box, 'Chưa có (tải bằng MSYT ở Trang chính hoặc sau khi lưu).'); return; }
    h.forEach((o) => {
      const d = (k, n) => (o[k] === null || o[k] === undefined) ? '--' : num(Number(o[k]), n);
      const head = [o.date, o.saved_at ? 'lưu ' + o.saved_at : '', o.drug, o.model].filter(Boolean).join(' · ');
      const vtxt = o.n_cmt === 2 ? `V1 ${d('vd', 2)} · V2 ${d('v2', 2)}` : `V ${d('vd', 2)}`;
      const t = ui.text(box, `${head}\n   CL ${d('cl', 3)} · ${vtxt} · Cpeak ${d('cpeak', 2)} · Ctrough ${d('ctrough', 2)} · Liều/τ ${o.dose_tau || ''}`, 13, Col.text, false, 6);
      t.style.whiteSpace = 'pre-line';
    });
  },
};

// ================================================================== Tab 4 Vancomycin (VancoSteps.kt)
const VancoSteps = {
  steps() {
    return [{ title: 'Bệnh nhân', build: this.buildPatient.bind(this) },
      { title: 'Các lần đo SCr', build: this.buildScr.bind(this) },
      { title: 'Liều đã dùng', build: this.buildDoses.bind(this) },
      { title: 'Nồng độ đo được', build: this.buildMeas.bind(this) },
      { title: 'Mô hình & kết quả Bayes', build: this.buildResult.bind(this) },
      { title: 'Liều mới & dự đoán', build: this.buildNewDose.bind(this) },
      { title: 'Lịch sử', build: this.buildSave.bind(this) }];
  },
  changed() { App.vs.result = null; App.vs.newRes = null; App.vs.saveMsg = null; App.vs.ngungSync(); },
  /** v0.30.0: ô «Đã ngưng thuốc…» — có ở bước «Liều đã dùng» và thẻ AUC24h, luôn cùng trạng thái. Đã có kết quả -> tính lại ngay AUC, không chạy lại Bayes. */
  ngungCheck(parent, after) {
    const vs = App.vs;
    const i = ui.check(parent, 'Đã ngưng thuốc sau liều cuối đã nhập', vs.ngung, (b) => {
      vs.ngung = b; vs.ngungTay = true; vs.ngungNote = ''; vs.saveMsg = null;
      const r0 = vs.result;
      if (!r0) { after(); return; }
      py('v_ngung', { ngung: b }, (r) => {
        if (App.vs !== vs || vs.result !== r0 || vs.ngung !== b) return;   // đã đổi dữ liệu / bấm lại trong lúc chờ
        if (!r.ok) { vs.result = null; vs.lastMsg = r.message || ''; redraw(); return; }
        Object.assign(r0, r); vs.models = null; vs.proj = null;
        after();
      });
    });
    i.parentNode.lastChild.style.fontWeight = '700';
    if (vs.ngungNote) ui.text(parent, vs.ngungNote, 12.5, Col.muted, false, 3).style.marginLeft = '28px';
  },
  methods() {
    if (App.vs.child) return this.childMethods();                    // v0.22.0: Trẻ em -> chỉ mô hình nhi
    const m = Array.isArray(App.vmeta.methods) ? App.vmeta.methods : ['Goti 2018', 'Collin 2019'];
    return m.filter((x) => isAdmin() || !String(x).startsWith('tucuxi.'));     // v0.21.0: tucuxi.* chỉ admin
  },
  // ---------------- v0.22.0: chế độ Trẻ em (giống Tab 4 v11.11.26)
  childMethods() { return Array.isArray(App.vmeta.child_methods) ? App.vmeta.child_methods : ['Collin 2019']; },
  num(s) { const v = parseFloat(String(s ?? '').replace(',', '.').trim()); return Number.isFinite(v) ? v : null; },
  ageYears() {
    const vs = App.vs;
    if (!vs.child) { const a = this.num(vs.age); return a == null ? 50 : a; }
    return Math.max(this.num(vs.ageY) || 0, 0) + Math.max(this.num(vs.ageM) || 0, 0) / 12;
  },
  gaWeeks() {
    const vs = App.vs;
    if (String(vs.ga ?? '').trim() === '') return 40;
    const v = this.num(vs.ga);
    return (v != null && v >= 20 && v <= 45) ? v : null;
  },
  gaMessage() {
    const v = this.gaWeeks();
    if (v == null) return ['error', `❌ Tuổi thai lúc sinh phải là số từ 20 đến 45 tuần (đang nhập «${App.vs.ga}») — chưa tính được.`];
    return v < 24 ? ['warn', '⚠️ Tuổi thai < 24 tuần: ít dữ liệu trong nghiên cứu gốc — kết quả kém tin cậy.'] : ['', ''];
  },
  vi(x, d) { return x.toFixed(d).replace('.', ','); },
  roundChildDose(mg) { const st = mg < 100 ? 1 : (mg < 500 ? 5 : 25); return Math.max(st, Math.floor(mg / st + 0.5) * st); },
  applyChildDefaultDose() {
    const vs = App.vs;
    if (!vs.child) return;
    const w = this.num(vs.weight); if (!w || w <= 0) return;
    const d0 = this.num(vs.newDose), t0 = this.num(vs.newTau);
    const auto = vs.autoReg;
    if ((d0 === 1000 && t0 === 12) || (auto && d0 === this.num(auto[0]) && t0 === this.num(auto[1]))) {
      const d = g(this.roundChildDose(15 * w));
      vs.autoReg = [d, '6'];
      if (this.num(d) !== d0 || t0 !== 6) { vs.newDose = d; vs.newTau = '6'; vs.newTinf = '1'; vs.proj = null; }
    }
  },
  restoreAdultDose() {
    const vs = App.vs, auto = vs.autoReg;
    if (!auto) return;
    if (this.num(vs.newDose) === this.num(auto[0]) && this.num(vs.newTau) === this.num(auto[1])) {
      vs.newDose = '1000'; vs.newTau = '12'; vs.newTinf = '1'; vs.proj = null;
    }
    vs.autoReg = null;
  },
  toggleChild(on) {
    const vs = App.vs;
    if (on === vs.child) return;
    if (on) {
      const a0 = this.num(vs.age) || 0;
      if (a0 > 0 && a0 < 18) { const y = Math.floor(a0); vs.ageY = String(y); vs.ageM = g(Math.round((a0 - y) * 1200) / 100); }
      vs.child = true;
      if (!this.childMethods().includes(vs.method)) vs.method = this.childMethods()[0];
      this.applyChildDefaultDose();
    } else {
      const yrs = this.ageYears();
      vs.child = false;
      if (yrs > 0) vs.age = g(Math.round(yrs * 10000) / 10000);
      vs.heelprick = false;
      if (vs.method === 'Oda 2025' || vs.method === 'Le 2013') vs.method = 'Collin 2019';   // v0.23.0
      this.restoreAdultDose();
    }
    this.changed(); vs.lastMsg = 'ℹ️ Đã đổi chế độ Trẻ em / Người lớn — bấm «Chạy tối ưu Bayes» để tính lại.'; redraw();
  },
  ageWarn() {
    const vs = App.vs, yrs = this.ageYears();
    if (!vs.child && yrs > 0 && yrs < 18) return '⚠️ BN < 18 tuổi — tích «Trẻ em» nếu là bệnh nhi.';
    if (vs.child && yrs >= 18) return '⚠️ Tuổi ≥ 18 — kiểm tra lại ô «Trẻ em».';
    return '';
  },
  mgkgDay(dose, tau) {
    const w = this.num(App.vs.weight), d = this.num(dose), t = this.num(tau);
    if (!w || w <= 0 || d == null || !t || t <= 0) return null;
    return d * 24 / t / w;
  },
  buildPatient(p) {
    const vs = App.vs;
    const c = ui.card(p);
    ui.field(c, 'MSYT (bắt buộc để lưu / tải dữ liệu)', vs.msyt, (v) => { vs.msyt = v.trim(); }, { numeric: false });
    ui.check(c, 'Trẻ em', vs.child, (b) => this.toggleChild(b));          // v0.22.0
    const r1 = ui.row(c);
    ui.choice(ui.cell(r1), 'Giới tính', ['nam', 'nữ'], vs.gender, (_, v) => { vs.gender = v; this.changed(); });
    let eq = null;
    const ageCell = ui.cell(r1);
    const warn = ui.text(c, '', 13, '#9A6700', false, 2);
    const refreshAge = () => { warn.textContent = this.ageWarn(); if (eq) eq.textContent = '= ' + this.vi(this.ageYears(), 2) + ' năm'; };
    if (vs.child) {
      const ar = ui.row(ageCell);
      ui.field(ui.cell(ar), 'Tuổi (năm)', vs.ageY, (v) => { vs.ageY = v; this.changed(); refreshAge(); });
      ui.field(ui.cell(ar), 'Tháng (có thể lẻ)', vs.ageM, (v) => { vs.ageM = v; this.changed(); refreshAge(); });
      eq = ui.text(ageCell, '', 12, Col.muted, false, 0);
    } else {
      ui.field(ageCell, 'Tuổi', vs.age, (v) => { vs.age = v; this.changed(); refreshAge(); });
    }
    refreshAge();
    const r2 = ui.row(c);
    ui.field(ui.cell(r2), 'Chiều cao (cm)', vs.height, (v) => { vs.height = v; this.changed(); });
    ui.field(ui.cell(r2), 'Cân nặng (kg)', vs.weight, (v) => { vs.weight = v; this.changed(); this.applyChildDefaultDose(); });
    // v0.19.0 (giống Tab 4 v06.11.26b): chọn mô hình, tuỳ chọn, chú thích, cảnh báo BMI ở bước «Mô hình & kết quả Bayes»
    ui.hint(c, 'Mô hình tiền nghiệm chọn ở bước «Mô hình & kết quả Bayes» (ngay trên nút Chạy tối ưu Bayes).');
  },
  // (thong bao, co hien nut "Dung Komatsu") -- giong _update_bmi_hint() cua Tab 4 v26.10.26b
  bmiHint() {
    const vs = App.vs;
    if (vs.child) return ['', false];                                  // v0.23.0: trẻ em không có Komatsu -> không gợi ý
    const h = parseFloat(String(vs.height).replace(',', '.')) || 0, w = parseFloat(String(vs.weight).replace(',', '.')) || 0;
    if (h <= 0 || w <= 0) return ['', false];
    const bmi = w / Math.pow(h / 100, 2), b = bmi.toFixed(1), k = vs.method === KOMATSU;
    if (!k && bmi >= 25) return [`💡 BMI = ${b} kg/m² (≥ 25). Gợi ý: cân nhắc mô hình Komatsu 2025 — xây dựng trên người lớn thừa cân/béo phì (BMI ≥ 25, Nhật Bản), dùng CN hiệu chỉnh, có thêm urê và suy tim.`, this.methods().includes(KOMATSU)];
    if (k && bmi < 25) return [`⚠️ BMI = ${b} kg/m² < 25: ngoài dân số xây dựng mô hình Komatsu 2025 — nên dùng Goti 2018 hoặc Collin 2019.`, false];
    if (k && bmi > 35) return [`⚠️ BMI = ${b} kg/m² > 35: rất ít bệnh nhân như vậy trong nghiên cứu Komatsu — kết quả kém tin cậy, nên lấy 2 mẫu (đỉnh + đáy).`, false];
    return ['', false];
  },
  buildScr(p) {
    const vs = App.vs;
    ui.hint(p, 'Chọn đúng đơn vị SCr cho từng dòng — phần mềm quy đổi tự động sang mg/dL để tính toán.');
    // v0.26.0: ô Urê luôn hiện (dùng cho Komatsu 2025 và Gợi ý liều khởi đầu)
    vs.scr.forEach((r, i) => {
      const c = ui.card(p, 10);
      const head = headRow(c, `Lần đo SCr thứ ${i + 1}`);
      ui.smallButton(head, '🗑 Xóa', Col.red, () => { vs.scr.splice(i, 1); this.changed(); redraw(); });
      const r1 = ui.row(c);
      ui.field(ui.cell(r1), 'SCr', r.value, (v) => { r.value = v; this.changed(); });
      ui.choice(ui.cell(r1), 'Đơn vị', ['μmol/L', 'mg/dL'], r.unit, (_, v) => { r.unit = v; this.changed(); });
      ui.dateTime(c, 'Thời điểm đo', r.at, (v) => { r.at = v; this.changed(); });
      ui.field(c, 'Urê (mmol/L, tùy chọn)', r.ure || '', (v) => { r.ure = v.trim(); this.changed(); });
      if (i === 0) ui.button(c, '💡 Gợi ý liều khởi đầu', Col.greenBtn, 10, () => doseHint(vs));
    });
    ui.button(p, '➕ Thêm lần đo SCr', Col.blue, 12, () => {
      const last = vs.scr[vs.scr.length - 1];
      vs.scr.push(ScrRow(last ? last.value : '80', last ? last.unit : 'μmol/L', nowHourIso())); this.changed(); redraw(); scrollToBottom();
    });
  },
  buildDoses(p) {
    const vs = App.vs;
    ui.hint(p, 'Nhập lịch sử truyền thuốc — MỖI LIỀU có thời gian truyền Tinf riêng. «➕ Liều kế tiếp» thêm liều ngay sau liều đó, cách τ giờ, cùng liều và Tinf. «📋 Nhập nhiều liều» thêm cả chuỗi liều giống nhau.');
    vs.doses.forEach((d, i) => {
      const c = ui.card(p, 10);
      const head = headRow(c, `Liều ${i + 1}`);
      ui.smallButton(head, '🗑', Col.red, () => { vs.doses.splice(i, 1); this.changed(); redraw(); });
      const r1 = ui.row(c);
      ui.field(ui.cell(r1), 'Liều (mg)', d.dose, (v) => { d.dose = v; this.changed(); });
      ui.field(ui.cell(r1), 'τ (h)', d.tau, (v) => { d.tau = v; this.changed(); });
      ui.field(ui.cell(r1), 'Tinf (h)', d.tinf, (v) => { d.tinf = v; this.changed(); });
      ui.dateTime(c, 'Bắt đầu truyền', d.at, (v) => { d.at = v; this.changed(); });
      ui.smallButton(c, '➕ Liều kế tiếp (tự động)', Col.blue, () => {
        const tau = toNum(d.tau) ?? 12;
        vs.doses.splice(i + 1, 0, VDoseRow(isoPlusHours(d.at, tau), d.dose, d.tau, d.tinf)); this.changed(); redraw();
      });
    });
    this.ngungCheck(ui.card(p, 10), () => redraw());               // v0.30.0
    ui.button(p, '📋 Nhập nhiều liều', Col.gray, 12, () => {
      const last = lastByTime(vs.doses, (d) => d.at);
      const tau = (last && toNum(last.tau) > 0) ? toNum(last.tau) : 12;
      multiDose({ first: last ? isoPlusHours(last.at, tau) : nowHourIso(), dose: last ? last.dose : '1000', tau: g(tau),
        tinf: last ? last.tinf : '1', scr: null, existing: vs.doses.map((d) => [d.at, d.tinf]),
        onAdd: (times, dose, t, tinf) => {
          times.forEach((at) => vs.doses.push(VDoseRow(at, dose, t, tinf)));
          vs.doses.sort((x, y) => (parseIso(x.at) || new Date(8.64e15)) - (parseIso(y.at) || new Date(8.64e15)));
          this.changed(); redraw(); toast(`Đã thêm ${times.length} liều.`);
        } });
    });
  },
  buildMeas(p) {
    const vs = App.vs;
    const hintEl = ui.hint(p, 'Có thể nhập nhiều lần đo. Thời gian truyền nhập ở bước «Liều đã dùng».\n' +
      '«Chọn gộp»: tích các nồng độ muốn chạy Bayes 1 lần.\n' +
      '• Không chọn / chọn 1 điểm / các điểm chọn cùng khoảng liều hoặc ở 2 khoảng liều kế cận (vd. đáy N + đỉnh N+1): Bayes tuần tự như cũ, dùng mọi điểm đo.\n' +
      '• Các điểm chọn thuộc ≥ 2 lần TDM: Bayes GỘP — V dùng chung, CL riêng từng lần TDM, CHỈ dùng các điểm đã chọn (điểm không chọn bị bỏ qua). Cảnh báo khi 2 lần TDM cách nhau > 14 ngày.');
    hintEl.style.whiteSpace = 'pre-line';
    const unused = new Set((vs.result && vs.result.unused_idx) || []);
    vs.meas.forEach((m, i) => {
      const c = ui.card(p, 10);
      const head = headRow(c, `Điểm đo ${i + 1}`);
      ui.smallButton(head, '🗑', Col.red, () => { vs.meas.splice(i, 1); this.changed(); redraw(); });
      ui.field(c, 'Cobs (μg/mL)', m.cobs, (v) => { m.cobs = v; this.changed(); });
      ui.dateTime(c, 'Tobs (thời điểm lấy mẫu)', m.at, (v) => { m.at = v; this.changed(); });
      ui.check(c, 'Chọn gộp (chạy Bayes chung với các điểm đã chọn)', m.selected, (b) => { m.selected = b; this.changed(); });
      if (unused.has(i)) ui.text(c, '(không dùng — không được chọn)', 12, Col.muted, false, 2);
    });
    ui.button(p, '➕ Thêm điểm đo', Col.blue, 12, () => { vs.meas.push(VMeasRow()); this.changed(); redraw(); scrollToBottom(); });
  },
  // v0.19.0 (bố cục M1, giống Mục 4 Tab 4 v06.11.26c): chọn mô hình → tuỳ chọn → chú thích → cảnh báo BMI → nút chạy
  //          → tiền nghiệm / hậu nghiệm / AUC / đồ thị → nút lưu nhỏ. Không tự chạy khi mở bước.
  buildResult(p) {
    const vs = App.vs;
    const c = ui.card(p);
    ui.choice(c, '⚙️ Lựa chọn mô hình tiền nghiệm', this.methods(), vs.method, (_, v) => {
      vs.method = v; this.changed(); vs.lastMsg = 'ℹ️ Đã đổi mô hình tiền nghiệm — bấm «Chạy tối ưu Bayes» để tính lại.'; redraw();
    });
    const fl = ((App.vmeta.flags || {})[vs.method]) || [];
    const ch = () => { this.changed(); vs.lastMsg = 'ℹ️ Đã đổi tuỳ chọn mô hình — bấm «Chạy tối ưu Bayes» để tính lại.'; redraw(); };
    const opt = add(c, ui.vbox()); opt.style.paddingLeft = '16px';
    if (fl.includes('dialysis')) ui.check(opt, 'Đang lọc máu (Hemodialysis)', vs.dialysis, (b) => { vs.dialysis = b; ch(); });
    if (vs.child && vs.method === 'Collin 2019') {                    // v0.22.0: khung thông số trẻ em
      ui.text(opt, 'Thông số trẻ em (Collin 2019)', 14, Col.text, true, 6);
      ui.field(opt, 'Tuổi thai lúc sinh (tuần) — mặc định 40 (đủ tháng); chỉ sửa khi sinh non', vs.ga, (v) => { vs.ga = v; this.changed(); refreshGa(); });
      const pmaT = ui.text(opt, '', 13, Col.text, false, 0);
      const gaT = ui.text(opt, '', 13, '#9A6700', false, 0);
      const refreshGa = () => {
        const gw = this.gaWeeks();
        pmaT.textContent = gw == null ? '→ PMA = --' : '→ PMA = ' + this.vi(gw + this.ageYears() * 52.1429, 1) + ' tuần (tuổi thai + tuổi sau sinh)';
        const [lv, tx] = this.gaMessage();
        gaT.textContent = tx; gaT.style.color = lv === 'error' ? Col.red : '#9A6700';
      };
      refreshGa();
      ui.check(opt, 'Mẫu lấy gót chân - Heel-prick (STDY13)', vs.heelprick, (b) => { vs.heelprick = b; ch(); });
    }
    if (fl.includes('malignancy')) ui.check(opt, 'Bệnh máu ác tính (STDY10)', vs.malignancy, (b) => { vs.malignancy = b; ch(); });
    if (fl.includes('gpos')) ui.check(opt, 'Nhiễm khuẩn Gram dương (dis_gpos — Yamamoto)', vs.gpos, (b) => { vs.gpos = b; ch(); });
    if (fl.includes('hf')) {
      ui.check(opt, 'Suy tim (Komatsu 2025)', vs.hf, (b) => { vs.hf = b; ch(); });
      ui.text(opt, App.vmeta.ure_hint || '', 12, Col.muted, false, 0);
    }
    if (fl.includes('infection')) {
      const inf = Array.isArray(App.vmeta.infections) ? App.vmeta.infections : ['Chung', 'Nhiễm khuẩn huyết', 'Viêm phổi', 'Khác'];
      ui.choice(opt, 'Loại nhiễm khuẩn (Yamamoto 2009)', inf, vs.infection, (_, v) => { vs.infection = v; ch(); });
    }
    ui.text(c, ((vs.child ? App.vmeta.population_child : App.vmeta.population) || {})[vs.method] || '', 13, Col.muted, false, 8).style.whiteSpace = 'pre-line';
    const [hTxt, hBtn] = this.bmiHint();
    if (hTxt) {
      ui.text(c, hTxt, 13, '#9A6700', false, 6);
      if (hBtn) ui.smallButton(c, 'Dùng Komatsu 2025', '#8250DF', () => { vs.method = KOMATSU; this.changed(); redraw(); });
    }
    const btnHolder = add(c, ui.vbox());
    const status = ui.status(c);
    const box = add(p, ui.vbox());
    const run = ui.button(btnHolder, '🧮 Chạy tối ưu Bayes', Col.purple, 10, () => {
      ui.setStatus(status, 'Đang chạy tối ưu Bayes…'); box.innerHTML = '';
      py('v_solve', vs.json(), (r) => {
        vs.result = r.ok ? r : null; vs.proj = null; vs.stopRes = null; vs.stopSel = 0; vs.lastMsg = '';
        vs.models = null; vs.mdOpen = ''; vs.projModel = '';             // v0.29.0
        if (r.ok) { vs.ngung = !!r.ngung; vs.ngungNote = r.ngung_note || ''; }   // v0.30.0
        vs.saveMsg = null;
        if (r.ok) { vs.hen = r.hen || ''; vs.henGoc = r.hen_goc || null; vs.henLoi = false; if ('hen_note' in r) vs.henNote = r.hen_note; }   // v0.31.0
        this.renderResult(box, status, r);
      });
    });
    run.style.width = 'auto'; run.style.padding = '8px 16px';
    if (vs.result) this.renderResult(box, status, vs.result);
    else ui.setStatus(status, vs.lastMsg || 'Bấm «Chạy tối ưu Bayes» để tính.', 'info');
  },
  renderResult(box, status, r) {
    const vs = App.vs;
    box.innerHTML = '';
    ui.setStatus(status, r.message, r.level);
    if (r.priors) {
      const pr = r.priors;
      const c = ui.fold(ui.card(box), 'Tham số tiền nghiệm — ' + vs.method);
      ui.metrics(c, pr.one_cmt          // v0.23.0: Oda / Le — 1 ngăn
        ? ((pr.crcl && !String(pr.crcl).startsWith('—')) ? [['CrCl (mL/phút)', String(pr.crcl)]] : [])   // v0.25.0: 1 ngăn người lớn
            .concat([['CLprior (L/h)', String(pr.cl ?? '')], ['V,prior (L) — 1 ngăn', String(pr.vc ?? '')]])
            .concat(pr.scr_floor != null ? [['SCr sàn theo tuổi (mg/dL)', String(pr.scr_floor)]] : [])
        : pr.pma != null    // v0.22.0: trẻ em
        ? [['CLprior (L/h)', String(pr.cl ?? '')], ['Vc,prior (L)', String(pr.vc ?? '')], ['Vp,prior (L)', String(pr.vp ?? '')],
           ['PMA (tuần)', String(pr.pma)], ['SCr chuẩn theo tuổi (mg/dL)', String(pr.scr_std ?? '')]]
        : [['CrCl (mL/phút)', String(pr.crcl ?? '')], ['CLprior (L/h)', String(pr.cl ?? '')], ['Vc,prior (L)', String(pr.vc ?? '')], ['Vp,prior (L)', String(pr.vp ?? '')]]);
      ui.text(c, pr.info || '', 12, Col.muted, false, 8);
      if (pr.warn) ui.text(box, pr.warn, 13, '#9A6700', false, 6);
    }
    if (!r.ok) return;
    const k = r.cards;
    const c = ui.fold(ui.card(box), 'Kết quả hậu nghiệm');
    ui.metrics(c, [['CL_optimized (L/h)', k.cl], [k.one_cmt ? 'V_optimized (L) — 1 ngăn' : 'Vc_optimized (L)', k.vc],
      ['Vp_optimized (L)', k.vp], ['C_pred_final (μg/mL)', k.cpred],
      ['OFV_final', k.ofv], ['k10 (h⁻¹)', k.k10], ['k12 (h⁻¹)', k.k12], ['k21 (h⁻¹)', k.k21], ['α (h⁻¹)', k.alpha], ['β (h⁻¹)', k.beta]].map(([a, b]) => [a, String(b ?? '')]));
    const c2 = ui.card(box);
    ui.header(c2, 'AUC24h');
    const mt = ui.metrics(c2, [['AUC24h ngày TDM (mg·h/L)', String(r.auc_day ?? '')], ['AUC24h khi cân bằng (mg·h/L)', String(r.auc_current ?? '')],
      ['T1/2 (h)', String(r.t_half ?? '--')]]);   // v0.27.5: T1/2 = ln2/β (giống Tab 4 V20.12.26)
    if (r.auc_day_info) add(mt.children[0], el('div', 'gio', r.auc_day_info));   // v0.30.0: «0-24h ngày dd/mm»
    this.ngungCheck(c2, () => this.renderResult(box, status, r));
    const cmpBox = vs.child ? null : add(box, ui.vbox());            // v0.29.0: bảng so sánh các mô hình + MAA
    let curveBox = null, redrawChart = null;
    if (r.chart) {
      const cc = ui.card(box);
      ui.header(cc, 'Đường cong nồng độ mô phỏng');
      ui.hint(cc, r.bayes_mode === 'gop_V_chung'
        ? 'Bayes gộp: đường tím theo CL từng lần TDM (V chung); chấm đỏ: Cobs đã chọn; vòng xám: Cobs không chọn (không dùng).'
        : 'Đường tím: C(t) hậu nghiệm; chấm đỏ: Cobs của lần TDM cuối.');
      const ch = Object.assign({}, r.chart, { lines: [] });
      const wrap = drawChart(cc, ch, Col.purple);
      redrawChart = () => {
        ch.lines = ((vs.models || {}).items || []).filter((o) => !o.main && !o.missing && vs.curves.has(o.model))
          .map((o) => ({ x: o.x, y: o.y, color: CURVE_COL[o.model] || Col.gray }));
        wrap.render();
      };
      if (!vs.child) curveBox = add(cc, ui.vbox());
    }
    if (cmpBox) {
      const show = () => { this.renderModels(cmpBox); if (curveBox) { this.renderCurves(curveBox, redrawChart); redrawChart(); } };
      if (!vs.models) ui.text(ui.card(cmpBox), 'Đang chạy các mô hình còn lại để so sánh…', 14, Col.muted, false, 0);
      this.loadModels(show);
    }
    // v0.31.0: nút lưu chuyển sang cuối bước «Liều mới & dự đoán», cạnh ô «Ngày TDM tiếp theo» (giống Tab 4 V31.12.26)
    ui.hint(box, '💾 Lưu kết quả và hẹn ngày TDM tiếp theo ở cuối bước «Liều mới & dự đoán».').style.marginTop = '10px';
  },
  /** v0.29.0: chạy đủ Goti, Collin, Yamamoto (+ Komatsu khi BMI ≥ 25) + MAA sau mỗi lần chạy Bayes; xong gọi done(). */
  loadModels(done) {
    const vs = App.vs, r0 = vs.result;
    if (vs.models) { done(); return; }
    py('v_models', {}, (m) => {
      if (App.vs !== vs || vs.result !== r0 || !r0) return;          // đã đổi bệnh nhân / dữ liệu trong lúc chờ
      vs.models = m.ok ? m : { items: [], error: m.message || 'Không so sánh được các mô hình.' };
      done();
    });
  },
  renderModels(box) {
    const vs = App.vs, m = vs.models || {};
    box.innerHTML = '';
    const c = ui.card(box);
    ui.header(c, 'So sánh các mô hình');
    if (m.error) { ui.text(c, m.error, 14, Col.amber); return; }
    ui.hint(c, 'MAA = trung bình đều Goti, Collin, Yamamoto. Bấm 1 dòng để xem Vc, Vp, Cpred.');
    const h = add(c, el('div', 'mdl mdl-h'));
    ['Mô hình', 'CL (L/h)', 'AUC24h cân bằng', 'T1/2'].forEach((t) => add(h, el('div', null, t)));
    m.items.forEach((o) => {
      const open = vs.mdOpen === o.model && !o.missing;
      const b = add(c, el('button', 'mdl-row' + (open ? ' sel' : '')));
      b.setAttribute('aria-expanded', String(open));
      const g1 = add(b, el('div', 'mdl'));
      const lab = add(g1, el('div', 'pmx-lab')); add(lab, el('b', null, o.label)); if (o.main) add(lab, el('span', null, 'đang chọn'));
      if (o.missing) { const x = add(g1, el('div', 'mdl-miss', o.missing)); x.style.gridColumn = '2 / -1'; return; }
      add(g1, el('div', 'mdl-n', o.cl)); add(g1, el('div', 'pchip st-' + (vs.ngung ? 'nghi' : o.auc_status), o.auc)); add(g1, el('div', 'mdl-n', o.t_half));
      if (open) add(b, el('div', 'mdl-x', o.one_cmt ? `V ${o.vc} L (1 ngăn) · Cpred ${o.cpred} μg/mL` : `Vc ${o.vc} L · Vp ${o.vp} L · Cpred ${o.cpred} μg/mL`));
      b.addEventListener('click', (ev) => { ev.preventDefault(); vs.mdOpen = open ? '' : o.model; this.renderModels(box); });
    });
  },
  /** Ô tích chọn đường C(t) vẽ thêm (nét đứt) trên đồ thị. */
  renderCurves(box, redrawChart) {
    const vs = App.vs;
    box.innerHTML = '';
    const items = ((vs.models || {}).items || []).filter((o) => !o.main && !o.missing);
    if (!items.length) return;
    ui.hint(box, 'Vẽ thêm (nét đứt):');
    const w = add(box, el('div', 'curves'));
    items.forEach((o) => {
      const i = ui.check(w, o.label, vs.curves.has(o.model), (b) => { if (b) vs.curves.add(o.model); else vs.curves.delete(o.model); redrawChart(); });
      const k = el('i', 'swatch'); k.style.background = CURVE_COL[o.model] || Col.gray;
      i.parentNode.insertBefore(k, i.nextSibling);
    });
  },
  buildNewDose(p) {
    if (App.vs.result) { this.newDoseBody(p); this.saveCard(p); return; }        // v0.31.0: khung lưu luôn có ở cuối bước
    this.newDoseBody(p);
  },
  /** v0.31.0: ngày TDM tiếp theo + nút lưu (giống hàng cuối Mục 5 của Tab 4 V31.12.26). */
  saveCard(p) {
    const vs = App.vs;
    const c = ui.card(p, 10);
    ui.header(c, '💾 Lưu kết quả');
    const e = ui.date(c, 'Ngày TDM tiếp theo (để trống = không hẹn)', vs.hen, (v) => {
      vs.hen = v; vs.henLoi = false; vs.henNote = ''; vs.saveMsg = null; e.classList.remove('loi'); note.style.display = 'none'; ui.setStatus(this.saveSt, '');
    });
    e.classList.toggle('loi', vs.henLoi);
    const note = ui.text(c, vs.henNote, 13, Col.amber, false, 6); if (!vs.henNote) note.style.display = 'none';
    ui.button(c, '💾 Lưu kết quả lên Cloud', Col.greenBtn, 12, () => {
      const gui = vs.hen, r0 = vs.result;
      py('v_save', vs.json(), (s) => {
        if (App.vs !== vs) return;
        if (s.ok) vs.history = null;                                 // bước «Lịch sử» tải lại
        if (s.ok && s.hen_goc) { vs.henGoc = s.hen_goc; vs.henNote = ''; }
        if (vs.result !== r0 || vs.hen !== gui) return;              // đã đổi dữ liệu / ngày hẹn trong lúc chờ
        vs.saveMsg = [s.message, s.level]; vs.henLoi = s.field === 'hen';
        if (App.module !== 'vanco' || !this.saveEl || !this.saveEl.isConnected) return;
        this.saveEl.classList.toggle('loi', vs.henLoi); if (!vs.henNote) this.saveNote.style.display = 'none';
        ui.setStatus(this.saveSt, s.message, s.level); scrollToBottom();         // khung lưu ở cuối trang: để thấy đủ thông báo
      });
    });
    this.saveEl = e; this.saveNote = note; this.saveSt = ui.status(c);
    if (vs.saveMsg) ui.setStatus(this.saveSt, vs.saveMsg[0], vs.saveMsg[1]);
  },
  newDoseBody(p) {
    const vs = App.vs;
    if (!vs.result) { ui.text(p, '⚠️ Chưa có kết quả Bayes hợp lệ — quay lại bước «Mô hình & kết quả Bayes».', 15, Col.amber, false, 12); return; }
    vs.extraRegs = vs.extraRegs || [];
    // ---- phac do so sanh (v0.13.0)
    const c = ui.card(p);
    ui.header(c, vs.stop ? 'Nồng độ khi ngưng vancomycin' : 'Phác đồ so sánh');
    ui.check(c, 'Xem nồng độ khi ngưng (không dùng thêm liều nào)', vs.stop, (b) => { vs.stop = b; redraw(); });   // v0.28.0
    if (vs.stop) { this.buildStop(p, c); return; }
    if (!vs.child) {                                                 // v0.29.0: tính theo mô hình nào (mặc định: mô hình đang chọn)
      if (!vs.models) { ui.text(c, 'Đang chạy các mô hình…', 14, Col.muted); this.loadModels(() => redraw()); return; }
      const ms = (vs.models.items || []).filter((o) => !o.missing);
      if (ms.length > 1) {
        const lb = ms.map((o) => o.label + (o.main ? ' (đang chọn)' : ''));
        const k = Math.max(ms.findIndex((o) => (vs.projModel ? o.model === vs.projModel : o.main)), 0);
        ui.choice(c, 'Tính theo mô hình', lb, lb[k], (i) => { vs.projModel = ms[i].main ? '' : ms[i].model; vs.proj = null; redraw(); });
      }
    }
    ui.hint(c, 'Mỗi ngày tính từ 0h đến 24h. Phác đồ mới mặc định bắt đầu từ giờ liều cuối + τ mới; ' +
      'đã ngưng thuốc thì nhập giờ bắt đầu. Dòng «đang dùng» được thêm tự động.');
    this.applyChildDefaultDose();                                    // v0.22.0: hồ sơ trẻ em vừa tải -> 15 mg/kg q6h
    const r1 = ui.row(c);
    let mk = null, startEl = null;
    // v0.30.0: giờ bắt đầu liều mới (giống Tab 4 V30.12.26b)
    const lbTxt = () => {
      const tau = toNum(vs.newTau), same = vs.extraRegs.every((x) => toNum(x[1]) === tau);
      return 'Bắt đầu liều mới ' + (vs.ngung ? '(bắt buộc vì đã ngưng thuốc)'
        : `(bỏ trống = ${tau > 0 && same ? showIso(isoPlusHours(vs.lastAt(), tau)) : 'giờ liều cuối + τ mới'})`);
    };
    const lbStart = () => { if (startEl) startEl.parentNode.previousSibling.textContent = lbTxt(); };
    const refreshMk = () => { if (mk) { const v = this.mgkgDay(vs.newDose, vs.newTau); mk.textContent = v == null ? '' : '= ' + this.vi(v, 1) + ' mg/kg/ngày'; } };
    ui.field(ui.cell(r1), 'Liều (mg)', vs.newDose, (v) => { vs.newDose = v; vs.proj = null; refreshMk(); });
    ui.field(ui.cell(r1), 'τ (giờ)', vs.newTau, (v) => { vs.newTau = v; vs.proj = null; refreshMk(); lbStart(); });
    ui.field(ui.cell(r1), 'Tinf (giờ)', vs.newTinf, (v) => { vs.newTinf = v; vs.proj = null; });
    if (vs.child) { mk = ui.text(c, '', 14, Col.text, true, 4); refreshMk(); }
    vs.extraRegs.forEach((g, i) => {
      const rr = ui.row(c);
      ui.field(ui.cell(rr), 'Liều (mg)', g[0], (v) => { g[0] = v; vs.proj = null; });
      ui.field(ui.cell(rr), 'τ (giờ)', g[1], (v) => { g[1] = v; vs.proj = null; lbStart(); });
      ui.field(ui.cell(rr), 'Tinf (giờ)', g[2], (v) => { g[2] = v; vs.proj = null; });
      ui.smallButton(ui.cell(rr, 0.45), '✖', Col.gray, () => { vs.extraRegs.splice(i, 1); vs.proj = null; redraw(); });
    });
    if (vs.extraRegs.length < 4) ui.smallButton(c, '+ Thêm phác đồ', Col.purple, () => { vs.extraRegs.push([vs.newDose, vs.newTau, vs.newTinf]); vs.proj = null; redraw(); });
    startEl = ui.dateTime(c, lbTxt(), vs.start, (v) => { vs.start = v; vs.proj = null; startEl.classList.remove('loi'); }, true);
    const st = ui.status(c);
    const project = () => {
      const regs = [{ dose: vs.newDose, tau: vs.newTau, tinf: vs.newTinf }].concat(vs.extraRegs.map((g) => ({ dose: g[0], tau: g[1], tinf: g[2] })));
      const pm = vs.projModel, start = vs.start;
      py('v_project', { regimens: regs, include_current: true, model: pm, start }, (r) => {
        if (App.vs !== vs || pm !== vs.projModel || start !== vs.start) return;            // đã đổi mô hình / bệnh nhân trong lúc chờ
        const loi = !r.ok && r.field === 'start';                     // v0.30.0: thiếu / sai giờ bắt đầu -> viền đỏ
        startEl.classList.toggle('loi', loi);
        if (!r.ok) { vs.proj = null; ui.setStatus(st, r.message, loi ? 'error' : r.level || 'warn'); return; }
        r.start_req = start; vs.proj = r; vs.projSel = (r.items || []).length > 1 ? 1 : 0; redraw();
      });
    };
    ui.button(c, '🧮 TÍNH DỰ ĐOÁN', Col.purple, 10, project);
    if (vs.proj) { this.matrix(p, vs.proj); this.detail(p, vs.proj); } else project();
  },
  // ---- v0.28.0: «Tạm ngưng» (giống Tab 4 V22.12.26, VancoSteps.kt) — nồng độ khi không dùng thêm liều sau liều cuối
  buildStop(p, c) {
    const vs = App.vs;
    ui.hint(c, 'Coi liều cuối đã nhập là liều cuối cùng đã dùng — cần nhập đủ các liều đã dùng thật.');
    ui.field(c, 'Ngưỡng nồng độ (μg/mL)', vs.stopThr, (v) => { vs.stopThr = v; });
    const st = ui.status(c);
    const run = () => {
      ui.setStatus(st, 'Đang chạy Bayes các mô hình…', 'info');
      py('v_stop', { thr: vs.stopThr }, (r) => {
        if (!r.ok) { vs.stopRes = null; ui.setStatus(st, r.message, r.level || 'warn'); return; }
        vs.stopRes = r; redraw();
      });
    };
    ui.button(c, '🧮 TÍNH DỰ ĐOÁN', Col.purple, 10, run);
    const r = vs.stopRes;
    if (!r) { run(); return; }
    ui.text(c, 'Liều cuối đã nhập: ' + r.last, 14, Col.text, true, 8);
    const w = add(c, el('div', 'pban st-low', '⚠️ Giả định CL không đổi từ lần TDM cuối. Nếu chức năng thận đang giảm, nồng độ thực tế giảm chậm hơn. ' +
      'Nên đo lại nồng độ trước khi dùng lại thuốc.'));
    w.style.fontWeight = '400'; w.style.fontSize = '13px';
    const items = r.items || [];
    ui.hint(p, `Nồng độ (μg/mL) tính từ lúc bắt đầu truyền liều cuối. Nền xanh: đã dưới ${r.thr}. Bấm 1 thẻ để xem đủ các mốc.`);
    items.forEach((o, i) => this.stopCard(p, o, i, r.thr));
    const sel = items[Math.min(Math.max(vs.stopSel || 0, 0), items.length - 1)];
    const cc = ui.card(p, 10);
    ui.header(cc, 'Cpred tại thời điểm chọn');
    ui.hint(cc, 'Khi ngưng · mô hình: ' + sel.label);
    ui.dateTime(cc, 'Thời điểm (bỏ trống = 24 h sau liều cuối)', vs.target, (v) => { vs.target = v; }, true);
    const res = add(cc, ui.vbox());
    const calc = () => py('v_stop_cpred', { model: sel.model, target: vs.target }, (q) => {
      res.innerHTML = '';
      if (!q.ok) { ui.text(res, q.message || '', 14, Col.amber); return; }
      ui.metrics(res, [['Cpred dự đoán (μg/mL)', String(q.cpred ?? '')]]);
      ui.text(res, q.cpred_note || '', 12, Col.muted, false, 6);
    });
    ui.button(cc, 'Tính Cpred', Col.blue, 8, calc);
    calc();
  },
  /** 1 thẻ / mô hình: +24, +48, +72 h và thời gian xuống dưới ngưỡng; thẻ đang chọn mở đủ các mốc. */
  stopCard(p, o, i, thr) {
    const vs = App.vs, open = i === vs.stopSel;
    const c = add(p, el(open ? 'div' : 'button', 'stp' + (open ? ' sel' : '')));
    add(c, el('b', null, o.label + (o.main ? ' (đang chọn)' : '')));
    if (o.missing) { add(c, el('div', 'stp-m', o.missing)); return; }
    const conc = o.conc.filter((d) => open || [24, 48, 72].includes(d.h));
    const g1 = add(c, el('div', 'stp-g')); g1.style.gridTemplateColumns = `repeat(${conc.length}, minmax(0, 1fr)) 1.5fr`;
    conc.forEach((d) => add(g1, el('div', 'stp-m', `+${d.h} h`))); add(g1, el('div', 'stp-m', 'Xuống < ' + thr));
    conc.forEach((d) => add(g1, el('div', 'pchip' + (d.low ? ' st-ok' : ''), d.c))); add(g1, el('b', null, o.thr_text));
    if (!open) { c.addEventListener('click', (ev) => { ev.preventDefault(); vs.stopSel = i; redraw(); }); return; }
    add(c, el('div', 'stp-m', `CL ${o.cl} L/h · T1/2 ${o.t_half}`)).style.marginTop = '8px';
    const t = add(c, el('div', 'stp-t'));
    ['Xuống dưới', 'Sau liều cuối', 'Thời điểm'].forEach((x) => add(t, el('div', 'stp-m', x)));
    o.below.forEach((b) => [`${b.x} μg/mL${b.thr ? ' (ngưỡng)' : ''}`, b.h, b.when].forEach((x) => add(t, el(b.thr ? 'b' : 'div', null, x))));
  },
  /** v0.29.0: tên mô hình đang dùng ở bước «Liều mới» (trẻ em: mô hình đang chọn). */
  projLabel() {
    const vs = App.vs, o = ((vs.models || {}).items || []).find((x) => (vs.projModel ? x.model === vs.projModel : x.main));
    return o ? o.label : vs.method;
  },
  matrix(p, pr) {
    const vs = App.vs, items = pr.items || [];
    const c = ui.card(p, 10);
    ui.header(c, 'So sánh phác đồ — AUC24h (mg·h/L)');
    ui.hint(c, `${pr.d0} · CL ${num(pr.cl, 2)} L/h · Mô hình: ${this.projLabel()}`);
    if (pr.rest) add(c, el('div', 'ng', pr.rest));                   // v0.30.0: những ngày nghỉ thuốc
    const cols = pr.cols, sao = pr.first_note ? '*' : '';
    const kid = !!vs.child;                                          // v0.22.0: thêm cột mg/kg/ngày
    const head = add(c, el('div', 'pmx pmx-h' + (kid ? ' pmx-kid' : '')));
    (kid ? ['Phác đồ', 'mg/kg/ngày'] : ['Phác đồ']).forEach((t) => add(head, el('div', null, t)));
    cols.forEach((o) => add(add(head, el('div', null, o.k)), el('span', null, o.date)));   // 4 ngày của liều mới, có ngày dưới +k
    add(head, el('div', 'pmx-ss', 'Cân bằng'));
    items.forEach((it, i) => {
      const row = add(c, el('button', 'pmx pmx-row' + (i === vs.projSel ? ' sel' : '') + (kid ? ' pmx-kid' : '')));
      const lab = add(row, el('div', 'pmx-lab'));
      add(lab, el('b', null, it.label));
      const sub = it.current ? (pr.ngung ? 'dùng lại liều cũ' : 'đang dùng') : (i === vs.projSel ? 'đang xem' : '');
      if (sub) add(lab, el('span', null, sub));
      if (kid) { const v = this.mgkgDay(it.dose, it.tau); add(row, el('div', 'pmx-mk', v == null ? '--' : this.vi(v, 1))); }
      cols.forEach((o) => { const d = it.days[o.i]; add(row, el('div', 'pchip st-' + d.status, d.auc + (d.first ? sao : ''))); });
      add(row, el('div', 'pchip solid st-' + it.ss.status, it.ss.text));
      row.addEventListener('click', (ev) => { ev.preventDefault(); vs.projSel = i; redraw(); });
    });
    const anyRange = items.some((it) => it.ss.range);
    ui.hint(c, 'Nền xanh: 400–600 · đỏ: > 600 · vàng: < 400. Bấm 1 dòng để xem chi tiết từng ngày.' +
      (sao ? '\n* Ngày đầu dùng lại, chưa đủ 24 h có thuốc.' : '') +
      (anyRange ? '\nτ không chia hết 24 h: AUC mỗi ngày khác nhau — cột «Cân bằng» ghi khoảng thấp nhất–cao nhất.' : '')).style.whiteSpace = 'pre-line';
  },
  detail(p, pr) {
    const vs = App.vs, items = pr.items || [];
    const it = items[Math.min(Math.max(vs.projSel || 0, 0), items.length - 1)];
    const c = ui.card(p, 10);
    ui.header(c, `Chi tiết: ${it.label}, Tinf ${g(it.tinf)} h`);
    ui.hint(c, 'Liều đầu của phác đồ: ' + it.start);
    add(c, el('div', 'pban st-' + it.tone, it.summary));
    const tb = add(c, el('div', 'pdt'));
    const hd = add(tb, el('div', 'pdt-row pdt-h'));
    ['Ngày (0h–24h)', 'AUC24h', 'Cmin', 'Đánh giá'].forEach((t) => add(hd, el('div', null, t)));
    it.rows.forEach((d, i) => {
      const r = add(tb, el('div', 'pdt-row' + (i === 0 ? ' tdm' : '')));
      const l = add(r, el('div', 'pdt-lab')); add(l, el('b', null, d.label)); add(l, el('span', null, d.date));
      add(r, el('div', 'pdt-auc st-' + d.status, d.auc));
      add(r, el('div', 'pdt-num', d.cmin));
      const cc = add(r, el('div')); add(cc, el('span', 'pchip ' + (d.status === 'high' ? 'solid ' : '') + 'st-' + d.status, d.status_vi));
    });
    const rs = add(tb, el('div', 'pdt-row ss'));
    add(rs, el('div', 'pdt-lab', null)).appendChild(el('b', null, 'Khi cân bằng'));
    add(rs, el('div', 'pdt-auc big st-' + it.ss.status, it.ss.text));
    add(rs, el('div', 'pdt-num', ''));
    const cs = add(rs, el('div')); add(cs, el('span', 'pchip solid st-' + it.ss.status, it.ss.status_vi));
    ui.hint(c, 'Đạt: 400–600 · Cao: > 600 · Thấp: < 400 · Cmin: nồng độ thấp nhất trong ngày (μg/mL).' +
      (it.days.some((d) => d.first) ? ' * Ngày đầu dùng lại, chưa đủ 24 h có thuốc.' : ''));
    // ---- Cpred tai thoi diem chon
    const cc = ui.card(p, 10);
    ui.header(cc, 'Cpred tại thời điểm chọn');
    ui.hint(cc, 'Mô hình: ' + this.projLabel());                     // v0.29.0
    ui.dateTime(cc, 'Thời điểm (bỏ trống = 30 phút trước liều thứ 5 của phác đồ)', vs.target, (v) => { vs.target = v; }, true);
    const res = add(cc, ui.vbox());
    const calc = () => py('v_newdose', { new_dose: it.dose, new_tau: it.tau, new_tinf: it.tinf, target: vs.target, model: vs.projModel, start: pr.start_req, current: it.current }, (r) => {
      res.innerHTML = ''; vs.newRes = r;
      if (!r.ok) { ui.text(res, r.message || '', 14, Col.amber); return; }
      ui.metrics(res, [['Cpred dự đoán (μg/mL)', String(r.cpred ?? '')]]);
      ui.text(res, r.cpred_note || '', 12, Col.muted, false, 6);
    });
    ui.button(cc, 'Tính Cpred', Col.blue, 8, calc);
    calc();
  },
  hist: null, delStatus: null,
  buildSave(p) {
    const vs = App.vs;
    // bước này chỉ xem / xóa lịch sử (v0.31.0: nút lưu ở cuối bước «Liều mới & dự đoán»)
    ui.hint(p, 'Lưu kết quả ở cuối bước «Liều mới & dự đoán» (nút 💾).');
    const hc = ui.card(p, 8);
    ui.header(hc, `📋 Lịch sử kết quả TDM (MSYT ${vs.msyt || '—'})`);
    this.hist = add(hc, ui.vbox());
    this.renderHistory();
    const r = ui.row(hc);
    ui.smallButton(r, '↻ Tải lại', Col.gray, () => this.loadHistory());
    ui.smallButton(r, '🗑 Xóa các dòng đã chọn', Col.red, () => this.deleteSelected());
    this.delStatus = ui.status(hc);
    if (vs.history === null && vs.msyt) this.loadHistory();
  },
  loadHistory() {
    const vs = App.vs;
    if (!vs.msyt) return;
    py('v_history', { msyt: vs.msyt }, (r) => { vs.history = r.history || []; vs.selected = new Set(); this.renderHistory(); });
  },
  renderHistory() {
    const vs = App.vs, box = this.hist;
    box.innerHTML = '';
    const h = vs.history;
    if (!Array.isArray(h) || !h.length) { ui.hint(box, 'Chưa có kết quả nào.'); return; }
    h.forEach((o, i) => {
      const d = (k, n) => (o[k] === null || o[k] === undefined) ? '--' : num(Number(o[k]), n);
      const cb = ui.check(box, `${o.date || ''}${o.saved_at ? ' (lưu ' + o.saved_at + ')' : ''} · ${o.method || ''}\nCL ${d('cl', 4)} · Vc ${d('vc', 2)} · Vp ${d('vp', 2)} · AUC24h cân bằng ${d('auc', 2)}`, vs.selected.has(i),
        (b) => { if (b) vs.selected.add(i); else vs.selected.delete(i); });
      cb.parentNode.style.whiteSpace = 'pre-line';
    });
  },
  deleteSelected() {
    const vs = App.vs, st = this.delStatus;
    const h = vs.history;
    if (!h) return;
    const rows = [...vs.selected].sort((a, b) => a - b).map((i) => h[i]);
    if (!rows.length) { ui.setStatus(st, '⚠️ Chưa chọn dòng dữ liệu nào để xóa.', 'warn'); return; }
    const dates = rows.map((o) => `  • ${o.date} (${o.method}${o.saved_at ? ', lưu ' + o.saved_at : ''})`).join('\n');
    if (!confirm(`Bạn sắp xóa ${rows.length} lần TDM Vancomycin của bệnh nhân ${vs.msyt}:\n${dates}\n\nTiếp tục?`)) return;
    if (!confirm('⚠️ Hành động này KHÔNG THỂ HOÀN TÁC. Dữ liệu sẽ bị xóa vĩnh viễn trên Cloud.\n\nBạn có chắc chắn muốn xóa?')) return;
    py('v_delete', { msyt: vs.msyt, rows }, (r) => {
      ui.setStatus(st, r.message, r.level);
      vs.history = r.history || []; vs.selected = new Set(); vs.saveMsg = null; this.renderHistory();
    });
  },
};

// ================================================================== Tinh lieu khang sinh (KsSteps.kt)
class KsState {
  constructor() {
    this.sex = 'Nam'; this.ageMode = 'tuoi'; this.age = ''; this.birthYear = ''; this.weight = ''; this.height = '';
    this.scr = ''; this.scrUnit = 'µmol/L'; this.preterm = false; this.drug = ''; this.phaDrug = '';
    this.meta = null; this.result = null; this.syncNote = '';
  }
  json() {
    return { sex: this.sex, age_mode: this.ageMode, age: this.age, birth_year: this.birthYear, weight: this.weight,
      height: this.height, scr: this.scr, scr_unit: this.scrUnit, preterm: this.preterm, drug: this.drug };
  }
  ageNow() {
    if (this.ageMode === 'nam_sinh') { const y = parseInt(this.birthYear.trim(), 10); return isNaN(y) ? null : new Date().getFullYear() - y; }
    return toNum(this.age);
  }
}

/** Dong bo bang lieu: doc ban sao MA HOA tren may -> ks_sync (hoi may chu co ban moi) -> luu lai neu co -> ks_meta. */
function syncKs(done) {
  Secure.load('ks_data').then((cached) => {
    py('ks_sync', { cached: cached || '' }, (s) => {
      const after = () => py('ks_meta', {}, (m) => done(m, s));
      if (s.changed && s.data) Secure.save('ks_data', s.data).then(after); else after();
    });
  });
}

const KsSteps = {
  drugBox: null, resBox: null, status: null, drugGroup: '',
  steps() { return [{ title: 'Tính liều kháng sinh', build: this.build.bind(this) }]; },
  build(p) {
    const st = App.ks || (App.ks = new KsState());
    const c = ui.card(p);
    ui.header(c, '👤 Thông tin người bệnh');
    ui.choice(c, 'Giới tính', ['Nam', 'Nữ'], st.sex, (_, v) => { st.sex = v; this.dirty(); });
    ui.choice(c, 'Nhập theo', ['Tuổi', 'Năm sinh'], st.ageMode === 'tuoi' ? 'Tuổi' : 'Năm sinh', (i) => { st.ageMode = i === 0 ? 'tuoi' : 'nam_sinh'; this.dirty(); redraw(); });
    if (st.ageMode === 'tuoi') ui.field(c, 'Tuổi (năm)', st.age, (v) => { st.age = v; this.dirty(); this.refreshDrugs(); });
    else ui.field(c, 'Năm sinh', st.birthYear, (v) => { st.birthYear = v; this.dirty(); this.refreshDrugs(); }, { hint: 'VD 1955' });
    const r1 = ui.row(c);
    ui.field(ui.cell(r1), 'Cân nặng (kg)', st.weight, (v) => { st.weight = v; this.dirty(); });
    ui.field(ui.cell(r1), 'Chiều cao (cm)', st.height, (v) => { st.height = v; this.dirty(); });
    const r2 = ui.row(c);
    ui.field(ui.cell(r2, 1.4), 'Creatinin huyết thanh (SCr)', st.scr, (v) => { st.scr = v; this.dirty(); });
    ui.choice(ui.cell(r2, 1), 'Đơn vị SCr', ['µmol/L', 'mg/dL'], st.scrUnit, (_, v) => { st.scrUnit = v; this.dirty(); });
    const c2 = ui.card(p, 10);
    ui.header(c2, '💊 Kháng sinh');
    this.drugBox = add(c2, ui.vbox());
    this.drugGroup = '';
    this.status = ui.status(p);
    ui.button(p, '🧮 TÍNH', Col.blue, 10, () => this.compute());
    this.resBox = add(p, ui.vbox());
    ui.hint(p, 'Người ≥ 18 tuổi: Cockcroft–Gault; dưới 18 tuổi: Schwartz. Công thức và chế độ liều giữ nguyên file Excel «Tính liều và CN thận» của tổ Dược lâm sàng (Globalrph, MDCalc, UpToDate, Sanford, QĐ 2671/QĐ-BYT, Dược thư QG 2022, tờ HDSD). Không lưu dữ liệu người bệnh.');
    const lookBox = add(p, ui.vbox());
    const srcBox = add(p, ui.vbox());
    if (!st.meta) syncKs((m, s) => {
      if (m.ok) { st.meta = m; st.syncNote = s.note || ''; this.refreshDrugs(); this.phaLookup(lookBox); this.source(srcBox); }
      else ui.setStatus(this.status, m.message, 'error');
    });
    else { this.refreshDrugs(); this.phaLookup(lookBox); this.source(srcBox); }
    if (st.result) this.show(st.result);
  },
  source(p) {
    const st = App.ks;
    p.innerHTML = '';
    if (!st.meta) return;
    const t = ui.hint(p, '\n📚 ' + (st.meta.source_note || '') + (st.syncNote ? '\n⚠️ ' + st.syncNote : ''));
    t.style.whiteSpace = 'pre-line';
    ui.smallButton(p, '🔄 Tải lại bảng liều', Col.gray, () => { st.meta = null; st.result = null; this.drugGroup = ''; redraw(); });
  },
  dirty() { if (App.ks) App.ks.result = null; if (this.resBox) this.resBox.innerHTML = ''; },
  refreshDrugs() {
    const st = App.ks;
    const m = st.meta;
    if (!m) return;
    const age = st.ageNow();
    const group = age === null ? '?' : age >= 18 ? 'adult' : age < 1 ? 'infant' : 'ped';
    if (group === this.drugGroup) return;
    this.drugGroup = group;
    const box = this.drugBox;
    box.innerHTML = '';
    if (group === '?') { ui.hint(box, 'Nhập tuổi hoặc năm sinh để hiện danh sách kháng sinh.'); return; }
    const list = jsonList(group === 'adult' ? m.adult_drugs : m.ped_drugs);
    if (!list.includes(st.drug)) st.drug = '';
    ui.hint(box, group === 'adult' ? `Bảng liều người lớn (${list.length} thuốc)` : `Bảng liều trẻ em (${list.length} thuốc)`);
    if (group === 'infant') ui.check(box, 'Trẻ sinh non (dưới 1 tuổi)', st.preterm, (b) => { st.preterm = b; this.dirty(); });
    const opts = ['— Chọn kháng sinh —'].concat(list);
    ui.choice(box, 'Thuốc', opts, st.drug || opts[0], (i, v) => { st.drug = i === 0 ? '' : v; this.dirty(); if (st.drug) this.compute(); });
  },
  compute() {
    const st = App.ks;
    py('ks_calc', st.json(), (r) => {
      if (!r.ok) { st.result = null; this.resBox.innerHTML = ''; ui.setStatus(this.status, r.message, r.level || 'error'); return; }
      st.result = r; this.show(r);
    });
  },
  show(r) {
    const box = this.resBox;
    box.innerHTML = '';
    const w = jsonList(r.warnings);
    ui.setStatus(this.status, w.map((x) => '⚠️ ' + x).join('\n'), w.length ? 'warn' : 'info');
    this.status.style.whiteSpace = 'pre-line';
    const c = ui.card(box, 10);
    ui.header(c, '🩺 Chức năng thận');
    ui.hint(c, (r.formula || '') + (r.age_note ? ' · ' + r.age_note : '') + ` · SCr = ${num(r.scr_umol, 2)} µmol/L`);
    if (Array.isArray(r.cards)) ui.metrics(c, r.cards.map((x) => [x[0], x[1]]));
    const d = r.dose;
    const c2 = ui.card(box, 10);
    if (!d) { ui.hint(c2, 'Chọn kháng sinh để xem chế độ liều.'); return; }
    ui.header(c2, '💊 ' + d.drug);
    ui.text(c2, d.text, 18, Col.blue, true, 6).style.whiteSpace = 'pre-line';   // v0.12.0: LD / MD tren 2 dong
    const ct = d.cach_tinh;  // v0.11.0: cach tinh cho thuoc tinh theo mg/kg
    if (ct) {
      ui.text(c2, '🧮 Cách tính', 15, Col.text, true, 10);
      [['Cân nặng tính liều', 'can_nang'], ['Mức liều', 'muc_lieu'], ['Áp dụng khi', 'crcl'], ['Khoảng đưa liều', 'khoang']]
        .forEach(([lbl, k]) => { if (ct[k]) ui.text(c2, `• ${lbl}: ${ct[k]}`, 14, Col.text, false, 3).style.whiteSpace = 'pre-line'; });
    } else if (d.dong) ui.hint(c2, 'Áp dụng dòng: ' + d.dong);
    if (d.ghi_chu) ui.text(c2, '📝 ' + d.ghi_chu, 14, Col.amber, false, 4);
    ui.text(c2, '📖 Nguồn tham khảo: ' + (d.nguon || 'Dược lâm sàng PNT'), 13, Col.muted, false, 6);
    ui.text(c2, '💧 Cách pha truyền', 15, Col.text, true, 14);
    this.phaRows(c2, d.pha_truyen);
  },
  phaRows(parent, rows) {
    if (!Array.isArray(rows) || !rows.length) { ui.hint(parent, 'Chưa có dữ liệu pha truyền cho thuốc này.'); return; }
    rows.forEach((o) => {
      ui.text(parent, '• ' + (o.lieu || ''), 14, Col.green, true, 8);
      const t = ui.text(parent, o.huong_dan || '', 14, Col.text, false, 2);
      t.style.whiteSpace = 'pre-line';
    });
  },
  phaLookup(p) {
    const st = App.ks;
    const m = st.meta;
    if (!m) return;
    const c = ui.card(p, 14);
    ui.header(c, '📋 Tra cứu cách pha truyền');
    const list = jsonList(m.pha_drugs);
    const opts = ['— Chọn thuốc —'].concat(list);
    let box;
    const load = () => py('ks_pha', { drug: st.phaDrug }, (r) => { box.innerHTML = ''; this.phaRows(box, r.rows); });
    ui.choice(c, `Thuốc (${list.length})`, opts, st.phaDrug || opts[0], (i, v) => { st.phaDrug = i === 0 ? '' : v; box.innerHTML = ''; if (st.phaDrug) load(); });
    box = add(c, ui.vbox());
    if (st.phaDrug) load();
  },
};

// ================================================================== khoi dong
$('back').addEventListener('click', back);
$('next').addEventListener('click', next);
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register(BASE + 'sw.js').catch(() => {});
}
if (!CFG.url || !CFG.key) {
  page('TDM Aminoglycosid', 'Lỗi cấu hình', false);
  ui.text($('body'), '❌ Bản build này chưa có địa chỉ máy chủ (thiếu config.js).', 15, Col.red);
} else tryResume();
