import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import worker, {
  APP_VERSION, CLIENT_JS, PRODUCT_JS, RETURN_JS, IDENTITY_STORE, contrastRatio,
  salePriceGrosze, formatPln, parseFeed, parseMoneyToGrosze,
  validateOrder, integrationState, verifyStripeSignature,
  availableFromMirror, availableOwn, splitReservation, parseDbTime,
  feedAgeHours, isFeedStale, docNumber, validateReturn,
  RETURN_REASONS, RETURN_CONDITIONS, RETURN_DECISIONS,
  newAccessToken, sha256Hex, humanOrderStatus, queueReason,
  ordersExportCsv, RETURN_STATUS_PL,
} from '../src/worker.js';

test('wersja i tożsamość STORE obecne (decyzja właściciela 2026-12-16 15:40)', () => {
  assert.ok(APP_VERSION.includes('store'));
  assert.equal(IDENTITY_STORE.id, 'STORE');
  assert.equal(IDENTITY_STORE.brandPl, 'STORE');
  assert.equal(IDENTITY_STORE.domainPl, null);
  assert.equal(IDENTITY_STORE.icon, '⬢');
  // Paleta AETHER §5.8: grafit główny + limonka akcent.
  assert.equal(IDENTITY_STORE.accentLight, '#374151');
  assert.equal(IDENTITY_STORE.accentDark, '#a3e635');
});

test('kontrast tożsamości ≥ 4,5:1 (kontrakt rejestru rodziny)', () => {
  assert.ok(contrastRatio(IDENTITY_STORE.accentLight, '#f6f7f9') >= 4.5,
    `light: ${contrastRatio(IDENTITY_STORE.accentLight, '#f6f7f9')}`);
  assert.ok(contrastRatio(IDENTITY_STORE.accentLight, '#ffffff') >= 4.5);
  assert.ok(contrastRatio(IDENTITY_STORE.accentDark, '#0a0c10') >= 4.5,
    `dark: ${contrastRatio(IDENTITY_STORE.accentDark, '#0a0c10')}`);
  assert.ok(contrastRatio(IDENTITY_STORE.accentDark, '#000000') >= 4.5);
});

test('cena sprzedaży: marża i VAT deterministycznie w groszach', () => {
  // 100,00 zł netto, marża 25%, VAT 23% => 153,75 zł
  assert.equal(salePriceGrosze(10000, 25, 23), 15375);
  // 0% marży, 0% VAT => bez zmian
  assert.equal(salePriceGrosze(9999, 0, 0), 9999);
  // zaokrąglenie half-up: 1 gr * 1,5 = 1,5 -> 2
  assert.equal(salePriceGrosze(1, 50, 0), 2);
  assert.equal(formatPln(15375), '153,75 zł');
});

test('parser pieniędzy z feedu', () => {
  assert.equal(parseMoneyToGrosze('123,45'), 12345);
  assert.equal(parseMoneyToGrosze('123.45'), 12345);
  assert.equal(parseMoneyToGrosze('1 234,56'), 123456);
  assert.equal(parseMoneyToGrosze('abc'), null);
  assert.equal(parseMoneyToGrosze(''), null);
});

test('parser feedu CSV (kolumny PL, separator ;)', () => {
  const csv = 'Kod towaru;Nazwa;Marka;Kategoria;Cena netto;Stan;EAN\n'
    + 'AP-001;Klocki hamulcowe;MaXgear;Hamulce;100,00;5;5901234567890\n'
    + 'AP-002;Filtr oleju;Quaro;Filtry;25,50;0;\n'
    + 'ZLY;;X;Y;10,00;1;';
  const { rows, errors } = parseFeed(csv);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].ap_code, 'AP-001');
  assert.equal(rows[0].purchase_net_grosze, 10000);
  assert.equal(rows[0].stock, 5);
  assert.equal(errors.length, 1);
});

test('parser feedu JSON', () => {
  const { rows, errors } = parseFeed(JSON.stringify([
    { kod_ap: 'AP-9', nazwa: 'Amortyzator', cena_zakupu: '199,99', stan: '3' },
  ]));
  assert.equal(errors.length, 0);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].purchase_net_grosze, 19999);
});

test('feed bez wymaganych kolumn jest odrzucany', () => {
  const { rows, errors } = parseFeed('a;b\n1;2');
  assert.equal(rows.length, 0);
  assert.ok(errors.length >= 1);
});

test('walidacja zamówienia', () => {
  const ok = validateOrder({
    buyerName: 'Jan Kowalski', buyerEmail: 'jan@example.com', buyerPhone: '600700800',
    street: 'Długa 1', city: 'Kraśnik', postalCode: '23-200',
    items: [{ ap_code: 'AP-001', qty: 2 }],
  });
  assert.deepEqual(ok, []);
  assert.ok(validateOrder({ items: [] }).length >= 1);
  assert.ok(validateOrder({
    buyerName: 'J', buyerEmail: 'zly', buyerPhone: '', street: '', city: '', postalCode: '',
    items: [{ ap_code: '', qty: 0 }],
  }).length >= 4);
});

test('stan integracji bez sekretów = uczciwe unconfigured', () => {
  const st = integrationState({});
  assert.equal(st.autopartner, 'autopartner_unconfigured');
  assert.equal(st.core, 'core_unconfigured');
  assert.equal(st.admin, 'admin_unconfigured');
  const st2 = integrationState({ AP_CLIENT_NO: '1', AP_WS_PASSWORD: 'x', CORE_API_KEY: 'k', ADMIN_TOKEN: 't' });
  assert.equal(st2.autopartner, 'configured');
});

test('serwowany JS klienta parsuje się (bramka LUMLIST 0.2.0)', () => {
  new vm.Script(CLIENT_JS);
  new vm.Script(PRODUCT_JS);
  new vm.Script(RETURN_JS);
});

test('magazyn: dostępność lustra = migawka − rezerwacje − bufor', () => {
  assert.equal(availableFromMirror(10, 3, 2), 5);
  assert.equal(availableFromMirror(2, 0, 2), 0);
  assert.equal(availableFromMirror(1, 5, 2), 0);
  assert.equal(availableOwn(4, 1), 3);
  assert.equal(availableOwn(0, 3), 0);
});

test('magazyn: podział rezerwacji własny → AP (i odwrotnie)', () => {
  assert.deepEqual(splitReservation(5, 2, 10, true), { own: 2, ap: 3 });
  assert.deepEqual(splitReservation(5, 2, 10, false), { own: 0, ap: 5 });
  assert.deepEqual(splitReservation(5, 0, 3, true), { own: 0, ap: 3 });
  assert.deepEqual(splitReservation(4, 4, 4, true), { own: 4, ap: 0 });
});

test('magazyn: wiek feedu i przeterminowanie migawki', () => {
  const now = Date.parse('2026-12-16T12:00:00Z');
  assert.equal(parseDbTime('2026-12-16 10:00:00'), Date.parse('2026-12-16T10:00:00Z'));
  assert.equal(feedAgeHours('2026-12-16 10:00:00', now), 2);
  assert.equal(feedAgeHours(null, now), null);
  assert.equal(isFeedStale('2026-12-16 10:00:00', now, 24), false);
  assert.equal(isFeedStale('2026-12-14 10:00:00', now, 24), true);
  assert.equal(isFeedStale(null, now, 24), true);
});

test('magazyn: numeracja dokumentów PZ-ZWROT/WZ/RW', () => {
  assert.equal(docNumber('PZ-ZWROT', 2026, 1), 'PZ-ZWROT/2026/0001');
  assert.equal(docNumber('WZ', 2026, 12), 'WZ/2026/0012');
  assert.equal(docNumber('RW', 2027, 123), 'RW/2027/0123');
});

test('magazyn: walidacja zgłoszenia zwrotu', () => {
  const ok = validateReturn({
    orderId: 7, buyerEmail: 'jan@example.com', kind: 'zwrot',
    reason: 'odstapienie_14_dni', items: [{ ap_code: 'AP-001', qty: 1 }],
  });
  assert.deepEqual(ok, []);
  assert.ok(validateReturn({ orderId: 0, buyerEmail: 'zly', reason: 'brak', items: [] }).length >= 3);
  assert.ok(RETURN_REASONS.includes('odstapienie_14_dni'));
  assert.ok(RETURN_CONDITIONS.includes('jak_nowa'));
  assert.ok(RETURN_DECISIONS.includes('sprzedaz_wlasna'));
});

test('stan integracji: saldo nazwane osobno', () => {
  assert.equal(integrationState({}).saldo, 'saldo_unconfigured');
  assert.equal(integrationState({ SALDO_API_KEY: 'k' }).saldo, 'configured');
});

test('UI premium AETHER: serwowane strony niosą warstwę szkła i akcent rejestru', async () => {
  const home = await worker.fetch(new Request('https://x/'), {});
  assert.equal(home.status, 200);
  const html = await home.text();
  // Markery standardu AETHER (CORE 0.32.0): szkło, hairline, wejście widoku.
  assert.ok(html.includes('--glass-hi'), 'brak tokenu szkła');
  assert.ok(html.includes('backdrop-filter'), 'brak szkła (backdrop-filter)');
  assert.ok(html.includes('aether-in'), 'brak animacji wejścia AETHER');
  assert.ok(html.includes(IDENTITY_STORE.accentDark), 'brak akcentu dark z rejestru');
  assert.ok(html.includes(IDENTITY_STORE.accentLight), 'brak akcentu light z rejestru');
  assert.ok(html.includes('prefers-reduced-motion'), 'brak obsługi reduced-motion');
  assert.ok(html.includes('prefers-contrast'), 'brak obsługi wysokiego kontrastu');
  const admin = await worker.fetch(new Request('https://x/admin'), {});
  assert.equal(admin.status, 200);
  const ahtml = await admin.text();
  assert.ok(ahtml.includes('Magazyn'), 'panel bez zakładki Magazyn');
  assert.ok(ahtml.includes('--glass-hi'), 'panel bez warstwy AETHER');
});

test('healthz odpowiada bez bazy (stan integracji)', async () => {
  const res = await worker.fetch(new Request('https://x/healthz'), {});
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.app, 'store');
  assert.equal(j.integration.autopartner, 'autopartner_unconfigured');
});

test('rename STORE na powierzchni: marka, tytuł, panel; koszyk czyta stare klucze', async () => {
  const home = await worker.fetch(new Request('https://x/'), {});
  const html = await home.text();
  assert.ok(html.includes('— STORE</title>'), 'tytuł bez marki STORE');
  assert.ok(html.includes('>STORE</a></h1>'), 'nagłówek bez marki STORE');
  assert.ok(!html.includes('Częstuj'), 'stara marka Częstuj na witrynie');
  const admin = await worker.fetch(new Request('https://x/admin'), {});
  const ahtml = await admin.text();
  assert.ok(ahtml.includes('STORE — panel właściciela'), 'panel bez marki STORE');
  // Koszyk: nowy klucz zapisu + awaryjny odczyt kluczy po poprzednich nazwach.
  assert.ok(CLIENT_JS.includes("localStorage.setItem('store_cart'"), 'zapis koszyka nie pod kluczem store_cart');
  assert.ok(CLIENT_JS.includes("getItem('store_cart') || localStorage.getItem('czestuj_cart') || localStorage.getItem('axdrive_cart')"), 'brak łańcucha odczytu koszyka');
});

// ── Bezpieczeństwo „jak w bankach" (przyrost 2026-12-18) ────────
// Minimalna atrapa D1 pod bramkę panelu: ustawienia z .first()=null
// (getSettings bierze wtedy wartości domyślne), reszta zapytań pusta.
function fakeDb() {
  const stmt = {
    bind() { return stmt; },
    async first() { return null; },
    async all() { return { results: [] }; },
    async run() { return { success: true, meta: { last_row_id: 1 } }; },
  };
  return { prepare() { return stmt; } };
}
const postJson = (path, headers = {}) => new Request('https://x' + path, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}',
});
const getReq = (path, headers = {}) => new Request('https://x' + path, { headers });

test('SEC: nagłówki bezpieczeństwa na zdrowiu, witrynie i panelu', async () => {
  for (const path of ['/healthz', '/', '/admin']) {
    const res = await worker.fetch(getReq(path), {});
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', path);
    assert.equal(res.headers.get('x-frame-options'), 'DENY', path);
    assert.ok((res.headers.get('strict-transport-security') || '').includes('max-age=31536000'), path);
    assert.ok((res.headers.get('content-security-policy') || '').includes("frame-ancestors 'none'"), path);
  }
});

test('SEC: błąd wewnętrzny ma stały format bez szczegółów wyjątku', async () => {
  const res = await worker.fetch(getReq('/api/products'), {}); // brak DB → wyjątek w handleApi
  assert.equal(res.status, 500);
  const j = await res.json();
  assert.equal(j.error.code, 'INTERNAL');
  assert.equal(j.error.message, 'Błąd wewnętrzny.');
});

test('SEC: seria błędnych tokenów admina zamyka panel dla IP (429)', async () => {
  const env = { DB: fakeDb(), ADMIN_TOKEN: 'dobry-token' };
  const ip = { 'cf-connecting-ip': '203.0.113.21' };
  for (let i = 0; i < 11; i++) {
    const r = await worker.fetch(getReq('/api/admin/status', { ...ip, 'x-admin-token': 'zly' }), env);
    assert.equal(r.status, 401);
  }
  const blocked = await worker.fetch(getReq('/api/admin/status', { ...ip, 'x-admin-token': 'dobry-token' }), env);
  assert.equal(blocked.status, 429);
  // Z innego IP poprawny token przechodzi bramkę (404 = nieznany endpoint, nie 401/429).
  const ok = await worker.fetch(getReq('/api/admin/nie-ma', { 'cf-connecting-ip': '203.0.113.22', 'x-admin-token': 'dobry-token' }), env);
  assert.equal(ok.status, 404);
});

test('SEC: limit prób na publicznych zapisach (zamówienia)', async () => {
  const env = { DB: fakeDb() };
  const ip = { 'cf-connecting-ip': '198.51.100.31' };
  let last;
  for (let i = 0; i < 31; i++) last = await worker.fetch(postJson('/api/orders', ip), env);
  assert.equal(last.status, 429);
  const j = await last.json();
  assert.equal(j.error.code, 'RATE_LIMITED');
});

// ── Płatności Stripe (przyrost produkcyjny 2026-12-18) ─────────────
// Zasada rodziny: aktywacja zamówienia WYŁĄCZNIE po zweryfikowanym
// webhooku; bez sekretów uczciwy stan stripe_unconfigured.
test('PAY: stan integracji nazywa płatności Stripe', () => {
  assert.equal(integrationState({}).payments, 'stripe_unconfigured');
  assert.equal(integrationState({ STRIPE_SECRET_KEY: 'sk_test_x' }).payments, 'stripe_configured');
});

async function stripeSign(body, secret, ts = Math.floor(Date.now() / 1000)) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(`${ts}.${body}`));
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `t=${ts},v1=${hex}`;
}

test('PAY: podpis webhooka — poprawny przechodzi, sfałszowany i przeterminowany nie', async () => {
  const body = '{"type":"checkout.session.completed"}';
  const now = Math.floor(Date.now() / 1000);
  const good = await stripeSign(body, 'whsec_test', now);
  assert.equal(await verifyStripeSignature(body, good, 'whsec_test', now), true);
  assert.equal(await verifyStripeSignature(body + ' ', good, 'whsec_test', now), false);
  assert.equal(await verifyStripeSignature(body, good, 'whsec_inny', now), false);
  const stale = await stripeSign(body, 'whsec_test', now - 3600);
  assert.equal(await verifyStripeSignature(body, stale, 'whsec_test', now), false);
  assert.equal(await verifyStripeSignature(body, null, 'whsec_test', now), false);
});

// Atrapa D1 pod webhook i przepływ zamówienia: rozpoznaje zapytania
// po treści SQL, zwraca wiersz zamówienia/produktu, zapisuje UPDATE-y.
function stripeFakeDb({ order = null, product = null } = {}) {
  const calls = [];
  const db = {
    calls,
    prepare(sql) {
      const stmt = {
        _args: [],
        bind(...args) { stmt._args = args; return stmt; },
        async first() {
          if (sql.includes('INSERT INTO orders')) return { id: 42 };
          if (sql.includes('INSERT INTO reservations')) return { id: 7 };
          if (sql.includes('FROM orders')) return order;
          if (sql.includes('FROM products')) return product;
          return null;
        },
        async all() { return { results: [] }; },
        async run() { calls.push({ sql, args: stmt._args }); return { success: true }; },
      };
      return stmt;
    },
  };
  return db;
}
const webhookReq = (body, sig) => new Request('https://x/api/stripe/webhook', {
  method: 'POST', headers: { 'stripe-signature': sig }, body,
});

test('PAY: webhook bez sekretu = 503; zły podpis = 400', async () => {
  const body = '{"type":"checkout.session.completed","data":{"object":{}}}';
  const noSecret = await worker.fetch(webhookReq(body, 't=1,v1=x'), { DB: stripeFakeDb() });
  assert.equal(noSecret.status, 503);
  const env = { DB: stripeFakeDb(), STRIPE_WEBHOOK_SECRET: 'whsec_test' };
  const bad = await worker.fetch(webhookReq(body, 't=1,v1=zly'), env);
  assert.equal(bad.status, 400);
});

test('PAY: webhook completed+paid aktywuje zamówienie; zła kwota nie aktywuje', async () => {
  const secret = 'whsec_test';
  const mk = (amount) => JSON.stringify({
    type: 'checkout.session.completed',
    data: { object: { payment_status: 'paid', amount_total: amount, metadata: { order_id: '42' } } },
  });
  const order = { id: 42, total_grosze: 15375, payment_status: 'oczekuje' };
  const db1 = stripeFakeDb({ order });
  const body1 = mk(15375);
  const res1 = await worker.fetch(webhookReq(body1, await stripeSign(body1, secret)),
    { DB: db1, STRIPE_WEBHOOK_SECRET: secret });
  assert.equal(res1.status, 200);
  const upd = db1.calls.find((c) => c.sql.includes("payment_status = 'oplacona'"));
  assert.ok(upd, 'brak UPDATE aktywującego zamówienie');
  assert.equal(upd.args[0], 'queued_autopartner_unconfigured');

  const db2 = stripeFakeDb({ order });
  const body2 = mk(999);
  const res2 = await worker.fetch(webhookReq(body2, await stripeSign(body2, secret)),
    { DB: db2, STRIPE_WEBHOOK_SECRET: secret });
  assert.equal(res2.status, 200);
  assert.ok(!db2.calls.some((c) => c.sql.includes("payment_status = 'oplacona'")),
    'zła kwota nie może aktywować zamówienia');
});

const ORDER_BODY = {
  buyerName: 'Jan Kowalski', buyerEmail: 'jan@example.com', buyerPhone: '600700800',
  street: 'Polna 1', city: 'Kraśnik', postalCode: '23-200', note: '',
  items: [{ ap_code: 'AP-001', qty: 1 }],
};
const PRODUCT_ROW = {
  ap_code: 'AP-001', name: 'Klocki hamulcowe', brand: 'MaXgear', category: 'Hamulce',
  ean: '', image_url: '', purchase_net_grosze: 10000, stock: 10, active: 1, feed_imported_at: null,
};
const orderReq = () => new Request('https://x/api/orders', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ORDER_BODY),
});

test('PAY: zamówienie bez Stripe = lokalna kolejka, payment_status nie_dotyczy', async () => {
  const db = stripeFakeDb({ product: PRODUCT_ROW });
  const res = await worker.fetch(orderReq(), { DB: db });
  assert.equal(res.status, 201);
  const j = await res.json();
  assert.equal(j.data.status, 'queued_autopartner_unconfigured');
  assert.equal(j.data.payment_status, 'nie_dotyczy');
  assert.equal(j.data.checkout_url, undefined);
});

test('PAY: zamówienie ze Stripe = oczekuje_platnosci + adres Checkout', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.ok(String(url).includes('api.stripe.com'), 'nieoczekiwane wywołanie: ' + url);
    return { ok: true, json: async () => ({ id: 'cs_test_123', url: 'https://checkout.stripe.com/c/pay/cs_test_123' }) };
  };
  try {
    const db = stripeFakeDb({ product: PRODUCT_ROW });
    const res = await worker.fetch(orderReq(), { DB: db, STRIPE_SECRET_KEY: 'sk_test_x' });
    assert.equal(res.status, 201);
    const j = await res.json();
    assert.equal(j.data.status, 'oczekuje_platnosci');
    assert.equal(j.data.payment_status, 'oczekuje');
    assert.equal(j.data.checkout_url, 'https://checkout.stripe.com/c/pay/cs_test_123');
    assert.ok(db.calls.some((c) => c.sql.includes('stripe_session_id') && c.args[0] === 'cs_test_123'),
      'brak zapisu id sesji Stripe przy zamówieniu');
  } finally { globalThis.fetch = realFetch; }
});

// ── Przyrost 0.7.0-store-klient (audyt braków 2026-12-18) ──────────
// Status zamówienia po tokenie, zwroty klienta, filtry katalogu,
// SEO, eksport SALDO, kolejka właściciela z powodami.

test('KL: token statusu = 64 znaki hex; w bazie tylko SHA-256', async () => {
  const t1 = newAccessToken();
  const t2 = newAccessToken();
  assert.match(t1, /^[0-9a-f]{64}$/);
  assert.notEqual(t1, t2);
  // Znany wektor SHA-256 dla pustego ciągu.
  assert.equal(await sha256Hex(''),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  const h = await sha256Hex(t1);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.notEqual(h, t1);
});

test('KL: ludzkie statusy zamówienia nie obiecują wysyłki bez kanału AP', () => {
  const st = integrationState({});
  const q = humanOrderStatus({ status: 'queued_autopartner_unconfigured', payment_status: 'nie_dotyczy' }, st);
  assert.ok(q.label.includes('czeka na realizację'));
  assert.ok(q.note.includes('nie zostało jeszcze przekazane do wysyłki'));
  const p = humanOrderStatus({ status: 'oczekuje_platnosci', payment_status: 'oczekuje' }, st);
  assert.equal(p.label, 'Oczekuje na płatność');
  const e = humanOrderStatus({ status: 'oczekuje_platnosci', payment_status: 'sesja_wygasla' }, st);
  assert.equal(e.label, 'Płatność niedokończona');
  assert.equal(RETURN_STATUS_PL.zgloszony.includes('czeka na przyjęcie'), true);
});

test('KL: kolejka właściciela nazywa powód i brakującą integrację', () => {
  const st = integrationState({});
  const ap = queueReason({ status: 'queued_autopartner_unconfigured', payment_status: 'nie_dotyczy' }, st);
  assert.equal(ap.code, 'czeka_na_kanal_autopartner');
  assert.ok(ap.missing.includes('AP_WS_PASSWORD'));
  assert.ok(ap.reason_pl.includes('Auto Partner'));
  const pay = queueReason({ status: 'oczekuje_platnosci', payment_status: 'oczekuje' }, st);
  assert.equal(pay.code, 'czeka_na_platnosc_klienta');
  assert.deepEqual(pay.missing, []);
  const exp = queueReason({ status: 'oczekuje_platnosci', payment_status: 'sesja_wygasla' }, st);
  assert.equal(exp.code, 'sesja_platnosci_wygasla');
  // Stan spoza kolejki (np. historyczny) nie dostaje powodu.
  assert.equal(queueReason({ status: 'zrealizowane', payment_status: 'oplacona' }, st), null);
});

test('KL: eksport CSV pod SALDO — nagłówek, kwoty grosze/PLN, pozycje, escaping', () => {
  const csv = ordersExportCsv([{
    id: 5, created_at: '2026-12-18 05:00:00', buyer_name: 'Jan; Kowalski',
    buyer_email: 'jan@example.com', buyer_phone: '600700800',
    status: 'queued_autopartner_unconfigured', payment_status: 'nie_dotyczy',
    total_grosze: 30750,
    items: [{ ap_code: 'AP-001', qty: 2, price_grosze: 15375 }],
  }]);
  const lines = csv.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.ok(lines[0].startsWith('id;data;kupujacy;email;telefon;status;status_platnosci;suma_brutto_grosze;suma_brutto_pln;pozycje'));
  assert.ok(lines[1].includes('"Jan; Kowalski"'), 'średnik w nazwie musi być cytowany');
  assert.ok(lines[1].includes(';30750;307,50;'));
  assert.ok(lines[1].includes('AP-001 x2 x153,75'));
});

// Atrapa D1 pod status/kolejkę/eksport: rozpoznaje zapytania po SQL.
function clientFakeDb({ order = null, items = [], returns = [], orders = [] } = {}) {
  return {
    prepare(sql) {
      const stmt = {
        _args: [],
        bind(...args) { stmt._args = args; return stmt; },
        async first() {
          if (sql.includes('FROM settings')) return null;
          if (sql.includes('COUNT(*) AS n FROM products')) return { n: 0 };
          if (sql.includes('MAX(feed_imported_at)')) return { last_feed: null };
          if (sql.includes('FROM orders')) return order;
          return null;
        },
        async all() {
          if (sql.includes("status IN ('oczekuje_platnosci'")) return { results: orders };
          if (sql.includes('FROM order_items')) return { results: items };
          if (sql.includes('FROM returns')) return { results: returns };
          if (sql.includes('FROM orders')) return { results: orders };
          return { results: [] };
        },
        async run() { return { success: true }; },
      };
      return stmt;
    },
  };
}

test('KL: status zamówienia po tokenie — poprawny przechodzi, zły i brakujący nie', async () => {
  const token = newAccessToken();
  const order = {
    id: 7, created_at: '2026-12-18 05:00:00', status: 'queued_autopartner_unconfigured',
    payment_status: 'nie_dotyczy', total_grosze: 15375, access_token_hash: await sha256Hex(token),
    buyer_email: 'jan@example.com', buyer_phone: '600700800', street: 'Polna 1',
  };
  const env = { DB: clientFakeDb({ order, items: [{ ap_code: 'AP-001', name: 'Klocki', qty: 1, price_grosze: 15375 }] }) };
  const ip = { 'cf-connecting-ip': '203.0.113.41' };
  const ok = await worker.fetch(getReq(`/api/orders/7/status?t=${token}`, ip), env);
  assert.equal(ok.status, 200);
  const j = await ok.json();
  assert.equal(j.data.order_id, 7);
  assert.equal(j.data.total_label, '153,75 zł');
  assert.equal(j.data.items.length, 1);
  assert.ok(j.data.status_label.includes('czeka na realizację'));
  assert.ok(!('buyer_phone' in j.data) && !('street' in j.data), 'status nie ujawnia adresu ani telefonu');
  const bad = await worker.fetch(getReq('/api/orders/7/status?t=zly-token', ip), env);
  assert.equal(bad.status, 403);
  const none = await worker.fetch(getReq('/api/orders/7/status', ip), env);
  assert.equal(none.status, 403);
  const ghost = await worker.fetch(getReq(`/api/orders/99/status?t=${token}`, ip),
    { DB: clientFakeDb({ order: null }) });
  assert.equal(ghost.status, 403);
});

test('KL: strona statusu SSR — bez tokenu formularz, z tokenem status i zwroty', async () => {
  const token = newAccessToken();
  const order = {
    id: 7, created_at: '2026-12-18 05:00:00', status: 'queued_autopartner_unconfigured',
    payment_status: 'nie_dotyczy', total_grosze: 15375, access_token_hash: await sha256Hex(token),
  };
  const env = { DB: clientFakeDb({
    order,
    items: [{ ap_code: 'AP-001', name: 'Klocki', qty: 1, price_grosze: 15375 }],
    returns: [{ id: 3, kind: 'zwrot', reason: 'odstapienie_14_dni', status: 'zgloszony', created_at: '2026-12-18 06:00:00', received_at: null }],
  }) };
  const form = await worker.fetch(getReq('/zamowienie/7'), env);
  assert.equal(form.status, 200);
  assert.ok((await form.text()).includes('Token statusu zamówienia'));
  const page = await worker.fetch(getReq(`/zamowienie/7?t=${token}`), env);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes('Status zamówienia #7'));
  assert.ok(html.includes('Klocki'));
  assert.ok(html.includes('Zgłoszone — czeka na przyjęcie'), 'status zwrotu po ludzku');
  assert.ok(html.includes('adres zwrotów') || html.includes('Adres, na który odsyłasz'),
    'uczciwy komunikat o adresie zwrotów do uzupełnienia');
});

test('KL: kolejka panelu zwraca tylko oczekujące, z powodami i licznikami', async () => {
  const orders = [
    { id: 1, created_at: '2026-12-18 05:00:00', buyer_email: 'a@x.pl', total_grosze: 100, status: 'queued_autopartner_unconfigured', payment_status: 'nie_dotyczy' },
    { id: 2, created_at: '2026-12-18 05:10:00', buyer_email: 'b@x.pl', total_grosze: 200, status: 'oczekuje_platnosci', payment_status: 'oczekuje' },
  ];
  const env = { DB: clientFakeDb({ orders }), ADMIN_TOKEN: 'tok' };
  const res = await worker.fetch(getReq('/api/admin/queue', { 'x-admin-token': 'tok' }), env);
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.data.total, 2);
  assert.equal(j.data.counts.czeka_na_kanal_autopartner, 1);
  assert.equal(j.data.counts.czeka_na_platnosc_klienta, 1);
  assert.ok(j.data.queue[0].missing.includes('AP_CLIENT_NO'));
});

test('KL: eksport panelu — CSV z załącznikiem i walidacja dat', async () => {
  const orders = [{
    id: 5, created_at: '2026-12-18 05:00:00', buyer_name: 'Jan Kowalski',
    buyer_email: 'jan@example.com', buyer_phone: '600700800',
    status: 'queued_autopartner_unconfigured', payment_status: 'nie_dotyczy', total_grosze: 15375,
  }];
  const items = [{ order_id: 5, ap_code: 'AP-001', name: 'Klocki', qty: 1, price_grosze: 15375 }];
  const env = { DB: clientFakeDb({ orders, items }), ADMIN_TOKEN: 'tok' };
  const res = await worker.fetch(getReq('/api/admin/export/orders?from=2026-12-01&to=2026-12-31', { 'x-admin-token': 'tok' }), env);
  assert.equal(res.status, 200);
  assert.ok((res.headers.get('content-type') || '').includes('text/csv'));
  assert.ok((res.headers.get('content-disposition') || '').includes('store-zamowienia'));
  const body = await res.text();
  assert.ok(body.includes('AP-001 x1 x153,75'));
  const badDate = await worker.fetch(getReq('/api/admin/export/orders?from=18-12-2026', { 'x-admin-token': 'tok' }), env);
  assert.equal(badDate.status, 422);
});

test('KL: robots.txt i sitemap.xml z katalogu (pusty katalog = tylko strony statyczne)', async () => {
  const robots = await worker.fetch(getReq('/robots.txt'), { DB: clientFakeDb() });
  assert.equal(robots.status, 200);
  const rtext = await robots.text();
  assert.ok(rtext.includes('Sitemap:') && rtext.includes('/sitemap.xml'));
  assert.ok(rtext.includes('Disallow: /admin'));
  const sm = await worker.fetch(getReq('/sitemap.xml'), { DB: clientFakeDb() });
  assert.equal(sm.status, 200);
  const xml = await sm.text();
  assert.ok(xml.includes('<urlset'));
  assert.ok(xml.includes('/regulamin'));
  assert.ok(!xml.includes('/produkt/'), 'pusty katalog nie wymyśla produktów w sitemapie');
});

test('KL: filtry katalogu (marka, sort, tylko dostępne) przechodzą bramkę API', async () => {
  const env = { DB: clientFakeDb() };
  const res = await worker.fetch(getReq('/api/products?brand=MaXgear&sort=price_asc&available=1'), env);
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.success, true);
  assert.equal(j.data.pagination.total, 0);
  const brands = await worker.fetch(getReq('/api/brands'), env);
  assert.equal(brands.status, 200);
  assert.deepEqual((await brands.json()).data, []);
});

test('KL: zamówienie zwraca token statusu raz, w bazie ląduje tylko hash', async () => {
  const firstCalls = [];
  const db = {
    prepare(sql) {
      const stmt = {
        _args: [],
        bind(...args) { stmt._args = args; return stmt; },
        async first() {
          firstCalls.push({ sql, args: stmt._args });
          if (sql.includes('INSERT INTO orders')) return { id: 42 };
          if (sql.includes('INSERT INTO reservations')) return { id: 7 };
          if (sql.includes('FROM products')) return PRODUCT_ROW;
          return null;
        },
        async all() { return { results: [] }; },
        async run() { return { success: true }; },
      };
      return stmt;
    },
  };
  const res = await worker.fetch(orderReq(), { DB: db });
  assert.equal(res.status, 201);
  const j = await res.json();
  assert.match(j.data.access_token, /^[0-9a-f]{64}$/);
  assert.ok(j.data.status_url.includes(j.data.access_token));
  const ins = firstCalls.find((c) => c.sql.includes('INSERT INTO orders'));
  const hashArg = ins.args[ins.args.length - 1];
  assert.match(String(hashArg), /^[0-9a-f]{64}$/);
  assert.notEqual(hashArg, j.data.access_token, 'w bazie hash, nie token');
  assert.equal(hashArg, await sha256Hex(j.data.access_token));
});
