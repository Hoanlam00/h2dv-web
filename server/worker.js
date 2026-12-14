// =============================================================================
// h2dv.site – máy chủ bán skill (Cloudflare Worker)
// Thanh toán chuyển khoản qua SePay (webhook) → tự mở link tải, tự đếm suất.
//
// Cần gắn trong Cloudflare (Settings → Bindings / Variables and Secrets):
//   DB         : D1 database   (bảng tự tạo ở lần chạy đầu)
//   FILES      : KV namespace  (chứa file plugin .zip, tải lên qua trang /admin)
//   SEPAY_SECRET : Secret – "Secret Key" của webhook SePay (kiểu xác thực HMAC-SHA256)
//   ADMIN_KEY    : Secret – mật khẩu trang /admin do bạn tự đặt
//   VA_NUMBER    : Text   – số tài khoản ảo (VA) BIDV do SePay cấp
// =============================================================================

// ---- Danh sách skill đang bán. Sửa ở đây khi thêm skill / đổi giá / đổi số suất.
const PLUGINS = {
  quansu: { title: 'Quân Sự Studio', price: 99000, max: 15, soldStart: 7, file: 'quansu-studio-plugin.zip' },
  // vidu_mienphi: { title: 'Skill miễn phí', price: 0, max: 0, soldStart: 0, file: 'vidu.zip' },  // max 0 = không giới hạn
};

const BANK = { short: 'BIDV', name: 'BIDV', holder: 'PHAN VAN HOAN' };
const CODE_PREFIX = 'QS';          // mã đơn: QS + 6 số, ví dụ QS482913 (đặt cùng tiền tố trong SePay → Cấu trúc mã thanh toán)
const HOLD_MINUTES = 15;           // giữ suất cho đơn chưa thanh toán trong 15 phút

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS } });
const now = () => Date.now();

let schemaReady = false;
async function schema(env) {
  if (schemaReady) return;
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS counters (plugin TEXT PRIMARY KEY, sold INTEGER NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS orders (code TEXT PRIMARY KEY, plugin TEXT NOT NULL, amount INTEGER NOT NULL,
      status TEXT NOT NULL, token TEXT, created INTEGER NOT NULL, expires INTEGER NOT NULL, paid INTEGER, tx_id INTEGER)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS txs (id INTEGER PRIMARY KEY, code TEXT, amount INTEGER, content TEXT, at INTEGER)`),
  ]);
  for (const [id, p] of Object.entries(PLUGINS)) {
    await env.DB.prepare(`INSERT OR IGNORE INTO counters (plugin, sold) VALUES (?, ?)`).bind(id, p.soldStart || 0).run();
  }
  schemaReady = true;
}

async function stock(env, id) {
  const p = PLUGINS[id];
  const sold = (await env.DB.prepare(`SELECT sold FROM counters WHERE plugin = ?`).bind(id).first('sold')) || 0;
  const held = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM orders WHERE plugin = ? AND status = 'pending' AND expires > ?`).bind(id, now()).first('n')) || 0;
  const left = p.max ? Math.max(0, p.max - sold) : null;
  return { id, title: p.title, price: p.price, max: p.max, sold, held, left, soldOut: p.max ? sold >= p.max : false, canBuy: p.max ? sold + held < p.max : true };
}

const rand = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
const qrUrl = (env, amount, code) => `https://qr.sepay.vn/img?acc=${encodeURIComponent(env.VA_NUMBER)}&bank=${BANK.short}&amount=${amount}&des=${encodeURIComponent(code)}`;

async function createOrder(env, id) {
  const p = PLUGINS[id];
  if (!p) return json({ error: 'Không có skill này' }, 404);
  if (p.price === 0) return json({ free: true, download: `/dl/free/${id}` });
  const st = await stock(env, id);
  if (st.soldOut) return json({ error: 'Đã bán hết', soldOut: true }, 409);
  if (!st.canBuy) return json({ error: 'Các suất cuối đang có người thanh toán, vui lòng thử lại sau ít phút', busy: true }, 409);
  let code;
  for (let i = 0; i < 5; i++) {
    code = CODE_PREFIX + String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
    const r = await env.DB.prepare(`INSERT OR IGNORE INTO orders (code, plugin, amount, status, created, expires) VALUES (?, ?, ?, 'pending', ?, ?)`)
      .bind(code, id, p.price, now(), now() + HOLD_MINUTES * 60000).run();
    if (r.meta.changes) break;
  }
  return json({ code, amount: p.price, bank: BANK.name, holder: BANK.holder, account: env.VA_NUMBER, qr: qrUrl(env, p.price, code), expires: now() + HOLD_MINUTES * 60000 });
}

async function orderStatus(env, code) {
  const o = await env.DB.prepare(`SELECT * FROM orders WHERE code = ?`).bind(code.toUpperCase()).first();
  if (!o) return json({ error: 'Không tìm thấy đơn' }, 404);
  let status = o.status;
  if (status === 'pending' && o.expires < now()) status = 'expired';   // vẫn nhận tiền nếu chuyển muộn mà còn suất
  return json({ code: o.code, plugin: o.plugin, title: PLUGINS[o.plugin]?.title, amount: o.amount, status, download: o.status === 'paid' ? `/dl/${o.token}` : null });
}

// ---- SePay webhook (HMAC-SHA256: header X-SePay-Signature = "sha256=" + hex(HMAC(secret, timestamp + "." + rawBody)))
async function verifySepay(req, env, raw) {
  const sig = req.headers.get('X-SePay-Signature') || '';
  const ts = parseInt(req.headers.get('X-SePay-Timestamp') || '0', 10);
  if (!env.SEPAY_SECRET || !ts || Math.abs(Math.floor(now() / 1000) - ts) > 300) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.SEPAY_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${ts}.${raw}`));
  const expected = 'sha256=' + [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
  if (expected.length !== sig.length) return false;
  let diff = 0; for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

async function webhook(req, env) {
  const raw = await req.text();
  if (!(await verifySepay(req, env, raw))) return json({ success: false, message: 'Invalid signature' }, 401);
  const t = JSON.parse(raw);
  if (t.transferType !== 'in') return json({ success: true });
  // chống xử lý trùng (SePay có thể gửi lại cùng giao dịch)
  const ins = await env.DB.prepare(`INSERT OR IGNORE INTO txs (id, code, amount, content, at) VALUES (?, ?, ?, ?, ?)`)
    .bind(t.id, t.code ?? null, t.transferAmount, String(t.content || '').slice(0, 300), now()).run();
  if (!ins.meta.changes) return json({ success: true });
  const re = new RegExp(CODE_PREFIX + '\\s?(\\d{6})', 'i');
  const m = (t.code && re.exec(t.code)) || re.exec(t.content || '') || re.exec(t.description || '');
  if (!m) return json({ success: true });                       // tiền vào không thuộc đơn nào
  const code = CODE_PREFIX + m[1];
  const o = await env.DB.prepare(`SELECT * FROM orders WHERE code = ?`).bind(code).first();
  if (!o || o.status === 'paid') return json({ success: true });
  if (t.transferAmount < o.amount) {
    await env.DB.prepare(`UPDATE orders SET status = 'thieu_tien', tx_id = ? WHERE code = ?`).bind(t.id, code).run();
    return json({ success: true });
  }
  const p = PLUGINS[o.plugin];
  // tăng số đã bán (chỉ khi còn suất) – một câu lệnh, không bị tranh chấp
  const inc = await env.DB.prepare(`UPDATE counters SET sold = sold + 1 WHERE plugin = ? AND (? = 0 OR sold < ?)`).bind(o.plugin, p.max, p.max).run();
  if (!inc.meta.changes) {
    await env.DB.prepare(`UPDATE orders SET status = 'het_suat', tx_id = ? WHERE code = ?`).bind(t.id, code).run();
    return json({ success: true });
  }
  await env.DB.prepare(`UPDATE orders SET status = 'paid', paid = ?, tx_id = ?, token = ? WHERE code = ?`).bind(now(), t.id, rand(24), code).run();
  return json({ success: true });
}

async function serveFile(env, id) {
  const p = PLUGINS[id];
  const data = p && (await env.FILES.get('file:' + id, 'arrayBuffer'));
  if (!data) return new Response('Chưa có file plugin. Liên hệ Zalo 0849.840.999.', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...CORS } });
  return new Response(data, { headers: { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${p.file}"`, ...CORS } });
}

// ---- Trang quản trị: tải file plugin lên, chỉnh số đã bán, xem đơn
const ADMIN_HTML = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>h2dv admin</title>
<style>body{font-family:system-ui;max-width:760px;margin:30px auto;padding:0 16px}fieldset{margin:0 0 18px;border:1px solid #ccc;border-radius:10px;padding:14px}input,select,button{font-size:15px;padding:6px;margin:4px 0}table{border-collapse:collapse;width:100%;font-size:13px}td,th{border-bottom:1px solid #eee;padding:5px;text-align:left}</style>
<h2>h2dv.site – quản trị</h2>
<p>Mật khẩu quản trị: <input id="k" type="password"> <button onclick="load()">Xem</button></p>
<fieldset><legend>Tải file plugin (.zip)</legend><select id="p1">${Object.keys(PLUGINS).map((k) => `<option>${k}</option>`).join('')}</select> <input id="f" type="file" accept=".zip"> <button onclick="up()">Tải lên</button> <span id="r1"></span></fieldset>
<fieldset><legend>Sửa số suất đã bán</legend><select id="p2">${Object.keys(PLUGINS).map((k) => `<option>${k}</option>`).join('')}</select> đã bán <input id="s" type="number" min="0" style="width:80px"> <button onclick="setSold()">Lưu</button> <span id="r2"></span></fieldset>
<div id="out"></div>
<script>
const K=()=>document.getElementById('k').value;
async function up(){const f=document.getElementById('f').files[0];if(!f)return;const r=await fetch('/admin/upload?plugin='+p1.value,{method:'POST',headers:{'X-Admin-Key':K()},body:f});r1.textContent=await r.text();}
async function setSold(){const r=await fetch('/admin/sold',{method:'POST',headers:{'X-Admin-Key':K(),'Content-Type':'application/json'},body:JSON.stringify({plugin:p2.value,sold:+s.value})});r2.textContent=await r.text();load();}
async function load(){const r=await fetch('/admin/orders',{headers:{'X-Admin-Key':K()}});if(!r.ok){out.textContent='Sai mật khẩu';return;}const d=await r.json();
out.innerHTML='<h3>Suất</h3>'+d.stock.map(x=>x.title+': đã bán '+x.sold+(x.max?'/'+x.max:'')+(x.held?' · đang giữ '+x.held:'')+' · file: '+(x.file?'có':'CHƯA CÓ')).join('<br>')+
'<h3>Đơn gần đây</h3><table><tr><th>Mã</th><th>Skill</th><th>Tiền</th><th>Trạng thái</th><th>Tạo lúc</th></tr>'+d.orders.map(o=>'<tr><td>'+o.code+'</td><td>'+o.plugin+'</td><td>'+o.amount+'</td><td>'+o.status+'</td><td>'+new Date(o.created).toLocaleString('vi-VN')+'</td></tr>').join('')+'</table>';}
</script>`;

async function admin(req, env, url) {
  if (url.pathname === '/admin') return new Response(ADMIN_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  if (!env.ADMIN_KEY || req.headers.get('X-Admin-Key') !== env.ADMIN_KEY) return new Response('Sai mật khẩu', { status: 401 });
  if (url.pathname === '/admin/upload' && req.method === 'POST') {
    const id = url.searchParams.get('plugin');
    if (!PLUGINS[id]) return new Response('Không có skill này', { status: 404 });
    const buf = await req.arrayBuffer();
    await env.FILES.put('file:' + id, buf);
    return new Response(`Đã lưu file cho ${id} (${Math.round(buf.byteLength / 1024)} KB)`);
  }
  if (url.pathname === '/admin/sold' && req.method === 'POST') {
    const { plugin, sold } = await req.json();
    if (!PLUGINS[plugin] || !(sold >= 0)) return new Response('Sai dữ liệu', { status: 400 });
    await env.DB.prepare(`UPDATE counters SET sold = ? WHERE plugin = ?`).bind(Math.floor(sold), plugin).run();
    return new Response('Đã lưu');
  }
  if (url.pathname === '/admin/orders') {
    const orders = (await env.DB.prepare(`SELECT code, plugin, amount, status, created FROM orders ORDER BY created DESC LIMIT 100`).all()).results;
    const st = [];
    for (const id of Object.keys(PLUGINS)) st.push({ ...(await stock(env, id)), file: !!(await env.FILES.get('file:' + id, 'stream')) });
    return json({ stock: st, orders });
  }
  return new Response('Not found', { status: 404 });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    try {
      await schema(env);
      const p = url.pathname;
      if (p === '/api/plugins') return json(await Promise.all(Object.keys(PLUGINS).map((id) => stock(env, id))));
      if (p === '/api/orders' && req.method === 'POST') { const b = await req.json().catch(() => ({})); return createOrder(env, b.plugin); }
      if (p.startsWith('/api/orders/')) return orderStatus(env, decodeURIComponent(p.slice(12)));
      if (p === '/webhook/sepay' && req.method === 'POST') return webhook(req, env);
      if (p.startsWith('/dl/free/')) { const id = p.slice(9); return PLUGINS[id]?.price === 0 ? serveFile(env, id) : new Response('Skill này không miễn phí', { status: 403 }); }
      if (p.startsWith('/dl/')) {
        const o = await env.DB.prepare(`SELECT plugin FROM orders WHERE token = ? AND status = 'paid'`).bind(p.slice(4)).first();
        return o ? serveFile(env, o.plugin) : new Response('Link tải không hợp lệ', { status: 403 });
      }
      if (p.startsWith('/admin')) return admin(req, env, url);
      return json({ ok: true, service: 'h2dv.site skill shop' });
    } catch (e) {
      return json({ error: 'Lỗi máy chủ', detail: String(e && e.message || e) }, 500);
    }
  },
};
