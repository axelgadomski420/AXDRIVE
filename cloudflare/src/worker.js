/**
 * Częstuj — sklep dropshippingowy ekosystemu LUMEN, oparty o ofertę
 * Auto Partner SA. Cloudflare Worker + D1 + R2.
 * Marka sklepu: Częstuj (decyzja właściciela 2026-12-16, domena
 * docelowa czestuj.pl). Nazwa techniczna aplikacji, Workera i bazy
 * pozostaje „axdrive" jako historia projektu (jak @radar/* w CORE).
 *
 * Zasady (właściciel, MEMORY.md): zero atrap — brak konfiguracji to
 * nazwany stan (autopartner_unconfigured / core_unconfigured /
 * admin_unconfigured), nigdy udawany sukces. Ceny liczy wyłącznie
 * deterministyczny kod w groszach (BigInt-safe int), nie model.
 * Dane wychodzą tylko do CORE (Brain API, gdy skonfigurowane) —
 * zapora wyjść jak w CORE.
 *
 * Integracja Auto Partner: kształt wg docs/autopartner-dropshipping.md.
 * AP nie publikuje dokumentacji API — kanał zamówień aktywuje się po
 * umowie właściciela i podaniu danych dostępowych (sekrety Workera:
 * AP_CLIENT_NO, AP_CLIENT_PASSWORD, AP_WS_PASSWORD). Bez nich
 * zamówienia są uczciwie kolejkowane w D1.
 */

export const APP_VERSION = '0.2.0-czestuj';

/** Tożsamość sklepu — dopisana do rejestru rodziny (lustro zasad
 * IDENTITY_REGISTRY z CORE: kontrast WCAG ≥ 4,5:1, ikona + etykieta).
 * Marka: Częstuj (2026-12-16; wcześniej AxDrive). Kolory i ikona
 * bez zmian: grafit i limonka, ⬢. */
export const IDENTITY_CZESTUJ = {
  id: 'CZESTUJ',
  namePl: 'Częstuj — części samochodowe (dropshipping Auto Partner)',
  nameEn: 'Częstuj — auto parts (Auto Partner dropshipping)',
  brandPl: 'Częstuj', brandEn: 'Czestuj', domainPl: 'czestuj.pl',
  familyPl: 'Grafit i limonka', familyEn: 'Graphite & lime', icon: '⬢',
  accentLight: '#3f6212', accentDark: '#a3e635',
  softLight: 'rgba(63, 98, 18, 0.1)', softDark: 'rgba(163, 230, 53, 0.14)',
};

/* ---------------- WCAG contrast (czysty, testowany) ---------------- */
function relLum(hex) {
  const c = hex.replace('#', '');
  const f = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(parseInt(c.slice(0, 2), 16))
       + 0.7152 * f(parseInt(c.slice(2, 4), 16))
       + 0.0722 * f(parseInt(c.slice(4, 6), 16));
}
export function contrastRatio(a, b) {
  const [l1, l2] = [relLum(a), relLum(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}

/* ---------------- Ceny: deterministyczne, grosze, int ------------- */
/** Cena sprzedaży brutto z ceny zakupu netto:
 *  netto * (1 + marża%) * (1 + VAT%) — zaokrąglenie half-up na int. */
export function salePriceGrosze(purchaseNetGrosze, marginPct, vatPct) {
  const net = BigInt(Math.trunc(purchaseNetGrosze));
  const withMargin = net * BigInt(10000 + Math.round(marginPct * 100));
  const withVat = withMargin * BigInt(10000 + Math.round(vatPct * 100));
  const denom = 100000000n;
  const rounded = (withVat + denom / 2n) / denom;
  return Number(rounded);
}
export function formatPln(grosze) {
  const zl = Math.floor(grosze / 100);
  const gr = String(Math.abs(grosze % 100)).padStart(2, '0');
  return `${zl},${gr} zł`;
}

/* ---------------- Feed Auto Partner: parser (czysty) --------------- */
/** Kolumny feedu (aliasy PL/EN). AP nie publikuje formatu — feed jest
 * dedykowany po umowie; parser przyjmuje udokumentowane u integratorów
 * pola: kod towaru AP, nazwa, marka, kategoria, EAN, cena zakupu netto,
 * stan, URL zdjęcia. Cena jako "123,45" / "123.45" / grosze int. */
const FEED_ALIASES = {
  ap_code: ['kod', 'kod_ap', 'kodtowaru', 'kod_towaru', 'ap_code', 'code', 'sku'],
  name: ['nazwa', 'name', 'tytul', 'title'],
  brand: ['marka', 'brand', 'producent'],
  category: ['kategoria', 'category', 'grupa'],
  ean: ['ean', 'kod_ean'],
  purchase: ['cena', 'cena_netto', 'cena_zakupu', 'purchase_price', 'price_net'],
  stock: ['stan', 'stock', 'ilosc', 'qty', 'dostepnosc'],
  image_url: ['zdjecie', 'image', 'image_url', 'foto', 'url'],
};
function normKey(k) {
  return String(k).trim().toLowerCase().replace(/[\s-]+/g, '_')
    .replace(/[ąćęłńóśźż]/g, (ch) => ({ ą: 'a', ć: 'c', ę: 'e', ł: 'l', ń: 'n', ó: 'o', ś: 's', ź: 'z', ż: 'z' }[ch]));
}
export function parseMoneyToGrosze(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Math.round(v * 100);
  const s = String(v).trim().replace(/\s/g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  return Math.round(parseFloat(s) * 100);
}
export function parseFeed(text) {
  const errors = [];
  const rows = [];
  const trimmed = String(text || '').replace(/^﻿/, '').trim();
  if (!trimmed) return { rows, errors: ['pusty feed'] };
  let records;
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const j = JSON.parse(trimmed);
      records = Array.isArray(j) ? j : (j.products || j.items || []);
    } catch (e) { return { rows, errors: [`JSON: ${e.message}`] }; }
  } else {
    const firstLine = trimmed.split(/\r?\n/)[0];
    const delim = firstLine.includes(';') ? ';' : (firstLine.includes('\t') ? '\t' : ',');
    const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length);
    const header = lines[0].split(delim).map(normKey);
    records = lines.slice(1).map((line) => {
      const cells = line.split(delim);
      const o = {};
      header.forEach((h, i) => { o[h] = (cells[i] ?? '').trim(); });
      return o;
    });
  }
  const keyFor = {};
  for (const rec of records.slice(0, 1)) {
    for (const [field, aliases] of Object.entries(FEED_ALIASES)) {
      const found = Object.keys(rec).map(normKey).find((k) => aliases.includes(k));
      if (found) keyFor[field] = Object.keys(rec).find((k) => normKey(k) === found);
    }
  }
  if (!keyFor.ap_code || !keyFor.name || !keyFor.purchase) {
    return { rows, errors: ['feed musi mieć kolumny: kod towaru AP, nazwa, cena zakupu'] };
  }
  records.forEach((rec, idx) => {
    const get = (f) => (keyFor[f] ? rec[keyFor[f]] : undefined);
    const apCode = String(get('ap_code') ?? '').trim();
    const name = String(get('name') ?? '').trim();
    const purchase = parseMoneyToGrosze(get('purchase'));
    if (!apCode || !name || purchase === null) {
      errors.push(`wiersz ${idx + 2}: pominięty (brak kodu, nazwy albo ceny)`);
      return;
    }
    const stockRaw = get('stock');
    const stock = stockRaw === undefined || stockRaw === '' ? 0 : Math.max(0, parseInt(stockRaw, 10) || 0);
    rows.push({
      ap_code: apCode, name,
      brand: String(get('brand') ?? '').trim(),
      category: String(get('category') ?? '').trim(),
      ean: String(get('ean') ?? '').trim(),
      purchase_net_grosze: purchase, stock,
      image_url: String(get('image_url') ?? '').trim(),
    });
  });
  return { rows, errors };
}

/* ---------------- Walidacja zamówienia (czysta) -------------------- */
export function validateOrder(body) {
  const errs = [];
  const b = body || {};
  for (const f of ['buyerName', 'buyerEmail', 'buyerPhone', 'street', 'city', 'postalCode']) {
    if (!b[f] || String(b[f]).trim().length < 2) errs.push(`pole wymagane: ${f}`);
  }
  if (b.buyerEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(b.buyerEmail))) errs.push('nieprawidłowy e-mail');
  if (!Array.isArray(b.items) || b.items.length === 0) errs.push('pusty koszyk');
  else for (const it of b.items) {
    if (!it || !String(it.ap_code || '').trim()) errs.push('pozycja bez kodu AP');
    if (!Number.isInteger(it.qty) || it.qty < 1 || it.qty > 999) errs.push('nieprawidłowa ilość');
  }
  return errs;
}

/* ---------------- Stan integracji --------------------------------- */
export function integrationState(env) {
  const apConfigured = Boolean(env.AP_CLIENT_NO && env.AP_WS_PASSWORD);
  return {
    autopartner: apConfigured ? 'configured' : 'autopartner_unconfigured',
    autopartner_note: apConfigured
      ? 'Dane dostępowe obecne; kanał zamówień aktywuje się po potwierdzeniu protokołu z umowy (docs/autopartner-dropshipping.md).'
      : 'Brak umowy/danych dostępowych Auto Partner — zamówienia są kolejkowane lokalnie, nic nie jest wysyłane do AP.',
    core: env.CORE_API_KEY ? 'configured' : 'core_unconfigured',
    admin: env.ADMIN_TOKEN ? 'configured' : 'admin_unconfigured',
  };
}

/* ---------------- D1: ustawienia i katalog ------------------------ */
async function getSettings(db) {
  const row = await db.prepare(
    "SELECT margin_pct, vat_pct FROM settings WHERE id = 1").first();
  return {
    marginPct: row ? Number(row.margin_pct) : 25,
    vatPct: row ? Number(row.vat_pct) : 23,
  };
}
function publicProduct(p, s) {
  return {
    ap_code: p.ap_code, name: p.name, brand: p.brand, category: p.category,
    ean: p.ean, stock: p.stock, image_url: p.image_url,
    price_grosze: salePriceGrosze(p.purchase_net_grosze, s.marginPct, s.vatPct),
    price_label: formatPln(salePriceGrosze(p.purchase_net_grosze, s.marginPct, s.vatPct)),
  };
}
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8' },
});
const err = (code, message, status = 400) =>
  json({ success: false, error: { code, message } }, status);

async function handleApi(req, env, url) {
  const db = env.DB;
  const s = await getSettings(db);
  const path = url.pathname;

  if (path === '/api/products' && req.method === 'GET') {
    const q = (url.searchParams.get('search') || '').trim();
    const cat = (url.searchParams.get('category') || '').trim();
    const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get('limit') || '24', 10) || 24));
    let where = 'WHERE active = 1 AND stock > 0';
    const binds = [];
    if (q) { where += ' AND (name LIKE ? OR brand LIKE ? OR ap_code LIKE ? OR ean LIKE ?)'; binds.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`); }
    if (cat) { where += ' AND category = ?'; binds.push(cat); }
    const total = await db.prepare(`SELECT COUNT(*) AS n FROM products ${where}`).bind(...binds).first();
    const res = await db.prepare(
      `SELECT * FROM products ${where} ORDER BY name LIMIT ? OFFSET ?`)
      .bind(...binds, limit, (page - 1) * limit).all();
    return json({ success: true, data: {
      products: res.results.map((p) => publicProduct(p, s)),
      pagination: { page, limit, total: total.n, totalPages: Math.ceil(total.n / limit) },
    } });
  }
  const mProd = path.match(/^\/api\/products\/(.+)$/);
  if (mProd && req.method === 'GET') {
    const p = await db.prepare('SELECT * FROM products WHERE ap_code = ? AND active = 1')
      .bind(decodeURIComponent(mProd[1])).first();
    if (!p) return err('NOT_FOUND', 'Produkt niedostępny.', 404);
    return json({ success: true, data: publicProduct(p, s) });
  }
  if (path === '/api/categories' && req.method === 'GET') {
    const res = await db.prepare(
      'SELECT category, COUNT(*) AS n FROM products WHERE active = 1 AND stock > 0 AND category <> \'\' GROUP BY category ORDER BY category').all();
    return json({ success: true, data: res.results });
  }

  if (path === '/api/orders' && req.method === 'POST') {
    const body = await req.json().catch(() => null);
    const errs = validateOrder(body);
    if (errs.length) return err('VALIDATION_ERROR', errs.join('; '), 422);
    const lines = [];
    let total = 0;
    for (const it of body.items) {
      const p = await db.prepare('SELECT * FROM products WHERE ap_code = ? AND active = 1')
        .bind(String(it.ap_code)).first();
      if (!p) return err('PRODUCT_UNAVAILABLE', `Produkt ${it.ap_code} niedostępny.`, 409);
      if (p.stock < it.qty) return err('OUT_OF_STOCK', `Za mało sztuk: ${p.name} (stan ${p.stock}).`, 409);
      const price = salePriceGrosze(p.purchase_net_grosze, s.marginPct, s.vatPct);
      lines.push({ ap_code: p.ap_code, name: p.name, qty: it.qty, price_grosze: price });
      total += price * it.qty;
    }
    const state = integrationState(env);
    const status = state.autopartner === 'configured' ? 'queued_for_autopartner' : 'queued_autopartner_unconfigured';
    const ins = await db.prepare(
      `INSERT INTO orders (buyer_name, buyer_email, buyer_phone, street, city, postal_code, note, total_grosze, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`)
      .bind(body.buyerName, body.buyerEmail, body.buyerPhone, body.street, body.city,
        body.postalCode, body.note || '', total, status).first();
    for (const l of lines) {
      await db.prepare('INSERT INTO order_items (order_id, ap_code, name, qty, price_grosze) VALUES (?, ?, ?, ?, ?)')
        .bind(ins.id, l.ap_code, l.name, l.qty, l.price_grosze).run();
    }
    return json({ success: true, data: {
      orderId: ins.id, status, total_grosze: total, total_label: formatPln(total),
      note: state.autopartner === 'configured'
        ? 'Zamówienie przyjęte i zakolejkowane do kanału Auto Partner.'
        : 'Zamówienie przyjęte lokalnie. Kanał Auto Partner nie jest jeszcze skonfigurowany (brak umowy/danych dostępowych) — zamówienie czeka w kolejce i NIE zostało wysłane do AP.',
    } }, 201);
  }

  /* ----- panel właściciela (token ADMIN_TOKEN jako sekret Workera) ----- */
  if (path.startsWith('/api/admin/')) {
    if (!env.ADMIN_TOKEN) return err('ADMIN_UNCONFIGURED', 'Panel właściciela nieskonfigurowany: brak sekretu ADMIN_TOKEN na Workerze.', 503);
    if (req.headers.get('x-admin-token') !== env.ADMIN_TOKEN) return err('UNAUTHORIZED', 'Brak dostępu.', 401);
    if (path === '/api/admin/status' && req.method === 'GET') {
      const counts = await db.prepare(
        `SELECT (SELECT COUNT(*) FROM products WHERE active = 1) AS products,
                (SELECT COUNT(*) FROM orders) AS orders,
                (SELECT COUNT(*) FROM orders WHERE status LIKE 'queued%') AS queued,
                (SELECT MAX(created_at) FROM feed_imports WHERE status = 'ok') AS last_feed`).first();
      return json({ success: true, data: {
        integration: integrationState(env), settings: s, counts,
      } });
    }
    if (path === '/api/admin/settings' && req.method === 'PATCH') {
      const body = await req.json().catch(() => ({}));
      const margin = Number(body.marginPct);
      const vat = Number(body.vatPct);
      if (!Number.isFinite(margin) || margin < 0 || margin > 500) return err('VALIDATION_ERROR', 'Marża 0–500%.', 422);
      if (!Number.isFinite(vat) || vat < 0 || vat > 40) return err('VALIDATION_ERROR', 'VAT 0–40%.', 422);
      await db.prepare('UPDATE settings SET margin_pct = ?, vat_pct = ? WHERE id = 1').bind(margin, vat).run();
      return json({ success: true, data: await getSettings(db) });
    }
    if (path === '/api/admin/feed' && req.method === 'POST') {
      const text = await req.text();
      const { rows, errors } = parseFeed(text);
      if (!rows.length) return err('FEED_INVALID', errors.join('; ') || 'Brak wierszy.', 422);
      let n = 0;
      for (const r of rows) {
        await db.prepare(
          `INSERT INTO products (ap_code, name, brand, category, ean, purchase_net_grosze, stock, image_url, active, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
           ON CONFLICT(ap_code) DO UPDATE SET name = excluded.name, brand = excluded.brand,
             category = excluded.category, ean = excluded.ean,
             purchase_net_grosze = excluded.purchase_net_grosze, stock = excluded.stock,
             image_url = excluded.image_url, active = 1, updated_at = datetime('now')`)
          .bind(r.ap_code, r.name, r.brand, r.category, r.ean, r.purchase_net_grosze, r.stock, r.image_url).run();
        n += 1;
      }
      await db.prepare("INSERT INTO feed_imports (source, rows_ok, rows_err, status) VALUES ('manual', ?, ?, 'ok')")
        .bind(n, errors.length).run();
      return json({ success: true, data: { imported: n, warnings: errors } });
    }
    if (path === '/api/admin/orders' && req.method === 'GET') {
      const res = await db.prepare('SELECT * FROM orders ORDER BY id DESC LIMIT 100').all();
      return json({ success: true, data: res.results });
    }
    return err('NOT_FOUND', 'Nieznany endpoint panelu.', 404);
  }

  /* ----- czat do CORE (Brain API; uczciwy stan bez klucza) ----- */
  if (path === '/api/core/chat' && req.method === 'POST') {
    if (!env.CORE_API_KEY) {
      return json({ success: true, data: {
        state: 'core_unconfigured',
        reply: 'Czat z CORE nie jest jeszcze podłączony w sklepie Częstuj (brak klucza aplikacji CORE na Workerze). Skorzystaj z aplikacji CORE: https://core.axelgadomski.workers.dev',
      } });
    }
    const body = await req.json().catch(() => ({}));
    const r = await fetch('https://core.axelgadomski.workers.dev/v1/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${env.CORE_API_KEY}` },
      body: JSON.stringify({ message: String(body.message || ''), app: 'czestuj' }),
    }).catch(() => null);
    if (!r || !r.ok) return err('CORE_UNREACHABLE', 'CORE chwilowo nieosiągalne.', 502);
    const data = await r.json().catch(() => ({}));
    return json({ success: true, data: { state: 'ok', reply: data.reply || data.message || '' } });
  }

  return err('NOT_FOUND', 'Nieznany endpoint.', 404);
}

/* ---------------- Warstwa prezentacji (rodzina LUMEN) -------------- */
export const CLIENT_JS = `
const $ = (s) => document.querySelector(s);
const cart = JSON.parse(localStorage.getItem('czestuj_cart') || localStorage.getItem('axdrive_cart') || '[]');
function saveCart(){ localStorage.setItem('czestuj_cart', JSON.stringify(cart)); renderCart(); }
function money(g){ return (g/100).toFixed(2).replace('.', ',') + ' zł'; }
async function loadProducts(){
  const q = encodeURIComponent($('#q').value || '');
  const r = await fetch('/api/products?limit=60&search=' + q);
  const j = await r.json();
  const box = $('#products'); box.innerHTML = '';
  if(!j.data.products.length){
    box.innerHTML = '<p class="mut">Brak produktów w katalogu. Oferta pojawi się po imporcie feedu Auto Partner przez właściciela.</p>';
    return;
  }
  for(const p of j.data.products){
    const d = document.createElement('article'); d.className = 'card';
    d.innerHTML = '<h3></h3><p class="mut brand"></p><p class="price"></p><p class="mut stock"></p><button>Dodaj do koszyka</button>';
    d.querySelector('h3').textContent = p.name;
    d.querySelector('.brand').textContent = (p.brand || '') + ' · kod AP: ' + p.ap_code;
    d.querySelector('.price').textContent = p.price_label;
    d.querySelector('.stock').textContent = 'Stan: ' + p.stock + ' szt.';
    d.querySelector('button').onclick = () => { cart.push({ap_code: p.ap_code, qty: 1, name: p.name, price_grosze: p.price_grosze}); saveCart(); };
    box.appendChild(d);
  }
}
function renderCart(){
  const box = $('#cart-items'); box.innerHTML = '';
  let total = 0;
  cart.forEach((it, i) => {
    total += it.price_grosze * it.qty;
    const row = document.createElement('div'); row.className = 'cart-row';
    row.innerHTML = '<span></span><span></span><button>Usuń</button>';
    row.children[0].textContent = it.name + ' × ' + it.qty;
    row.children[1].textContent = money(it.price_grosze * it.qty);
    row.querySelector('button').onclick = () => { cart.splice(i, 1); saveCart(); };
    box.appendChild(row);
  });
  $('#cart-total').textContent = money(total);
  $('#cart-count').textContent = cart.length;
}
async function checkout(ev){
  ev.preventDefault();
  const f = ev.target;
  const body = { buyerName: f.buyerName.value, buyerEmail: f.buyerEmail.value,
    buyerPhone: f.buyerPhone.value, street: f.street.value, city: f.city.value,
    postalCode: f.postalCode.value, note: f.note.value,
    items: cart.map((i) => ({ ap_code: i.ap_code, qty: i.qty })) };
  const r = await fetch('/api/orders', { method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body) });
  const j = await r.json();
  const msg = $('#order-msg');
  if(j.success){ msg.textContent = 'Zamówienie nr ' + j.data.orderId + ' przyjęte (' + j.data.total_label + '). ' + j.data.note; cart.length = 0; saveCart(); }
  else msg.textContent = 'Błąd: ' + j.error.message;
}
async function sendChat(ev){
  ev.preventDefault();
  const inp = $('#chat-input'); const log = $('#chat-log');
  const r = await fetch('/api/core/chat', { method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({ message: inp.value }) });
  const j = await r.json();
  const p = document.createElement('p');
  p.textContent = (j.data && j.data.reply) ? j.data.reply : 'Brak odpowiedzi.';
  log.appendChild(p); inp.value = '';
}
document.addEventListener('DOMContentLoaded', () => {
  loadProducts(); renderCart();
  $('#search-btn').onclick = loadProducts;
  $('#checkout-form').addEventListener('submit', checkout);
  $('#chat-form').addEventListener('submit', sendChat);
  $('#chat-toggle').onclick = () => { $('#chat-panel').classList.toggle('open'); };
});
`;

function pageShell(title, body) {
  const idn = IDENTITY_CZESTUJ;
  return `<!doctype html>
<html lang="pl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} — Częstuj</title>
<style>
:root{ --acc:${idn.accentLight}; --soft:${idn.softLight}; --bg:#f6f7f9; --panel:#fff; --line:#c9d2de; --txt:#131720; --mut:#4d5665; }
@media (prefers-color-scheme: dark){ :root{ --acc:${idn.accentDark}; --soft:${idn.softDark}; --bg:#0b0e13; --panel:#12161d; --line:#2b3648; --txt:#eef3f9; --mut:#a9b6c6; } }
*{box-sizing:border-box} body{margin:0;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;background:var(--bg);color:var(--txt)}
header{display:flex;align-items:center;gap:.6rem;padding:.9rem 1.2rem;border-bottom:1px solid var(--line);background:var(--panel)}
.logo{font-size:1.4rem;color:var(--acc)} h1{font-size:1.15rem;margin:0} .tag{color:var(--mut);font-size:.85rem}
main{max-width:1080px;margin:0 auto;padding:1.2rem}
.bar{display:flex;gap:.5rem;margin-bottom:1rem} input,textarea{padding:.55rem .7rem;border:1px solid var(--line);border-radius:.6rem;background:var(--panel);color:var(--txt);width:100%}
button{background:var(--acc);color:#fff;border:0;border-radius:.6rem;padding:.55rem .9rem;cursor:pointer;font-weight:600}
@media (prefers-color-scheme: dark){ button{color:#131720} }
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:1rem}
.card{background:var(--panel);border:1px solid var(--line);border-radius:.9rem;padding:1rem}
.card h3{margin:.2rem 0;font-size:1rem} .price{font-size:1.15rem;font-weight:700;color:var(--acc)} .mut{color:var(--mut)}
section.panel{background:var(--panel);border:1px solid var(--line);border-radius:.9rem;padding:1rem;margin-top:1.2rem}
.cart-row{display:flex;justify-content:space-between;gap:.6rem;padding:.3rem 0;border-bottom:1px dashed var(--line)}
form .row{display:grid;grid-template-columns:1fr 1fr;gap:.6rem;margin-bottom:.6rem}
#chat-panel{position:fixed;right:1rem;bottom:4.6rem;width:min(92vw,360px);background:var(--panel);border:1px solid var(--line);border-radius:1rem;padding:1rem;display:none;box-shadow:0 12px 32px rgba(0,0,0,.25)}
#chat-panel.open{display:block} #chat-toggle{position:fixed;right:1rem;bottom:1rem;border-radius:999px}
footer{padding:1.2rem;color:var(--mut);font-size:.85rem;text-align:center}
a{color:var(--acc)}
</style></head><body>${body}</body></html>`;
}

function storefrontPage(state) {
  const body = `
<header><span class="logo">${IDENTITY_CZESTUJ.icon}</span>
<div><h1>Częstuj</h1><div class="tag">Części samochodowe — częstuj się · dropshipping Auto Partner · rodzina LUMEN</div></div>
<span style="margin-left:auto" class="tag">Koszyk: <b id="cart-count">0</b></span></header>
<main>
<div class="bar"><input id="q" type="search" placeholder="Szukaj części: nazwa, marka, kod AP, EAN…"><button id="search-btn">Szukaj</button></div>
<div id="products" class="grid"></div>
<section class="panel"><h2>Koszyk i zamówienie</h2>
<div id="cart-items"></div>
<p>Razem: <b id="cart-total">0,00 zł</b></p>
<form id="checkout-form">
<div class="row"><input name="buyerName" placeholder="Imię i nazwisko" required><input name="buyerEmail" type="email" placeholder="E-mail" required></div>
<div class="row"><input name="buyerPhone" placeholder="Telefon" required><input name="postalCode" placeholder="Kod pocztowy" required></div>
<div class="row"><input name="street" placeholder="Ulica i numer" required><input name="city" placeholder="Miejscowość" required></div>
<div class="row"><input name="note" placeholder="Uwagi (opcjonalnie)"><span></span></div>
<button type="submit">Złóż zamówienie</button>
<p id="order-msg" class="mut"></p></form>
<p class="mut">Realizacja: Auto Partner kompletuje i wysyła zamówienie do kupującego (dropshipping).
Stan kanału AP: <b>${state.autopartner}</b>. ${state.autopartner_note}</p>
</section></main>
<div id="chat-panel"><h3 style="margin-top:0">Zapytaj CORE</h3>
<div id="chat-log"></div>
<form id="chat-form" style="display:flex;gap:.5rem"><input id="chat-input" placeholder="Np. dobierz klocki do mojego auta…"><button>Wyślij</button></form></div>
<button id="chat-toggle">◉ CORE</button>
<footer>Częstuj · ekosystem LUMEN · <a href="https://core.axelgadomski.workers.dev/applink">AppLink — jedno konto ekosystemu</a> · <a href="/admin">Panel właściciela</a></footer>
<script>${CLIENT_JS}</script>`;
  return pageShell('Sklep', body);
}

function adminPage() {
  const body = `
<header><span class="logo">${IDENTITY_CZESTUJ.icon}</span><div><h1>Częstuj — panel właściciela</h1>
<div class="tag">Integracja Auto Partner, marża, feed, kolejka zamówień</div></div></header>
<main>
<section class="panel"><h2>Dostęp</h2>
<p class="mut">Token administratora (sekret ADMIN_TOKEN Workera) — trzymany tylko w tej karcie przeglądarki.</p>
<div class="bar"><input id="tok" type="password" placeholder="x-admin-token"><button id="load">Wczytaj stan</button></div>
<p id="admin-msg" class="mut"></p></section>
<section class="panel"><h2>Stan integracji</h2><pre id="status" class="mut">—</pre></section>
<section class="panel"><h2>Marża i VAT</h2>
<div class="bar"><input id="margin" type="number" step="0.1" placeholder="Marża %"><input id="vat" type="number" step="0.1" placeholder="VAT %"><button id="save-settings">Zapisz</button></div></section>
<section class="panel"><h2>Import feedu Auto Partner</h2>
<p class="mut">Wklej feed (CSV/JSON) z kolumnami: kod towaru AP, nazwa, cena zakupu netto, opcjonalnie marka, kategoria, EAN, stan, zdjęcie.</p>
<textarea id="feed" rows="8" style="width:100%"></textarea>
<div class="bar" style="margin-top:.6rem"><button id="import">Importuj feed</button></div>
<p id="feed-msg" class="mut"></p></section>
<section class="panel"><h2>Ostatnie zamówienia</h2><pre id="orders" class="mut">—</pre></section>
</main>
<script>
const H = () => ({ 'x-admin-token': document.querySelector('#tok').value, 'content-type': 'application/json' });
async function load(){
  const r = await fetch('/api/admin/status', { headers: H() });
  const j = await r.json();
  document.querySelector('#admin-msg').textContent = j.success ? 'Połączono.' : ('Błąd: ' + j.error.message);
  if(j.success){
    document.querySelector('#status').textContent = JSON.stringify(j.data, null, 2);
    document.querySelector('#margin').value = j.data.settings.marginPct;
    document.querySelector('#vat').value = j.data.settings.vatPct;
    const ro = await fetch('/api/admin/orders', { headers: H() });
    const jo = await ro.json();
    if(jo.success) document.querySelector('#orders').textContent = JSON.stringify(jo.data, null, 2);
  }
}
document.querySelector('#load').onclick = load;
document.querySelector('#save-settings').onclick = async () => {
  const r = await fetch('/api/admin/settings', { method: 'PATCH', headers: H(), body: JSON.stringify({ marginPct: Number(document.querySelector('#margin').value), vatPct: Number(document.querySelector('#vat').value) }) });
  const j = await r.json();
  document.querySelector('#admin-msg').textContent = j.success ? 'Zapisano ustawienia.' : ('Błąd: ' + j.error.message);
};
document.querySelector('#import').onclick = async () => {
  const r = await fetch('/api/admin/feed', { method: 'POST', headers: H(), body: document.querySelector('#feed').value });
  const j = await r.json();
  document.querySelector('#feed-msg').textContent = j.success ? ('Zaimportowano ' + j.data.imported + ' produktów. Ostrzeżenia: ' + (j.data.warnings.join('; ') || 'brak')) : ('Błąd: ' + j.error.message);
};
</script>`;
  return pageShell('Panel właściciela', body);
}

/* ---------------- fetch handler ------------------------------------ */
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    try {
      if (url.pathname === '/healthz') {
        return json({ ok: true, app: 'czestuj', version: APP_VERSION, integration: integrationState(env) });
      }
      if (url.pathname.startsWith('/api/')) return await handleApi(req, env, url);
      if (url.pathname === '/' || url.pathname === '/index.html') {
        return new Response(storefrontPage(integrationState(env)), {
          headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      if (url.pathname === '/admin') {
        return new Response(adminPage(), { headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      return new Response('Nie znaleziono.', { status: 404 });
    } catch (e) {
      return err('INTERNAL', `Błąd wewnętrzny: ${e.message}`, 500);
    }
  },
};
