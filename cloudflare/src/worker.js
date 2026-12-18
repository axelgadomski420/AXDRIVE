/**
 * STORE — sklep dropshippingowy ekosystemu LUMEN, oparty o ofertę
 * Auto Partner SA. Cloudflare Worker + D1 + R2.
 * Marka sklepu: STORE (decyzja właściciela 2026-12-16 15:40; wcześniej
 * Częstuj, przedtem AxDrive). Domena sklepu po decyzji STORE wymaga
 * osobnego przeglądu właściciela. Nazwa techniczna aplikacji, Workera
 * i bazy pozostaje „axdrive" jako historia projektu (jak @radar/* w CORE).
 *
 * Zasady (właściciel, MEMORY.md): zero atrap — brak konfiguracji to
 * nazwany stan (autopartner_unconfigured / core_unconfigured /
 * admin_unconfigured / saldo_unconfigured), nigdy udawany sukces.
 * Ceny liczy wyłącznie deterministyczny kod w groszach (BigInt-safe
 * int), nie model. Dane wychodzą tylko do systemów ekosystemu
 * (CORE Brain API, SALDO) i tylko gdy skonfigurowane kluczem
 * aplikacji — zapora wyjść jak w CORE.
 *
 * Integracja Auto Partner: kształt wg docs/autopartner-dropshipping.md.
 * AP nie publikuje dokumentacji API — kanał zamówień aktywuje się po
 * umowie właściciela i podaniu danych dostępowych (sekrety Workera:
 * AP_CLIENT_NO, AP_CLIENT_PASSWORD, AP_WS_PASSWORD). Bez nich
 * zamówienia są uczciwie kolejkowane w D1.
 *
 * Magazyn v1 (migracja 0002, docs/PROGRAM-MAGAZYNOWY-analiza.md):
 * księga zdarzeń append-only (stock_events), lustro stanów AP
 * (migawka feedu + bufor bezpieczeństwa + wiek danych), rezerwacje
 * miękkie z TTL pod zamówienia, moduł zwrotów (PZ-ZWROT z oceną
 * stanu, strefa zwrotów), raport uzgodnienia feed vs księga.
 */

export const APP_VERSION = '0.7.0-store-klient';

/** Tożsamość sklepu — dopisana do rejestru rodziny (lustro zasad
 * IDENTITY_REGISTRY z CORE: kontrast WCAG ≥ 4,5:1, ikona + etykieta).
 * Marka: STORE (decyzja właściciela 2026-12-16 15:40; wcześniej
 * Częstuj, przedtem AxDrive). Paleta wg AETHER §5.8: grafit #374151
 * jako kolor główny (praca na jasnym tle) i limonka #a3e635 jako
 * akcent (ciemny motyw i wypełnienia z ciemnym tekstem), ikona ⬢. */
export const IDENTITY_STORE = {
  id: 'STORE',
  namePl: 'STORE — części samochodowe (dropshipping Auto Partner)',
  nameEn: 'STORE — auto parts (Auto Partner dropshipping)',
  brandPl: 'STORE', brandEn: 'STORE', domainPl: null,
  familyPl: 'Grafit i limonka', familyEn: 'Graphite & lime', icon: '⬢',
  accentLight: '#374151', accentDark: '#a3e635',
  softLight: 'rgba(55, 65, 81, 0.1)', softDark: 'rgba(163, 230, 53, 0.14)',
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

/* ---------------- Magazyn: stałe i funkcje czyste ------------------ */
/** Zamknięta lista powodów zwrotu/reklamacji (analiza §5). */
export const RETURN_REASONS = [
  'odstapienie_14_dni', 'uszkodzony', 'niezgodny_z_opisem',
  'zly_towar', 'opoznienie', 'wada_ukryta', 'inny',
];
/** Ocena stanu sztuki przy przyjęciu zwrotu (analiza §5). */
export const RETURN_CONDITIONS = ['jak_nowa', 'otwarta_uszkodzona', 'uszkodzona'];
/** Decyzja o dalszym losie sztuki po przyjęciu. */
export const RETURN_DECISIONS = ['oczekiwanie', 'sprzedaz_wlasna', 'zwrot_ap', 'utylizacja'];

/** Dostępny stan lustra AP = migawka − aktywne rezerwacje − bufor. */
export function availableFromMirror(feedStock, reserved, buffer) {
  return Math.max(0, Math.trunc(feedStock) - Math.trunc(reserved) - Math.trunc(buffer));
}
/** Dostępny stan własny = stan fizyczny − rezerwacje. */
export function availableOwn(ownQty, ownReserved) {
  return Math.max(0, Math.trunc(ownQty) - Math.trunc(ownReserved));
}
/** Podział zapotrzebowania na stan własny i lustro AP.
 *  sellOwnFirst: najpierw własny (towar już opłacony, szybsza wysyłka). */
export function splitReservation(qty, ownAvail, apAvail, sellOwnFirst) {
  const need = Math.trunc(qty);
  const own = Math.max(0, Math.trunc(ownAvail));
  const ap = Math.max(0, Math.trunc(apAvail));
  if (sellOwnFirst) {
    const fromOwn = Math.min(need, own);
    return { own: fromOwn, ap: Math.min(need - fromOwn, ap) };
  }
  const fromAp = Math.min(need, ap);
  return { own: Math.min(need - fromAp, own), ap: fromAp };
}
/** Czas z D1 ('YYYY-MM-DD HH:MM:SS', UTC) albo ISO → ms epoch. */
export function parseDbTime(v) {
  if (!v) return null;
  const s = String(v);
  const iso = s.includes('T') ? s : s.replace(' ', 'T') + 'Z';
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}
/** Wiek migawki feedu w godzinach (null = brak feedu kiedykolwiek). */
export function feedAgeHours(feedImportedAt, nowMs) {
  const t = parseDbTime(feedImportedAt);
  if (t === null) return null;
  return Math.max(0, (nowMs - t) / 3600000);
}
/** Czy migawka jest przeterminowana względem progu (brak feedu = tak). */
export function isFeedStale(feedImportedAt, nowMs, thresholdHours) {
  const age = feedAgeHours(feedImportedAt, nowMs);
  if (age === null) return true;
  return age > thresholdHours;
}
/** Numer dokumentu magazynowego: TYP/ROK/NNNN. */
export function docNumber(type, year, seq) {
  return `${type}/${year}/${String(Math.trunc(seq)).padStart(4, '0')}`;
}
/** Walidacja zgłoszenia zwrotu (kształt; zgodność z zamówieniem
 *  sprawdza handler na bazie). */
export function validateReturn(body) {
  const errs = [];
  const b = body || {};
  if (!Number.isInteger(b.orderId) || b.orderId < 1) errs.push('nieprawidłowy numer zamówienia');
  if (!b.buyerEmail || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(b.buyerEmail))) errs.push('nieprawidłowy e-mail');
  if (b.kind !== undefined && !['zwrot', 'reklamacja'].includes(b.kind)) errs.push('nieprawidłowy rodzaj zgłoszenia');
  if (!RETURN_REASONS.includes(b.reason)) errs.push('powód spoza listy');
  if (!Array.isArray(b.items) || b.items.length === 0) errs.push('brak pozycji zwrotu');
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
    saldo: env.SALDO_API_KEY ? 'configured' : 'saldo_unconfigured',
    admin: env.ADMIN_TOKEN ? 'configured' : 'admin_unconfigured',
    payments: env.STRIPE_SECRET_KEY ? 'stripe_configured' : 'stripe_unconfigured',
    payments_note: env.STRIPE_SECRET_KEY
      ? 'Stripe Checkout aktywny: zamówienie trafia do kolejki dopiero po zweryfikowanym webhooku płatności.'
      : 'Brak klucza Stripe — zamówienia przyjmowane lokalnie bez płatności online (płatność do uzgodnienia ze sklepem).',
  };
}

/* ---------------- Status zamówienia dla klienta (przyrost 0.7.0) --- */
/* Klient bez konta sprawdza status zamówienia linkiem z tokenem.
 * Token (256 bitów entropii) powstaje przy zamówieniu i jest zwracany
 * klientowi RAZ (w odpowiedzi i w adresach powrotu ze Stripe); w D1
 * trzymamy wyłącznie jego SHA-256 (migracja 0005) — wyciek bazy nie
 * daje dostępu do statusów. Zero atrap: zamówień sprzed przyrostu
 * (bez hasha) link nie obsłuży i strona mówi to wprost. */
export function newAccessToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}
export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
/** Ludzkie wyjaśnienie statusu zamówienia (deterministyczne, ze stanu
 *  integracji — nigdy nie obiecuje wysyłki, której nie ma). */
export function humanOrderStatus(order, state) {
  const pay = order.payment_status || 'nie_dotyczy';
  // Anomalie płatności mają pierwszeństwo przed statusem ogólnym:
  // wygasła sesja przy statusie oczekuje_platnosci to konkret, nie ogól.
  if (pay === 'sesja_wygasla') {
    return { label: 'Płatność niedokończona',
      note: 'Sesja płatności wygasła, zanim płatność została dokończona. Zamówienie nie jest opłacone; sklep może się skontaktować w sprawie dalszych kroków.' };
  }
  if (pay === 'blad_sesji') {
    return { label: 'Problem z rozpoczęciem płatności',
      note: 'Nie udało się rozpocząć płatności online. Zamówienie jest zapisane — sklep skontaktuje się w sprawie płatności.' };
  }
  if (order.status === 'oczekuje_platnosci') {
    return { label: 'Oczekuje na płatność',
      note: 'Zamówienie powstało, ale nie jest jeszcze opłacone. Aktywuje się dopiero po potwierdzeniu płatności przez Stripe — sam powrót na stronę niczego nie aktywuje.' };
  }
  if (order.status === 'queued_for_autopartner') {
    return { label: pay === 'oplacona' ? 'Opłacone — w kolejce do realizacji' : 'W kolejce do realizacji',
      note: 'Zamówienie jest w kolejce do realizacji przez kanał Auto Partner.' };
  }
  if (order.status === 'queued_autopartner_unconfigured') {
    return { label: pay === 'oplacona' ? 'Opłacone — czeka na realizację' : 'Przyjęte — czeka na realizację',
      note: state && state.autopartner === 'configured'
        ? 'Zamówienie czeka w kolejce realizacji.'
        : 'Sklep przyjął zamówienie lokalnie. Kanał realizacji Auto Partner nie jest jeszcze aktywny po stronie sklepu (umowa/dane dostępowe), więc zamówienie czeka w kolejce i nie zostało jeszcze przekazane do wysyłki.' };
  }
  return { label: order.status, note: '' };
}
/** Powód oczekiwania zamówienia w kolejce właściciela: nazwany,
 *  z listą brakujących integracji/sekretów — nic nie jest ukrywane
 *  pod ogólnym „w realizacji". Zwraca null dla stanów nieoczekujących. */
export function queueReason(order, state) {
  const pay = order.payment_status || 'nie_dotyczy';
  // Jak w humanOrderStatus: anomalie płatności przed statusem ogólnym.
  if (pay === 'sesja_wygasla') {
    return { code: 'sesja_platnosci_wygasla',
      reason_pl: 'Sesja Stripe wygasła bez płatności. Do decyzji: ponowić kontakt z klientem albo zamknąć zamówienie.',
      missing: [] };
  }
  if (pay === 'blad_sesji') {
    return { code: 'blad_sesji_stripe',
      reason_pl: 'Utworzenie sesji Stripe się nie udało — sprawdź sekret STRIPE_SECRET_KEY i status Stripe.',
      missing: state.payments === 'stripe_configured' ? [] : ['STRIPE_SECRET_KEY'] };
  }
  if (order.status === 'oczekuje_platnosci') {
    return { code: 'czeka_na_platnosc_klienta',
      reason_pl: 'Klient nie dokończył płatności — zamówienie aktywuje zweryfikowany webhook Stripe.',
      missing: [] };
  }
  if (order.status === 'queued_autopartner_unconfigured') {
    return { code: 'czeka_na_kanal_autopartner',
      reason_pl: 'Zamówienie czeka na kanał Auto Partner: brak umowy dropshippingowej i danych dostępowych (sekrety AP_CLIENT_NO, AP_WS_PASSWORD).',
      missing: ['umowa Auto Partner', 'AP_CLIENT_NO', 'AP_WS_PASSWORD'] };
  }
  if (order.status === 'queued_for_autopartner') {
    return { code: 'w_kolejce_do_autopartner',
      reason_pl: 'W kolejce do przekazania kanałem Auto Partner (kanał skonfigurowany).',
      missing: [] };
  }
  return null;
}
/** Status zgłoszenia zwrotu/reklamacji po ludzku. */
export const RETURN_STATUS_PL = {
  zgloszony: 'Zgłoszone — czeka na przyjęcie towaru przez sklep',
  przyjety: 'Towar przyjęty — trwa ocena stanu i decyzja',
  zamkniety: 'Zamknięte',
  rozpatrzony: 'Rozpatrzone',
};
/** Eksport księgowy zamówień pod SALDO: CSV z separatorem `;`
 *  (polski Excel), kwoty w groszach i w złotych, pozycje w jednym
 *  polu „kod AP × szt. × cena". Czysta funkcja — testowana. */
export function ordersExportCsv(orders) {
  const esc = (v) => {
    const s = String(v ?? '');
    return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = ['id', 'data', 'kupujacy', 'email', 'telefon', 'status', 'status_platnosci',
    'suma_brutto_grosze', 'suma_brutto_pln', 'pozycje'].join(';');
  const lines = orders.map((o) => [
    o.id, o.created_at, o.buyer_name, o.buyer_email, o.buyer_phone, o.status,
    o.payment_status || 'nie_dotyczy', o.total_grosze,
    (Number(o.total_grosze) / 100).toFixed(2).replace('.', ','),
    (o.items || []).map((i) => `${i.ap_code} x${i.qty} x${(Number(i.price_grosze) / 100).toFixed(2).replace('.', ',')}`).join(', '),
  ].map(esc).join(';'));
  return [head, ...lines].join('\n') + '\n';
}

/* ---------------- D1: ustawienia ---------------------------------- */
async function getSettings(db) {
  const row = await db.prepare(
    `SELECT margin_pct, vat_pct, safety_buffer, reservation_ttl_hours,
            feed_stale_hours, sell_own_first FROM settings WHERE id = 1`).first();
  return {
    marginPct: row ? Number(row.margin_pct) : 25,
    vatPct: row ? Number(row.vat_pct) : 23,
    safetyBuffer: row ? Math.trunc(Number(row.safety_buffer)) : 2,
    reservationTtlHours: row ? Math.trunc(Number(row.reservation_ttl_hours)) : 24,
    feedStaleHours: row ? Math.trunc(Number(row.feed_stale_hours)) : 24,
    sellOwnFirst: row ? Number(row.sell_own_first) !== 0 : true,
  };
}
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8' },
});
const err = (code, message, status = 400) =>
  json({ success: false, error: { code, message } }, status);

/* ---------------- Bezpieczeństwo „jak w bankach" (2026-12-18) ------- */
// Jeden zestaw nagłówków na KAŻDEJ odpowiedzi Workera (API, strony
// sklepu, panel, błędy) — dokładany w jednym miejscu, w otoczce fetch.
// CSP liczy się ze stronami z osadzonymi skryptami jednolitego pliku
// (script-src 'unsafe-inline' = odnotowana słabość resztkowa; reszta
// polityki zamknięta: brak iframowania, obiektów i obcych źródeł).
const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
};
function withSecurityHeaders(res) {
  const headers = new Headers(res.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(name)) headers.set(name, value);
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
// Porównanie sekretów w czasie stałym (odporne na atak timingowy).
function safeEqual(a, b) {
  const x = String(a ?? '');
  const y = String(b ?? '');
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) {
    diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  }
  return diff === 0;
}
// Limity prób w izolacie Workera (per IP + koszyk) — warstwa
// uzupełniająca wobec reguł rate-limitingu konta Cloudflare.
const RL_WINDOW_MS = 10 * 60 * 1000;
const rlBuckets = new Map();
function rlHit(key, limit, now = Date.now()) {
  let b = rlBuckets.get(key);
  if (!b || now - b.start >= RL_WINDOW_MS) {
    b = { start: now, count: 0 };
    rlBuckets.set(key, b);
    if (rlBuckets.size > 5000) rlBuckets.clear();
  }
  b.count += 1;
  return b.count > limit;
}
function clientIp(req) {
  return req.headers.get('cf-connecting-ip') || 'unknown';
}
const RL_AUTH_FAIL = 10;
function authFailLimited(req) {
  const b = rlBuckets.get(`authfail:${clientIp(req)}`);
  return Boolean(b) && (Date.now() - b.start < RL_WINDOW_MS) && b.count > RL_AUTH_FAIL;
}
// Rejestr zdarzeń bezpieczeństwa w D1 (tabela security_events,
// migracja 0003). Best-effort: bez sekretów, bez danych zamówień.
async function logSecurity(env, kind, path) {
  try {
    await env.DB.prepare('INSERT INTO security_events (kind, path) VALUES (?, ?)')
      .bind(String(kind).slice(0, 64), String(path).slice(0, 200)).run();
  } catch { /* log jest dodatkiem, nie bramką */ }
}

/* ---------------- Magazyn: operacje na D1 -------------------------- */
/** Zdarzenie do księgi append-only. Błędu nie edytujemy — prostuje
 *  je zdarzenie przeciwne. */
async function stockEvent(db, ev) {
  await db.prepare(
    `INSERT INTO stock_events (type, ap_code, source, location, qty_delta, ref_type, ref_id, author, reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(ev.type, ev.ap_code || null, ev.source || 'AP', ev.location || '',
      Math.trunc(ev.qty_delta || 0), ev.ref_type || '', String(ev.ref_id ?? ''),
      ev.author || 'system', ev.reason || '').run();
}
/** Korekta materializacji poziomu stanu (delta na qty albo reserved). */
async function levelDelta(db, apCode, source, location, dQty, dReserved, feedImportedAt) {
  await db.prepare(
    `INSERT INTO stock_levels (ap_code, source, location, qty, reserved, feed_imported_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(ap_code, source, location) DO UPDATE SET
       qty = qty + excluded.qty, reserved = reserved + excluded.reserved,
       feed_imported_at = COALESCE(excluded.feed_imported_at, feed_imported_at),
       updated_at = datetime('now')`)
    .bind(apCode, source, location, Math.trunc(dQty), Math.trunc(dReserved),
      feedImportedAt || null).run();
}
/** Wygaszenie rezerwacji po TTL (leniwie, przy odczytach i zamówieniach):
 *  zwalnia licznik reserved i zostawia ślad w księdze. */
async function expireReservations(db) {
  const res = await db.prepare(
    `SELECT * FROM reservations WHERE status = 'aktywna' AND expires_at <= datetime('now')`).all();
  for (const r of res.results) {
    await db.prepare("UPDATE reservations SET status = 'wygasla' WHERE id = ?").bind(r.id).run();
    await levelDelta(db, r.ap_code, r.source, r.source === 'OWN' ? 'MAGAZYN' : '', 0, -r.qty);
    await stockEvent(db, {
      type: 'rezerwacja_wygasla', ap_code: r.ap_code, source: r.source,
      qty_delta: r.qty, ref_type: 'reservation', ref_id: r.id, author: 'system',
      reason: `TTL rezerwacji zamówienia #${r.order_id} minął`,
    });
  }
  return res.results.length;
}
/** Mapa aktywnych rezerwacji AP: ap_code → suma qty. */
async function activeReservations(db, source) {
  const res = await db.prepare(
    `SELECT ap_code, SUM(qty) AS q FROM reservations
     WHERE status = 'aktywna' AND source = ? AND expires_at > datetime('now')
     GROUP BY ap_code`).bind(source).all();
  const map = {};
  for (const r of res.results) map[r.ap_code] = Math.trunc(r.q);
  return map;
}
/** Mapa stanu własnego sprzedażowego (lokalizacja MAGAZYN): ap_code → {qty, reserved}. */
async function ownLevels(db) {
  const res = await db.prepare(
    `SELECT ap_code, SUM(qty) AS q, SUM(reserved) AS r FROM stock_levels
     WHERE source = 'OWN' GROUP BY ap_code`).all();
  const map = {};
  for (const r of res.results) map[r.ap_code] = { qty: Math.trunc(r.q), reserved: Math.trunc(r.r) };
  return map;
}
/** Zdarzenie-dowód do kolejki wychodzącej ekosystemu (SALDO/CORE).
 *  Bez klucza aplikacji: status queued_unconfigured — nic nie wychodzi. */
async function outbox(db, env, target, type, payload) {
  const configured = target === 'SALDO' ? Boolean(env.SALDO_API_KEY) : Boolean(env.CORE_API_KEY);
  await db.prepare(
    'INSERT INTO outbox_events (target, type, payload, status) VALUES (?, ?, ?, ?)')
    .bind(target, type, JSON.stringify(payload),
      configured ? 'queued' : 'queued_unconfigured').run();
}
/* ---------------- Płatności: Stripe Checkout + webhook ------------ */
/* Zasada rodziny: zamówienie aktywuje się (trafia do kolejki
 * realizacji) DOPIERO po zweryfikowanym webhooku Stripe
 * (checkout.session.completed z payment_status=paid). Sam powrót
 * przeglądarki z płatności niczego nie aktywuje. Bez sekretów
 * (STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET) stan jest uczciwie
 * stripe_unconfigured: zamówienia przyjmowane lokalnie jak dotąd,
 * payment_status = 'nie_dotyczy'. */
function stripeForm(params, prefix, out) {
  out = out || [];
  for (const [k, v] of Object.entries(params)) {
    const key = prefix ? `${prefix}[${k}]` : k;
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) v.forEach((item, i) => stripeForm(item, `${key}[${i}]`, out));
    else if (typeof v === 'object') stripeForm(v, key, out);
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return out;
}
/** Tworzy sesję Stripe Checkout dla zamówienia. Zwraca {id, url}
 *  albo null przy błędzie API (wołający oznacza zamówienie). */
async function createCheckoutSession(env, order, lines, origin) {
  const params = {
    mode: 'payment',
    customer_email: order.buyer_email,
    success_url: `${origin}/zamowienie/${order.id}?t=${order.access_token || ''}&platnosc=powrot`,
    cancel_url: `${origin}/zamowienie/${order.id}?t=${order.access_token || ''}&platnosc=anulowana`,
    metadata: { order_id: String(order.id), app: 'store' },
    payment_intent_data: { metadata: { order_id: String(order.id), app: 'store' } },
    line_items: lines.map((l) => ({
      quantity: l.qty,
      price_data: {
        currency: 'pln',
        unit_amount: l.price_grosze,
        product_data: { name: l.name, metadata: { ap_code: l.ap_code } },
      },
    })),
  };
  const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: stripeForm(params).join('&'),
  });
  if (!res.ok) return null;
  const s = await res.json().catch(() => null);
  return s && s.id && s.url ? { id: s.id, url: s.url } : null;
}
/** Weryfikacja podpisu webhooka Stripe: nagłówek
 *  `t=<ts>,v1=<hmac>`; podpis = HMAC-SHA256(secret, `${t}.${body}`),
 *  tolerancja czasu 5 minut (ochrona przed odtworzeniem). */
export async function verifyStripeSignature(rawBody, sigHeader, secret, nowSec) {
  if (!sigHeader || !secret) return false;
  let t = null;
  const v1 = [];
  for (const part of String(sigHeader).split(',')) {
    const [k, val] = part.split('=');
    if (k === 't') t = val;
    if (k === 'v1' && val) v1.push(val);
  }
  if (!t || !v1.length) return false;
  const ts = Number(t);
  if (!Number.isFinite(ts) || Math.abs((nowSec || Math.floor(Date.now() / 1000)) - ts) > 300) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(`${t}.${rawBody}`));
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return v1.some((sig) => safeEqual(sig, hex));
}

/** Pełna dostępność produktu: lustro AP + stan własny, z wiekiem feedu. */
function availabilityOf(p, s, resAp, resOwn, ownMap, nowMs) {
  const reservedAp = resAp[p.ap_code] || 0;
  const own = ownMap[p.ap_code] || { qty: 0, reserved: 0 };
  const apAvail = availableFromMirror(p.stock, reservedAp, s.safetyBuffer);
  const ownAvail = availableOwn(own.qty, own.reserved);
  const age = feedAgeHours(p.feed_imported_at, nowMs);
  const stale = isFeedStale(p.feed_imported_at, nowMs, s.feedStaleHours);
  return {
    feed_stock: p.stock, reserved_ap: reservedAp, own_stock: own.qty,
    available_ap: apAvail, available_own: ownAvail,
    available: apAvail + ownAvail,
    feed_imported_at: p.feed_imported_at || null,
    feed_age_hours: age === null ? null : Math.round(age * 10) / 10,
    availability_status: (apAvail + ownAvail) <= 0 ? 'niedostepny'
      : (stale && apAvail > 0 ? 'do_potwierdzenia' : 'dostepny'),
  };
}
function publicProduct(p, s, av) {
  const price = salePriceGrosze(p.purchase_net_grosze, s.marginPct, s.vatPct);
  return {
    ap_code: p.ap_code, name: p.name, brand: p.brand, category: p.category,
    ean: p.ean, image_url: p.image_url, price_grosze: price,
    price_label: formatPln(price), ...av,
  };
}

/* ---------------- API ------------------------------------------------ */
async function handleApi(req, env, url) {
  const db = env.DB;
  const s = await getSettings(db);
  const path = url.pathname;
  const nowMs = Date.now();

  // Limit prób na publicznych zapisach (zamówienie, zwrot, czat CORE):
  // per IP + endpoint, w oknie 10 minut — stop seriom i nadużyciom kosztu.
  if (req.method === 'POST' && (path === '/api/orders' || path === '/api/returns' || path === '/api/core/chat')) {
    if (rlHit(`pub:${clientIp(req)}:${path}`, 30)) {
      await logSecurity(env, 'rate_limited', path);
      return err('RATE_LIMITED', 'Za dużo żądań. Spróbuj ponownie za chwilę.', 429);
    }
  }
  // Strona statusu po tokenie: token ma 256 bitów entropii, ale limit
  // prób i tak domykamy (zgadywanie i enumeracja numerów zamówień).
  if (req.method === 'GET' && /^\/api\/orders\/\d+\/status$/.test(path)) {
    if (rlHit(`status:${clientIp(req)}`, 120)) {
      await logSecurity(env, 'rate_limited', path);
      return err('RATE_LIMITED', 'Za dużo żądań. Spróbuj ponownie za chwilę.', 429);
    }
  }

  /* ----- webhook Stripe: jedyna droga aktywacji opłaconego zamówienia.
   * Podpis HMAC obowiązkowy; kwota zdarzenia musi zgadzać się z kwotą
   * zamówienia; powtórne dostarczenie tego samego zdarzenia jest
   * bezpieczne (idempotencja po payment_status). ----- */
  if (path === '/api/stripe/webhook' && req.method === 'POST') {
    if (!env.STRIPE_WEBHOOK_SECRET) return err('STRIPE_UNCONFIGURED', 'Webhook Stripe nieskonfigurowany.', 503);
    const raw = await req.text();
    const sigOk = await verifyStripeSignature(raw, req.headers.get('stripe-signature'), env.STRIPE_WEBHOOK_SECRET);
    if (!sigOk) {
      await logSecurity(env, 'stripe_bad_signature', path);
      return err('BAD_SIGNATURE', 'Nieprawidłowy podpis webhooka.', 400);
    }
    let event = null;
    try { event = JSON.parse(raw); } catch { return err('BAD_PAYLOAD', 'Nieprawidłowa treść zdarzenia.', 400); }
    const obj = (event && event.data && event.data.object) || {};
    const orderId = Number(obj.metadata && obj.metadata.order_id);
    if (event.type === 'checkout.session.completed' && Number.isInteger(orderId) && orderId > 0) {
      const ord = await db.prepare('SELECT id, total_grosze, payment_status FROM orders WHERE id = ?')
        .bind(orderId).first();
      if (ord && obj.payment_status === 'paid'
        && Number(obj.amount_total) === Number(ord.total_grosze)
        && ord.payment_status !== 'oplacona') {
        const st = integrationState(env);
        const status = st.autopartner === 'configured' ? 'queued_for_autopartner' : 'queued_autopartner_unconfigured';
        await db.prepare("UPDATE orders SET payment_status = 'oplacona', status = ? WHERE id = ?")
          .bind(status, orderId).run();
        await outbox(db, env, 'SALDO', 'zamowienie_oplacone', {
          order_id: orderId, total_grosze: ord.total_grosze, status,
        });
      }
    }
    if (event.type === 'checkout.session.expired' && Number.isInteger(orderId) && orderId > 0) {
      await db.prepare("UPDATE orders SET payment_status = 'sesja_wygasla' WHERE id = ? AND payment_status = 'oczekuje'")
        .bind(orderId).run();
    }
    return json({ received: true });
  }

  if (path === '/api/products' && req.method === 'GET') {
    await expireReservations(db);
    const q = (url.searchParams.get('search') || '').trim();
    const cat = (url.searchParams.get('category') || '').trim();
    const brand = (url.searchParams.get('brand') || '').trim();
    const onlyAvailable = url.searchParams.get('available') === '1';
    const sort = (url.searchParams.get('sort') || 'name').trim();
    const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get('limit') || '24', 10) || 24));
    let where = `WHERE active = 1 AND (stock > 0 OR ap_code IN
      (SELECT ap_code FROM stock_levels WHERE source = 'OWN' AND qty > 0))`;
    const binds = [];
    if (q) { where += ' AND (name LIKE ? OR brand LIKE ? OR ap_code LIKE ? OR ean LIKE ?)'; binds.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`); }
    if (cat) { where += ' AND category = ?'; binds.push(cat); }
    if (brand) { where += ' AND brand = ?'; binds.push(brand); }
    if (onlyAvailable) {
      // Dokładna dostępność już w SQL (lustro − aktywne rezerwacje −
      // bufor > 0) ALBO stan własny netto > 0 — ta sama definicja,
      // którą liczy availabilityOf dla kart produktów.
      where += ` AND ((stock - COALESCE((SELECT SUM(qty) FROM reservations r
          WHERE r.ap_code = products.ap_code AND r.source = 'AP' AND r.status = 'aktywna'
            AND r.expires_at > datetime('now')), 0) - ? > 0)
        OR EXISTS (SELECT 1 FROM stock_levels sl WHERE sl.ap_code = products.ap_code
          AND sl.source = 'OWN' AND (sl.qty - sl.reserved) > 0))`;
      binds.push(s.safetyBuffer);
    }
    // Cena sprzedaży jest monotoniczna względem ceny zakupu (jedna
    // marża i VAT dla całego katalogu), więc sortowanie po cenie
    // zakupu = sortowanie po cenie sprzedaży. Whitelist — bez SQL
    // z parametru wprost do zapytania.
    const orderBy = sort === 'price_asc' ? 'purchase_net_grosze ASC, name'
      : sort === 'price_desc' ? 'purchase_net_grosze DESC, name' : 'name';
    const total = await db.prepare(`SELECT COUNT(*) AS n FROM products ${where}`).bind(...binds).first();
    const res = await db.prepare(
      `SELECT * FROM products ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`)
      .bind(...binds, limit, (page - 1) * limit).all();
    const resAp = await activeReservations(db, 'AP');
    const resOwn = await activeReservations(db, 'OWN');
    const ownMap = await ownLevels(db);
    const meta = await db.prepare(
      'SELECT MAX(feed_imported_at) AS last_feed FROM products').first();
    return json({ success: true, data: {
      products: res.results.map((p) => publicProduct(p, s,
        availabilityOf(p, s, resAp, resOwn, ownMap, nowMs))),
      pagination: { page, limit, total: total.n, totalPages: Math.ceil(total.n / limit) },
      feed: {
        last_imported_at: meta.last_feed || null,
        age_hours: meta.last_feed ? Math.round(feedAgeHours(meta.last_feed, nowMs) * 10) / 10 : null,
        stale: isFeedStale(meta.last_feed, nowMs, s.feedStaleHours),
        stale_threshold_hours: s.feedStaleHours,
      },
    } });
  }
  const mProd = path.match(/^\/api\/products\/(.+)$/);
  if (mProd && req.method === 'GET') {
    await expireReservations(db);
    const p = await db.prepare('SELECT * FROM products WHERE ap_code = ? AND active = 1')
      .bind(decodeURIComponent(mProd[1])).first();
    if (!p) return err('NOT_FOUND', 'Produkt niedostępny.', 404);
    const resAp = await activeReservations(db, 'AP');
    const resOwn = await activeReservations(db, 'OWN');
    const ownMap = await ownLevels(db);
    return json({ success: true, data: publicProduct(p, s,
      availabilityOf(p, s, resAp, resOwn, ownMap, nowMs)) });
  }
  if (path === '/api/categories' && req.method === 'GET') {
    const res = await db.prepare(
      `SELECT category, COUNT(*) AS n FROM products WHERE active = 1 AND category <> ''
       AND (stock > 0 OR ap_code IN (SELECT ap_code FROM stock_levels WHERE source = 'OWN' AND qty > 0))
       GROUP BY category ORDER BY category`).all();
    return json({ success: true, data: res.results });
  }
  if (path === '/api/brands' && req.method === 'GET') {
    const res = await db.prepare(
      `SELECT brand, COUNT(*) AS n FROM products WHERE active = 1 AND brand <> ''
       AND (stock > 0 OR ap_code IN (SELECT ap_code FROM stock_levels WHERE source = 'OWN' AND qty > 0))
       GROUP BY brand ORDER BY brand`).all();
    return json({ success: true, data: res.results });
  }

  /* ----- zamówienie: walidacja, dostępność, rezerwacja miękka TTL ----- */
  if (path === '/api/orders' && req.method === 'POST') {
    const body = await req.json().catch(() => null);
    const errs = validateOrder(body);
    if (errs.length) return err('VALIDATION_ERROR', errs.join('; '), 422);
    await expireReservations(db);
    const resAp = await activeReservations(db, 'AP');
    const resOwn = await activeReservations(db, 'OWN');
    const ownMap = await ownLevels(db);
    const lines = [];
    let total = 0;
    for (const it of body.items) {
      const p = await db.prepare('SELECT * FROM products WHERE ap_code = ? AND active = 1')
        .bind(String(it.ap_code)).first();
      if (!p) return err('PRODUCT_UNAVAILABLE', `Produkt ${it.ap_code} niedostępny.`, 409);
      const av = availabilityOf(p, s, resAp, resOwn, ownMap, nowMs);
      if (av.available < it.qty) {
        return err('OUT_OF_STOCK',
          `Za mało dostępnych sztuk: ${p.name} (dostępne ${av.available} z ${p.stock} wg feedu, po rezerwacjach i buforze).`, 409);
      }
      const split = splitReservation(it.qty,
        availableOwn(ownMap[p.ap_code]?.qty || 0, ownMap[p.ap_code]?.reserved || 0),
        availableFromMirror(p.stock, resAp[p.ap_code] || 0, s.safetyBuffer),
        s.sellOwnFirst);
      const price = salePriceGrosze(p.purchase_net_grosze, s.marginPct, s.vatPct);
      lines.push({ ap_code: p.ap_code, name: p.name, qty: it.qty, price_grosze: price, split });
      total += price * it.qty;
    }
    const state = integrationState(env);
    const payOnline = state.payments === 'stripe_configured';
    const queueStatus = state.autopartner === 'configured' ? 'queued_for_autopartner' : 'queued_autopartner_unconfigured';
    // Ze Stripe: zamówienie najpierw czeka na płatność i do kolejki
    // realizacji trafia dopiero po zweryfikowanym webhooku.
    const status = payOnline ? 'oczekuje_platnosci' : queueStatus;
    const paymentStatus = payOnline ? 'oczekuje' : 'nie_dotyczy';
    // Token dostępu klienta do strony statusu: w bazie tylko SHA-256,
    // sam token zwracamy klientowi raz (odpowiedź + linki Stripe).
    const accessToken = newAccessToken();
    const accessTokenHash = await sha256Hex(accessToken);
    const ins = await db.prepare(
      `INSERT INTO orders (buyer_name, buyer_email, buyer_phone, street, city, postal_code, note, total_grosze, status, payment_status, access_token_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`)
      .bind(body.buyerName, body.buyerEmail, body.buyerPhone, body.street, body.city,
        body.postalCode, body.note || '', total, status, paymentStatus, accessTokenHash).first();
    for (const l of lines) {
      await db.prepare('INSERT INTO order_items (order_id, ap_code, name, qty, price_grosze) VALUES (?, ?, ?, ?, ?)')
        .bind(ins.id, l.ap_code, l.name, l.qty, l.price_grosze).run();
      for (const [source, qty] of [['OWN', l.split.own], ['AP', l.split.ap]]) {
        if (qty <= 0) continue;
        const res = await db.prepare(
          `INSERT INTO reservations (order_id, ap_code, source, qty, status, expires_at)
           VALUES (?, ?, ?, ?, 'aktywna', datetime('now', '+' || ? || ' hours')) RETURNING id`)
          .bind(ins.id, l.ap_code, source, qty, s.reservationTtlHours).first();
        await levelDelta(db, l.ap_code, source, source === 'OWN' ? 'MAGAZYN' : '', 0, qty);
        await stockEvent(db, {
          type: 'rezerwacja', ap_code: l.ap_code, source, qty_delta: -qty,
          ref_type: 'reservation', ref_id: res.id, author: 'sklep',
          reason: `Rezerwacja miękka pod zamówienie #${ins.id} (TTL ${s.reservationTtlHours} h)`,
        });
      }
    }
    if (payOnline) {
      const session = await createCheckoutSession(env,
        { id: ins.id, buyer_email: body.buyerEmail, access_token: accessToken }, lines, url.origin).catch(() => null);
      if (!session) {
        await db.prepare("UPDATE orders SET payment_status = 'blad_sesji' WHERE id = ?").bind(ins.id).run();
        await logSecurity(env, 'stripe_session_failed', path);
        return err('PAYMENT_SESSION_FAILED',
          'Nie udało się rozpocząć płatności online. Zamówienie zapisaliśmy — sklep skontaktuje się w sprawie płatności.', 502);
      }
      await db.prepare('UPDATE orders SET stripe_session_id = ? WHERE id = ?')
        .bind(session.id, ins.id).run();
      return json({ success: true, data: {
        orderId: ins.id, status, payment_status: paymentStatus, checkout_url: session.url,
        total_grosze: total, total_label: formatPln(total),
        reservation_ttl_hours: s.reservationTtlHours,
        access_token: accessToken, status_url: `/zamowienie/${ins.id}?t=${accessToken}`,
        note: 'Zamówienie utworzone. Przekierowujemy do płatności Stripe — zamówienie aktywuje się dopiero po potwierdzeniu płatności przez Stripe (webhook), nie przez sam powrót na stronę. Status sprawdzisz w każdej chwili linkiem statusu (zachowaj go — token pokazujemy tylko raz).',
      } }, 201);
    }
    await outbox(db, env, 'SALDO', 'zamowienie_zlozone', {
      order_id: ins.id, total_grosze: total, status,
      items: lines.map((l) => ({ ap_code: l.ap_code, qty: l.qty, price_grosze: l.price_grosze })),
    });
    return json({ success: true, data: {
      orderId: ins.id, status, payment_status: paymentStatus, total_grosze: total, total_label: formatPln(total),
      reservation_ttl_hours: s.reservationTtlHours,
      access_token: accessToken, status_url: `/zamowienie/${ins.id}?t=${accessToken}`,
      note: (state.autopartner === 'configured'
        ? 'Zamówienie przyjęte; dostępność zarezerwowana miękko do potwierdzenia przez kanał Auto Partner.'
        : 'Zamówienie przyjęte lokalnie. Kanał Auto Partner nie jest jeszcze skonfigurowany (brak umowy/danych dostępowych) — zamówienie czeka w kolejce i NIE zostało wysłane do AP. Dostępność zarezerwowaliśmy miękko na ' + s.reservationTtlHours + ' h.')
        + ' Status zamówienia sprawdzisz w każdej chwili linkiem statusu — zachowaj go, token pokazujemy tylko raz.',
    } }, 201);
  }

  /* ----- status zamówienia dla klienta (token z zamówienia) --------
   * Jedyny kanał statusu, który realnie istnieje bez konta i bez
   * poczty: link z tokenem. W bazie wyłącznie SHA-256 tokenu.
   * Odpowiedź celowo bez adresu i telefonu kupującego. ----- */
  const mStatus = path.match(/^\/api\/orders\/(\d+)\/status$/);
  if (mStatus && req.method === 'GET') {
    const orderId = Number(mStatus[1]);
    const token = (url.searchParams.get('t') || '').trim();
    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').bind(orderId).first();
    // Nie rozróżniamy „nie ma zamówienia" od „zły token" (enumeracja).
    if (!order || !order.access_token_hash || !token
      || !safeEqual(await sha256Hex(token), String(order.access_token_hash))) {
      await logSecurity(env, 'order_status_denied', path);
      return err('ACCESS_DENIED', 'Link statusu jest nieprawidłowy albo zamówienie nie istnieje.', 403);
    }
    const items = await db.prepare(
      'SELECT ap_code, name, qty, price_grosze FROM order_items WHERE order_id = ? ORDER BY id')
      .bind(orderId).all();
    const rets = await db.prepare(
      'SELECT id, kind, reason, status, created_at, received_at FROM returns WHERE order_id = ? ORDER BY id DESC')
      .bind(orderId).all();
    const state = integrationState(env);
    const human = humanOrderStatus(order, state);
    return json({ success: true, data: {
      order_id: order.id, created_at: order.created_at,
      status: order.status, payment_status: order.payment_status || 'nie_dotyczy',
      status_label: human.label, status_note: human.note,
      total_grosze: order.total_grosze, total_label: formatPln(order.total_grosze),
      items: items.results.map((i) => ({ ...i, line_label: formatPln(i.price_grosze * i.qty) })),
      returns: rets.results.map((r) => ({
        ...r, status_label: RETURN_STATUS_PL[r.status] || r.status,
      })),
      returns_note: 'Adres, na który odsyłasz towar przy zwrocie, właściciel sklepu uzupełni na stronie /zwroty przed startem sprzedaży — jeśli adresu tam jeszcze nie ma, poczekaj z wysyłką i zgłoś zwrot formularzem, a sklep potwierdzi adres.',
    } });
  }

  /* ----- zgłoszenie zwrotu / reklamacji (publiczne) ----- */
  if (path === '/api/returns' && req.method === 'POST') {
    const body = await req.json().catch(() => null);
    const errs = validateReturn(body);
    if (errs.length) return err('VALIDATION_ERROR', errs.join('; '), 422);
    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').bind(body.orderId).first();
    if (!order) return err('ORDER_NOT_FOUND', 'Nie ma zamówienia o tym numerze.', 404);
    if (String(order.buyer_email).toLowerCase() !== String(body.buyerEmail).toLowerCase()) {
      return err('EMAIL_MISMATCH', 'E-mail nie pasuje do zamówienia.', 403);
    }
    const ordered = await db.prepare(
      'SELECT ap_code, name, SUM(qty) AS q FROM order_items WHERE order_id = ? GROUP BY ap_code')
      .bind(body.orderId).all();
    const orderedMap = {};
    for (const r of ordered.results) orderedMap[r.ap_code] = r;
    for (const it of body.items) {
      const o = orderedMap[String(it.ap_code)];
      if (!o) return err('ITEM_NOT_IN_ORDER', `Produkt ${it.ap_code} nie występuje w zamówieniu #${body.orderId}.`, 422);
      if (it.qty > o.q) return err('QTY_EXCEEDS_ORDER', `Zwrot ${it.qty} szt. przekracza zamówione ${o.q} szt. (${o.name}).`, 422);
    }
    const kind = body.kind === 'reklamacja' ? 'reklamacja' : 'zwrot';
    const ins = await db.prepare(
      `INSERT INTO returns (kind, order_id, buyer_name, buyer_email, reason, description, status, due_at)
       VALUES (?, ?, ?, ?, ?, ?, 'zgloszony', CASE WHEN ? = 'reklamacja' THEN datetime('now', '+14 days') ELSE NULL END)
       RETURNING id`)
      .bind(kind, body.orderId, order.buyer_name, body.buyerEmail, body.reason,
        body.description || '', kind).first();
    for (const it of body.items) {
      await db.prepare('INSERT INTO return_items (return_id, ap_code, name, qty) VALUES (?, ?, ?, ?)')
        .bind(ins.id, String(it.ap_code), orderedMap[String(it.ap_code)].name, it.qty).run();
    }
    await outbox(db, env, 'SALDO', 'zwrot_zgloszony', {
      return_id: ins.id, order_id: body.orderId, kind,
      items: body.items.map((i) => ({ ap_code: String(i.ap_code), qty: i.qty })),
    });
    return json({ success: true, data: {
      returnId: ins.id, status: 'zgloszony', kind,
      note: 'Zgłoszenie przyjęte. Wyślij towar na adres zwrotów sklepu podany na stronie /zwroty (adres właściciel uzupełni przed startem sprzedaży). Zwrot pieniędzy nastąpi po przyjęciu i ocenie stanu towaru — potwierdzenie przyjęcia trafi do SALDO jako dowód do korekty.',
    } }, 201);
  }
  if (path === '/api/returns' && req.method === 'GET') {
    const email = (url.searchParams.get('email') || '').trim();
    const orderId = parseInt(url.searchParams.get('orderId') || '', 10);
    if (!email || !orderId) return err('VALIDATION_ERROR', 'Podaj email i orderId.', 422);
    const res = await db.prepare(
      'SELECT id, kind, order_id, reason, status, created_at, received_at FROM returns WHERE order_id = ? AND lower(buyer_email) = lower(?) ORDER BY id DESC')
      .bind(orderId, email).all();
    return json({ success: true, data: res.results });
  }

  /* ----- panel właściciela (token ADMIN_TOKEN jako sekret Workera) ----- */
  if (path.startsWith('/api/admin/')) {
    if (!env.ADMIN_TOKEN) return err('ADMIN_UNCONFIGURED', 'Panel właściciela nieskonfigurowany: brak sekretu ADMIN_TOKEN na Workerze.', 503);
    if (authFailLimited(req)) { await logSecurity(env, 'auth_fail_limited', path); return err('RATE_LIMITED', 'Za dużo nieudanych prób. Spróbuj później.', 429); }
    if (!safeEqual(req.headers.get('x-admin-token') || '', env.ADMIN_TOKEN)) {
      rlHit(`authfail:${clientIp(req)}`, Number.MAX_SAFE_INTEGER);
      await logSecurity(env, 'auth_denied', path);
      return err('UNAUTHORIZED', 'Brak dostępu.', 401);
    }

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
      const sets = [];
      const binds = [];
      if (body.marginPct !== undefined) {
        const v = Number(body.marginPct);
        if (!Number.isFinite(v) || v < 0 || v > 500) return err('VALIDATION_ERROR', 'Marża 0–500%.', 422);
        sets.push('margin_pct = ?'); binds.push(v);
      }
      if (body.vatPct !== undefined) {
        const v = Number(body.vatPct);
        if (!Number.isFinite(v) || v < 0 || v > 40) return err('VALIDATION_ERROR', 'VAT 0–40%.', 422);
        sets.push('vat_pct = ?'); binds.push(v);
      }
      if (body.safetyBuffer !== undefined) {
        const v = Math.trunc(Number(body.safetyBuffer));
        if (!Number.isFinite(v) || v < 0 || v > 10000) return err('VALIDATION_ERROR', 'Bufor bezpieczeństwa 0–10000 szt.', 422);
        sets.push('safety_buffer = ?'); binds.push(v);
      }
      if (body.reservationTtlHours !== undefined) {
        const v = Math.trunc(Number(body.reservationTtlHours));
        if (!Number.isFinite(v) || v < 1 || v > 168) return err('VALIDATION_ERROR', 'TTL rezerwacji 1–168 h.', 422);
        sets.push('reservation_ttl_hours = ?'); binds.push(v);
      }
      if (body.feedStaleHours !== undefined) {
        const v = Math.trunc(Number(body.feedStaleHours));
        if (!Number.isFinite(v) || v < 1 || v > 720) return err('VALIDATION_ERROR', 'Próg wieku feedu 1–720 h.', 422);
        sets.push('feed_stale_hours = ?'); binds.push(v);
      }
      if (body.sellOwnFirst !== undefined) {
        sets.push('sell_own_first = ?'); binds.push(body.sellOwnFirst ? 1 : 0);
      }
      if (!sets.length) return err('VALIDATION_ERROR', 'Brak pól do zmiany.', 422);
      await db.prepare(`UPDATE settings SET ${sets.join(', ')} WHERE id = 1`).bind(...binds).run();
      return json({ success: true, data: await getSettings(db) });
    }
    if (path === '/api/admin/feed' && req.method === 'POST') {
      const text = await req.text();
      const { rows, errors } = parseFeed(text);
      if (!rows.length) return err('FEED_INVALID', errors.join('; ') || 'Brak wierszy.', 422);
      /* uzgodnienie: stan oczekiwany = poprzednia migawka − nasza sprzedaż
       * od ostatniego importu; różnica bez wyjaśnienia = ruch obcy / dostawa AP */
      const lastImp = await db.prepare(
        "SELECT MAX(created_at) AS t FROM feed_imports WHERE status = 'ok'").first();
      const since = lastImp && lastImp.t ? lastImp.t : '1970-01-01';
      const soldRes = await db.prepare(
        `SELECT oi.ap_code AS code, SUM(oi.qty) AS q FROM order_items oi
         JOIN orders o ON o.id = oi.order_id WHERE o.created_at > ? GROUP BY oi.ap_code`)
        .bind(since).all();
      const soldMap = {};
      for (const r of soldRes.results) soldMap[r.code] = Math.trunc(r.q);
      const codes = rows.map((r) => r.ap_code);
      const oldMap = {};
      for (let i = 0; i < codes.length; i += 50) {
        const slice = codes.slice(i, i + 50);
        const ph = slice.map(() => '?').join(',');
        const old = await db.prepare(
          `SELECT ap_code, stock FROM products WHERE ap_code IN (${ph})`).bind(...slice).all();
        for (const r of old.results) oldMap[r.ap_code] = Math.trunc(r.stock);
      }
      const imp = await db.prepare(
        "INSERT INTO feed_imports (source, rows_ok, rows_err, status) VALUES ('manual', ?, ?, 'ok') RETURNING id")
        .bind(rows.length, errors.length).first();
      const recon = { since_last_import: since, checked: 0, new_products: 0, diffs: [] };
      let n = 0;
      for (const r of rows) {
        await db.prepare(
          `INSERT INTO products (ap_code, name, brand, category, ean, purchase_net_grosze, stock, image_url, active, updated_at, feed_imported_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'), datetime('now'))
           ON CONFLICT(ap_code) DO UPDATE SET name = excluded.name, brand = excluded.brand,
             category = excluded.category, ean = excluded.ean,
             purchase_net_grosze = excluded.purchase_net_grosze, stock = excluded.stock,
             image_url = excluded.image_url, active = 1, updated_at = datetime('now'),
             feed_imported_at = datetime('now')`)
          .bind(r.ap_code, r.name, r.brand, r.category, r.ean, r.purchase_net_grosze, r.stock, r.image_url).run();
        await db.prepare(
          `INSERT INTO stock_levels (ap_code, source, location, qty, reserved, feed_imported_at, updated_at)
           VALUES (?, 'AP', '', ?, 0, datetime('now'), datetime('now'))
           ON CONFLICT(ap_code, source, location) DO UPDATE SET
             qty = excluded.qty, feed_imported_at = datetime('now'), updated_at = datetime('now')`)
          .bind(r.ap_code, r.stock).run();
        if (oldMap[r.ap_code] === undefined) { recon.new_products += 1; }
        else {
          recon.checked += 1;
          const sold = soldMap[r.ap_code] || 0;
          const expected = oldMap[r.ap_code] - sold;
          const diff = r.stock - expected;
          if (diff !== 0 && recon.diffs.length < 200) {
            recon.diffs.push({ ap_code: r.ap_code, feed_old: oldMap[r.ap_code],
              sold_since: sold, expected, feed_new: r.stock, diff });
          }
        }
        n += 1;
      }
      await db.prepare('UPDATE feed_imports SET details = ? WHERE id = ?')
        .bind(JSON.stringify(recon), imp.id).run();
      await stockEvent(db, {
        type: 'feed_import', source: 'AP', qty_delta: 0, ref_type: 'feed_import',
        ref_id: imp.id, author: 'admin',
        reason: `Import feedu: ${n} produktów, ${recon.diffs.length} różnic uzgodnienia`,
      });
      return json({ success: true, data: { imported: n, warnings: errors, reconciliation: recon } });
    }
    if (path === '/api/admin/reconciliation' && req.method === 'GET') {
      const row = await db.prepare(
        "SELECT id, created_at, rows_ok, details FROM feed_imports WHERE status = 'ok' ORDER BY id DESC LIMIT 1").first();
      if (!row) return json({ success: true, data: null });
      return json({ success: true, data: {
        import_id: row.id, created_at: row.created_at, rows_ok: row.rows_ok,
        report: row.details ? JSON.parse(row.details) : null,
      } });
    }
    if (path === '/api/admin/orders' && req.method === 'GET') {
      const res = await db.prepare('SELECT * FROM orders ORDER BY id DESC LIMIT 100').all();
      return json({ success: true, data: res.results });
    }
    /* Kolejka oczekujących: każde zamówienie, które na coś czeka,
     * z nazwanym powodem i brakującą integracją. Nic nie ginie pod
     * ogólnym „w realizacji" — właściciel widzi, czy blokuje klient,
     * Stripe, czy brak umowy/sekretów Auto Partner. */
    if (path === '/api/admin/queue' && req.method === 'GET') {
      const state = integrationState(env);
      const res = await db.prepare(
        `SELECT * FROM orders
         WHERE status IN ('oczekuje_platnosci', 'queued_for_autopartner', 'queued_autopartner_unconfigured')
            OR payment_status IN ('sesja_wygasla', 'blad_sesji')
         ORDER BY id ASC LIMIT 200`).all();
      const queue = [];
      const counts = {};
      for (const o of res.results) {
        const reason = queueReason(o, state);
        if (!reason) continue;
        counts[reason.code] = (counts[reason.code] || 0) + 1;
        queue.push({
          order_id: o.id, created_at: o.created_at, buyer_email: o.buyer_email,
          total_grosze: o.total_grosze, total_label: formatPln(o.total_grosze),
          status: o.status, payment_status: o.payment_status || 'nie_dotyczy',
          reason_code: reason.code, reason_pl: reason.reason_pl, missing: reason.missing,
        });
      }
      return json({ success: true, data: { queue, counts, total: queue.length } });
    }
    /* Eksport księgowy pod SALDO: zamówienia z pozycjami za zakres
     * dat, CSV (`;`, kwoty w groszach i PLN) albo JSON. Droga ręczna
     * do księgowości, dopóki outbox nie ma konsumenta z kluczem
     * SALDO_API_KEY — te same dane, zero atrap. */
    if (path === '/api/admin/export/orders' && req.method === 'GET') {
      const from = (url.searchParams.get('from') || '1970-01-01').trim();
      const to = (url.searchParams.get('to') || '2999-12-31').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
        return err('VALIDATION_ERROR', 'Daty w formacie RRRR-MM-DD.', 422);
      }
      const ords = await db.prepare(
        `SELECT * FROM orders WHERE date(created_at) BETWEEN date(?) AND date(?)
         ORDER BY id ASC LIMIT 5000`).bind(from, to).all();
      const items = await db.prepare(
        `SELECT oi.* FROM order_items oi JOIN orders o ON o.id = oi.order_id
         WHERE date(o.created_at) BETWEEN date(?) AND date(?) ORDER BY oi.id`)
        .bind(from, to).all();
      const byOrder = {};
      for (const it of items.results) (byOrder[it.order_id] = byOrder[it.order_id] || []).push(it);
      const data = ords.results.map((o) => ({ ...o, items: byOrder[o.id] || [] }));
      if ((url.searchParams.get('format') || 'csv') === 'json') {
        return json({ success: true, data: { from, to, orders: data } });
      }
      return new Response(ordersExportCsv(data), {
        status: 200,
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="store-zamowienia-${from}-${to}.csv"`,
        },
      });
    }

    /* ----- magazyn: przegląd ----- */
    if (path === '/api/admin/warehouse' && req.method === 'GET') {
      await expireReservations(db);
      const feed = await db.prepare(
        'SELECT MAX(feed_imported_at) AS t FROM products').first();
      const levels = await db.prepare(
        `SELECT source, location, COUNT(*) AS products, SUM(qty) AS qty, SUM(reserved) AS reserved
         FROM stock_levels GROUP BY source, location ORDER BY source, location`).all();
      const reservations = await db.prepare(
        `SELECT r.*, o.status AS order_status FROM reservations r
         JOIN orders o ON o.id = r.order_id
         WHERE r.status = 'aktywna' ORDER BY r.expires_at LIMIT 200`).all();
      const resAp = await activeReservations(db, 'AP');
      const low = await db.prepare(
        `SELECT ap_code, name, stock FROM products WHERE active = 1 AND stock > 0 ORDER BY stock ASC LIMIT 500`).all();
      const lowList = low.results
        .map((p) => ({ ap_code: p.ap_code, name: p.name, feed_stock: p.stock,
          available: availableFromMirror(p.stock, resAp[p.ap_code] || 0, s.safetyBuffer) }))
        .filter((p) => p.available <= s.safetyBuffer).slice(0, 50);
      const daily = await db.prepare(
        `SELECT (SELECT COUNT(*) FROM orders WHERE date(created_at) = date('now')) AS orders_today,
                (SELECT COALESCE(SUM(total_grosze), 0) FROM orders WHERE date(created_at) = date('now')) AS orders_total_grosze,
                (SELECT COUNT(*) FROM returns WHERE date(created_at) = date('now')) AS returns_today,
                (SELECT COUNT(*) FROM returns WHERE status = 'zgloszony') AS returns_open,
                (SELECT COUNT(*) FROM returns WHERE kind = 'reklamacja' AND status NOT IN ('zamkniety', 'rozpatrzony') AND due_at IS NOT NULL AND due_at < datetime('now')) AS complaints_overdue`).first();
      const ownRows = await db.prepare(
        `SELECT ap_code, location, qty, reserved FROM stock_levels
         WHERE source = 'OWN' AND qty > 0 ORDER BY ap_code, location LIMIT 200`).all();
      return json({ success: true, data: {
        settings: s,
        feed: { last_imported_at: feed.t || null,
          age_hours: feed.t ? Math.round(feedAgeHours(feed.t, nowMs) * 10) / 10 : null,
          stale: isFeedStale(feed.t, nowMs, s.feedStaleHours) },
        levels: levels.results, own_stock: ownRows.results,
        reservations_active: reservations.results,
        low_stock: lowList, daily,
      } });
    }
    if (path === '/api/admin/stock-events' && req.method === 'GET') {
      const limit = Math.min(500, Math.max(1, parseInt(url.searchParams.get('limit') || '100', 10) || 100));
      const res = await db.prepare(
        'SELECT * FROM stock_events ORDER BY id DESC LIMIT ?').bind(limit).all();
      return json({ success: true, data: res.results });
    }
    if (path === '/api/admin/outbox' && req.method === 'GET') {
      const res = await db.prepare(
        'SELECT * FROM outbox_events ORDER BY id DESC LIMIT 100').all();
      return json({ success: true, data: res.results });
    }

    /* ----- magazyn: zwroty ----- */
    if (path === '/api/admin/returns' && req.method === 'GET') {
      const rets = await db.prepare('SELECT * FROM returns ORDER BY id DESC LIMIT 100').all();
      const items = await db.prepare('SELECT * FROM return_items ORDER BY id').all();
      const byRet = {};
      for (const it of items.results) (byRet[it.return_id] = byRet[it.return_id] || []).push(it);
      return json({ success: true, data: rets.results.map((r) => ({ ...r, items: byRet[r.id] || [] })) });
    }
    const mReceive = path.match(/^\/api\/admin\/returns\/(\d+)\/receive$/);
    if (mReceive && req.method === 'POST') {
      const retId = Number(mReceive[1]);
      const ret = await db.prepare('SELECT * FROM returns WHERE id = ?').bind(retId).first();
      if (!ret) return err('NOT_FOUND', 'Zgłoszenie nie istnieje.', 404);
      if (ret.status === 'przyjety') return err('ALREADY_RECEIVED', 'Zwrot już przyjęty.', 409);
      const body = await req.json().catch(() => ({}));
      const assessments = Array.isArray(body.items) ? body.items : [];
      const items = await db.prepare('SELECT * FROM return_items WHERE return_id = ?').bind(retId).all();
      const year = new Date().getFullYear();
      const cnt = await db.prepare(
        "SELECT COUNT(*) AS n FROM warehouse_docs WHERE type = 'PZ-ZWROT' AND strftime('%Y', created_at) = ?")
        .bind(String(year)).first();
      const doc = await db.prepare(
        `INSERT INTO warehouse_docs (number, type, basis, status)
         VALUES (?, 'PZ-ZWROT', ?, 'zatwierdzony') RETURNING id`)
        .bind(docNumber('PZ-ZWROT', year, cnt.n + 1), `zwrot #${retId}, zamówienie #${ret.order_id}`).first();
      const received = [];
      for (const it of items.results) {
        const a = assessments.find((x) => Number(x.item_id) === it.id) || {};
        const condition = RETURN_CONDITIONS.includes(a.condition) ? a.condition : 'jak_nowa';
        await db.prepare('UPDATE return_items SET condition = ?, decision = ?, doc_id = ? WHERE id = ?')
          .bind(condition, 'oczekiwanie', doc.id, it.id).run();
        await db.prepare(
          'INSERT INTO warehouse_doc_items (doc_id, ap_code, name, qty, location) VALUES (?, ?, ?, ?, ?)')
          .bind(doc.id, it.ap_code, it.name, it.qty, 'ZWROTY').run();
        await levelDelta(db, it.ap_code, 'OWN', 'ZWROTY', it.qty, 0);
        await stockEvent(db, {
          type: 'pz_zwrot', ap_code: it.ap_code, source: 'OWN', location: 'ZWROTY',
          qty_delta: it.qty, ref_type: 'warehouse_doc', ref_id: doc.id, author: 'admin',
          reason: `Przyjęcie zwrotu #${retId}, ocena stanu: ${condition}`,
        });
        received.push({ ap_code: it.ap_code, qty: it.qty, condition });
      }
      await db.prepare(
        "UPDATE returns SET status = 'przyjety', received_at = datetime('now') WHERE id = ?").bind(retId).run();
      await outbox(db, env, 'SALDO', 'zwrot_przyjety', {
        return_id: retId, order_id: ret.order_id, doc_number: docNumber('PZ-ZWROT', year, cnt.n + 1),
        items: received,
      });
      return json({ success: true, data: { returnId: retId, docId: doc.id,
        docNumber: docNumber('PZ-ZWROT', year, cnt.n + 1), items: received } });
    }
    const mDecide = path.match(/^\/api\/admin\/returns\/(\d+)\/decide$/);
    if (mDecide && req.method === 'POST') {
      const retId = Number(mDecide[1]);
      const body = await req.json().catch(() => ({}));
      const item = await db.prepare(
        'SELECT * FROM return_items WHERE id = ? AND return_id = ?')
        .bind(Number(body.item_id), retId).first();
      if (!item) return err('NOT_FOUND', 'Pozycja zwrotu nie istnieje.', 404);
      if (!RETURN_DECISIONS.includes(body.decision)) {
        return err('VALIDATION_ERROR', 'Decyzja spoza listy.', 422);
      }
      const decision = body.decision;
      const year = new Date().getFullYear();
      let docNo = null;
      if (decision === 'sprzedaz_wlasna') {
        await levelDelta(db, item.ap_code, 'OWN', 'ZWROTY', -item.qty, 0);
        await levelDelta(db, item.ap_code, 'OWN', 'MAGAZYN', item.qty, 0);
        await stockEvent(db, { type: 'przeniesienie', ap_code: item.ap_code, source: 'OWN',
          location: 'MAGAZYN', qty_delta: item.qty, ref_type: 'return', ref_id: retId,
          author: 'admin', reason: `Zwrot #${retId}: sztuka jak nowa → półka sprzedażowa` });
        await stockEvent(db, { type: 'przeniesienie', ap_code: item.ap_code, source: 'OWN',
          location: 'ZWROTY', qty_delta: -item.qty, ref_type: 'return', ref_id: retId,
          author: 'admin', reason: `Zwrot #${retId}: zejście ze strefy zwrotów` });
      } else if (decision === 'zwrot_ap' || decision === 'utylizacja') {
        const type = decision === 'zwrot_ap' ? 'WZ' : 'RW';
        const cnt = await db.prepare(
          'SELECT COUNT(*) AS n FROM warehouse_docs WHERE type = ? AND strftime(\'%Y\', created_at) = ?')
          .bind(type, String(year)).first();
        docNo = docNumber(type, year, cnt.n + 1);
        const doc = await db.prepare(
          `INSERT INTO warehouse_docs (number, type, basis, status)
           VALUES (?, ?, ?, 'zatwierdzony') RETURNING id`)
          .bind(docNo, type, decision === 'zwrot_ap'
            ? `zwrot do Auto Partner, zwrot klienta #${retId}`
            : `utylizacja sztuki ze zwrotu #${retId} (stan: ${item.condition || '—'})`).first();
        await db.prepare(
          'INSERT INTO warehouse_doc_items (doc_id, ap_code, name, qty, location) VALUES (?, ?, ?, ?, ?)')
          .bind(doc.id, item.ap_code, item.name, item.qty, 'ZWROTY').run();
        await levelDelta(db, item.ap_code, 'OWN', 'ZWROTY', -item.qty, 0);
        await stockEvent(db, {
          type: decision === 'zwrot_ap' ? 'wz_zwrot_ap' : 'rw_utylizacja',
          ap_code: item.ap_code, source: 'OWN', location: 'ZWROTY', qty_delta: -item.qty,
          ref_type: 'warehouse_doc', ref_id: doc.id, author: 'admin',
          reason: `Dokument ${docNo}, zwrot #${retId}`,
        });
      }
      await db.prepare('UPDATE return_items SET decision = ? WHERE id = ?')
        .bind(decision, item.id).run();
      return json({ success: true, data: { returnId: retId, itemId: item.id, decision, docNumber: docNo } });
    }
    return err('NOT_FOUND', 'Nieznany endpoint panelu.', 404);
  }

  /* ----- CORE: odczyt stanów i raport dzienny (tylko klucz aplikacji) ----- */
  if (path === '/api/core/stock' && req.method === 'GET') {
    if (!env.CORE_API_KEY) return err('CORE_UNCONFIGURED', 'Odczyt dla CORE nieskonfigurowany: brak sekretu CORE_API_KEY na Workerze.', 503);
    if (!safeEqual(req.headers.get('authorization') || '', `Bearer ${env.CORE_API_KEY}`)) return err('UNAUTHORIZED', 'Brak dostępu.', 401);
    await expireReservations(db);
    const resAp = await activeReservations(db, 'AP');
    const resOwn = await activeReservations(db, 'OWN');
    const ownMap = await ownLevels(db);
    const code = (url.searchParams.get('ap_code') || '').trim();
    if (code) {
      const p = await db.prepare('SELECT * FROM products WHERE ap_code = ?').bind(code).first();
      if (!p) return err('NOT_FOUND', 'Produkt nieznany.', 404);
      return json({ success: true, data: publicProduct(p, s,
        availabilityOf(p, s, resAp, resOwn, ownMap, nowMs)) });
    }
    const daily = await db.prepare(
      `SELECT (SELECT COUNT(*) FROM orders WHERE date(created_at) = date('now')) AS orders_today,
              (SELECT COUNT(*) FROM returns WHERE date(created_at) = date('now')) AS returns_today,
              (SELECT COUNT(*) FROM reservations WHERE status = 'aktywna') AS reservations_active,
              (SELECT MAX(feed_imported_at) FROM products) AS last_feed`).first();
    return json({ success: true, data: {
      date: new Date(nowMs).toISOString().slice(0, 10),
      orders_today: daily.orders_today, returns_today: daily.returns_today,
      reservations_active: daily.reservations_active,
      feed: { last_imported_at: daily.last_feed,
        stale: isFeedStale(daily.last_feed, nowMs, s.feedStaleHours) },
      note: 'Odczyt tylko do raportów CORE. CORE nie zmienia stanów, cen ani dokumentów (analiza §10.3).',
    } });
  }

  /* ----- czat do CORE (Brain API; uczciwy stan bez klucza) ----- */
  if (path === '/api/core/chat' && req.method === 'POST') {
    if (!env.CORE_API_KEY) {
      return json({ success: true, data: {
        state: 'core_unconfigured',
        reply: 'Czat z CORE nie jest jeszcze podłączony w sklepie STORE (brak klucza aplikacji CORE na Workerze). Skorzystaj z aplikacji CORE: https://core.axelgadomski.workers.dev',
      } });
    }
    const body = await req.json().catch(() => ({}));
    const r = await fetch('https://core.axelgadomski.workers.dev/v1/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${env.CORE_API_KEY}` },
      body: JSON.stringify({ message: String(body.message || ''), app: 'store' }),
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
const cart = JSON.parse(localStorage.getItem('store_cart') || localStorage.getItem('czestuj_cart') || localStorage.getItem('axdrive_cart') || '[]');
function saveCart(){ localStorage.setItem('store_cart', JSON.stringify(cart)); renderCart(); }
function money(g){ return (g/100).toFixed(2).replace('.', ',') + ' zł'; }
async function loadCategories(){
  const r = await fetch('/api/categories');
  const j = await r.json();
  const sel = $('#cat');
  if(!sel || !j.success) return;
  for(const c of j.data){
    const o = document.createElement('option');
    o.value = c.category; o.textContent = c.category + ' (' + c.n + ')';
    sel.appendChild(o);
  }
}
async function loadBrands(){
  const r = await fetch('/api/brands');
  const j = await r.json();
  const sel = $('#brand');
  if(!sel || !j.success) return;
  for(const c of j.data){
    const o = document.createElement('option');
    o.value = c.brand; o.textContent = c.brand + ' (' + c.n + ')';
    sel.appendChild(o);
  }
}
async function loadProducts(){
  const q = encodeURIComponent($('#q').value || '');
  const cat = encodeURIComponent($('#cat') ? $('#cat').value : '');
  const brand = encodeURIComponent($('#brand') ? $('#brand').value : '');
  const sort = encodeURIComponent($('#sort') ? $('#sort').value : 'name');
  const avail = ($('#avail') && $('#avail').checked) ? '1' : '0';
  const r = await fetch('/api/products?limit=60&search=' + q + '&category=' + cat + '&brand=' + brand + '&sort=' + sort + '&available=' + avail);
  const j = await r.json();
  const box = $('#products'); box.innerHTML = '';
  const feedNote = $('#feed-note');
  if(feedNote && j.data.feed){
    feedNote.textContent = j.data.feed.last_imported_at
      ? ('Stany z feedu Auto Partner z ' + j.data.feed.last_imported_at + (j.data.feed.stale ? ' — starsze niż ' + j.data.feed.stale_threshold_hours + ' h: dostępność potwierdzamy przy zamówieniu.' : '.'))
      : 'Katalog czeka na pierwszy import feedu Auto Partner.';
  }
  if(!j.data.products.length){
    box.innerHTML = '<p class="mut">Brak produktów w katalogu. Oferta pojawi się po imporcie feedu Auto Partner przez właściciela.</p>';
    return;
  }
  for(const p of j.data.products){
    const d = document.createElement('article'); d.className = 'card';
    d.innerHTML = (p.image_url ? '<img class="pimg" alt="" loading="lazy">' : '')
      + '<h3><a></a></h3><p class="mut brand"></p><p class="price"></p>'
      + '<p class="mut stock"><span class="st"></span><span class="stxt"></span></p><button>Dodaj do koszyka</button>';
    const img = d.querySelector('.pimg');
    if(img) img.src = p.image_url;
    const link = d.querySelector('a');
    link.textContent = p.name;
    link.href = '/produkt/' + encodeURIComponent(p.ap_code);
    d.querySelector('.brand').textContent = (p.brand || '') + ' · kod AP: ' + p.ap_code + (p.ean ? ' · EAN: ' + p.ean : '');
    d.querySelector('.price').textContent = p.price_label;
    const chip = d.querySelector('.st');
    if(p.available <= 0){ chip.className = 'st st-bad'; chip.textContent = 'niedostępny'; }
    else if(p.availability_status === 'do_potwierdzenia'){ chip.className = 'st st-warn'; chip.textContent = 'do potwierdzenia'; }
    else { chip.className = 'st st-ok'; chip.textContent = 'dostępny'; }
    let st = 'Dostępne: ' + p.available + ' szt.';
    if(p.own_stock > 0) st += ' · w tym własne: ' + p.available_own + ' szt.';
    d.querySelector('.stxt').textContent = st;
    const btn = d.querySelector('button');
    if(p.available <= 0){ btn.disabled = true; btn.textContent = 'Niedostępny'; }
    btn.onclick = () => { cart.push({ap_code: p.ap_code, qty: 1, name: p.name, price_grosze: p.price_grosze}); saveCart(); };
    box.appendChild(d);
  }
}
function renderCart(){
  const box = $('#cart-items'); if(!box) return; box.innerHTML = '';
  let total = 0;
  cart.forEach((it, i) => {
    total += it.price_grosze * it.qty;
    const row = document.createElement('div'); row.className = 'cart-row';
    row.innerHTML = '<span></span><span></span><button class="ghost">Usuń</button>';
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
  if(j.success && j.data.checkout_url){ cart.length = 0; saveCart(); window.location.href = j.data.checkout_url; return; }
  if(j.success){
    msg.textContent = 'Zamówienie nr ' + j.data.orderId + ' przyjęte (' + j.data.total_label + '). ' + j.data.note;
    if(j.data.status_url){
      const a = document.createElement('a');
      a.href = j.data.status_url; a.textContent = 'Sprawdź status zamówienia nr ' + j.data.orderId;
      msg.appendChild(document.createElement('br')); msg.appendChild(a);
    }
    cart.length = 0; saveCart();
  }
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
  if($('#products')){ loadCategories(); loadBrands(); loadProducts(); }
  const qs = new URLSearchParams(location.search);
  const om = $('#order-msg');
  if(om && qs.get('platnosc') === 'powrot') om.textContent = 'Wróciłeś ze strony płatności Stripe. Zamówienie nr ' + (qs.get('zamowienie') || '') + ' aktywuje się po potwierdzeniu płatności przez Stripe (webhook) — sam powrót na stronę niczego nie aktywuje.';
  if(om && qs.get('platnosc') === 'anulowana') om.textContent = 'Płatność została anulowana. Zamówienie nr ' + (qs.get('zamowienie') || '') + ' nie zostało opłacone — sklep skontaktuje się w sprawie dalszych kroków.';
  renderCart();
  const sb = $('#search-btn'); if(sb) sb.onclick = loadProducts;
  const cf = $('#checkout-form'); if(cf) cf.addEventListener('submit', checkout);
  const chf = $('#chat-form'); if(chf) chf.addEventListener('submit', sendChat);
  const ct = $('#chat-toggle'); if(ct) ct.onclick = () => { $('#chat-panel').classList.toggle('open'); };
});
`;

export const PRODUCT_JS = `
const cart = JSON.parse(localStorage.getItem('store_cart') || localStorage.getItem('czestuj_cart') || localStorage.getItem('axdrive_cart') || '[]');
document.addEventListener('DOMContentLoaded', () => {
  const btn = document.querySelector('#add-cart');
  const cnt = document.querySelector('#cart-count');
  if(cnt) cnt.textContent = cart.length;
  if(!btn) return;
  btn.onclick = () => {
    const qty = Math.max(1, parseInt(document.querySelector('#qty').value || '1', 10) || 1);
    for(let i = 0; i < qty; i++) cart.push({ ap_code: btn.dataset.code, qty: 1, name: btn.dataset.name, price_grosze: Number(btn.dataset.price) });
    localStorage.setItem('store_cart', JSON.stringify(cart));
    if(cnt) cnt.textContent = cart.length;
    btn.textContent = 'Dodano ✓ — koszyk na stronie głównej';
  };
});
`;

export const RETURN_JS = `
async function sendReturn(ev){
  ev.preventDefault();
  const f = ev.target;
  const body = { orderId: Number(f.orderId.value), buyerEmail: f.buyerEmail.value,
    kind: f.kind.value, reason: f.reason.value, description: f.description.value,
    items: [{ ap_code: f.ap_code.value, qty: Number(f.qty.value) }] };
  const r = await fetch('/api/returns', { method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body) });
  const j = await r.json();
  const msg = document.querySelector('#ret-msg');
  msg.textContent = j.success ? ('Zgłoszenie nr ' + j.data.returnId + ' przyjęte. ' + j.data.note) : ('Błąd: ' + j.error.message);
}
document.addEventListener('DOMContentLoaded', () => {
  const f = document.querySelector('#return-form');
  if(f) f.addEventListener('submit', sendReturn);
});
`;

function pageShell(title, body, meta = {}) {
  const idn = IDENTITY_STORE;
  const desc = meta.description
    || 'STORE — części samochodowe w modelu dropshippingu Auto Partner: katalog, ceny brutto, dostępność z feedu, zwroty i reklamacje online.';
  return `<!doctype html>
<html lang="pl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} — STORE</title>
<meta name="description" content="${escapeAttr(desc)}">
<meta property="og:title" content="${escapeAttr(title)} — STORE">
<meta property="og:description" content="${escapeAttr(desc)}">
<meta property="og:type" content="${meta.ogType || 'website'}">
<meta property="og:locale" content="pl_PL">${meta.head || ''}
<style>
/* AETHER (przyrost rodzinny 2026-12-16): warstwa wizualna sklepu
 * podniesiona do standardu CORE 0.32.0 — szkło i hairline'y na
 * graficie, dyscyplina Muse × Apple, typografia klasy SF, jeden
 * akcent podmiotu (grafit i limonka z rejestru: ${idn.accentLight}
 * na papierze, ${idn.accentDark} na graficie). Tylko prezentacja:
 * żadna reguła nie zmienia zachowania sklepu ani magazynu.
 * Kontrast tekstu >= 4,5:1 w obu motywach; poświata jest dekoracją. */
:root{
  color-scheme:dark;
  --acc:${idn.accentDark}; --soft:${idn.softDark}; --acc-ink:#16240a;
  --bg:#0b0e13; --panel:#12161d; --panel2:#171c26; --line:#2b3648;
  --txt:#eef3f9; --mut:#a9b6c6;
  --edge:rgba(163,230,53,.16); --glow:rgba(163,230,53,.45); --light:#d9f99d;
  --glass-hi:rgba(255,255,255,.05); --glass-lo:rgba(255,255,255,.015);
  --header-bg:rgba(11,14,19,.88); --shaft:rgba(217,249,157,.07);
  --bad:#ff6b6b; --warn:#ffb454;
}
@media (prefers-color-scheme: light){
  :root{
    color-scheme:light;
    --acc:${idn.accentLight}; --soft:${idn.softLight}; --acc-ink:#fff;
    --bg:#f6f7f9; --panel:#fff; --panel2:#f2f5f9; --line:#c9d2de;
    --txt:#131720; --mut:#4d5665;
    --edge:rgba(19,23,32,.12); --glow:rgba(55,65,81,.32); --light:#374151;
    --glass-hi:rgba(19,23,32,.045); --glass-lo:rgba(19,23,32,.015);
    --header-bg:rgba(255,255,255,.88); --shaft:rgba(55,65,81,.07);
    --bad:#c62f3b; --warn:#96600a;
  }
}
*{box-sizing:border-box}
::selection{background:var(--soft);color:var(--txt)}
body{
  margin:0;
  font:16px/1.55 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;
  -webkit-font-smoothing:antialiased; text-rendering:optimizeLegibility;
  color:var(--txt);
  background:
    radial-gradient(120% 340px at 50% -80px, var(--shaft), rgba(0,0,0,0) 70%),
    var(--bg);
}
header{
  display:flex;align-items:center;gap:12px;
  padding:13px 18px;
  border-bottom:1px solid var(--edge);
  position:sticky;top:0;z-index:5;
  background:var(--header-bg);
  backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);
}
.logo{font-size:26px;line-height:1;color:var(--acc);filter:drop-shadow(0 0 6px var(--glow))}
h1{font-size:17px;margin:0;letter-spacing:.14em;font-weight:650}
h1 a{color:var(--txt)}
.tag{color:var(--mut);font-size:13px}
.pill{
  margin-left:auto;font-size:13.5px;color:var(--mut);
  border:1px solid var(--line);border-radius:999px;padding:4px 12px;
  background:var(--glass-lo);backdrop-filter:blur(8px);
  font-variant-numeric:tabular-nums;white-space:nowrap;
}
.pill b{color:var(--txt)}
main{max-width:1080px;margin:0 auto;padding:18px 18px 34px}
@media (prefers-reduced-motion: no-preference){
  main{animation:aether-in .22s ease-out}
  @keyframes aether-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
}
.bar{display:flex;gap:10px;margin-bottom:14px;flex-wrap:wrap;align-items:center}
input,textarea,select{
  padding:11px 13px;min-height:44px;width:100%;
  border:1px solid var(--line);border-radius:10px;
  background:var(--panel2);color:var(--txt);
  font:inherit;font-size:16px;
  transition:border-color .2s ease,box-shadow .2s ease;
}
input:focus,textarea:focus,select:focus{
  outline:none;border-color:var(--acc);
  box-shadow:0 0 0 3px var(--soft),0 0 14px var(--soft);
}
button{
  font:inherit;font-size:15.5px;font-weight:600;cursor:pointer;
  background:var(--acc);color:var(--acc-ink);
  border:1px solid transparent;border-radius:10px;
  padding:10px 17px;min-height:44px;
  box-shadow:0 0 12px var(--soft);
  transition:box-shadow .2s ease,transform .12s ease,border-color .2s ease,background .2s ease;
}
button:hover{box-shadow:0 0 18px var(--glow)}
button:active{transform:scale(.98)}
button:disabled{opacity:.45;cursor:not-allowed;box-shadow:none;transform:none}
button.ghost{
  background:transparent;color:var(--txt);
  border:1px solid var(--line);box-shadow:none;font-weight:500;
}
button.ghost:hover{border-color:var(--acc);box-shadow:0 0 10px var(--soft)}
button:focus-visible,a:focus-visible{outline:2px solid var(--acc);outline-offset:2px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:14px}
.card{
  background:linear-gradient(180deg,var(--glass-hi),var(--glass-lo) 42%,var(--panel));
  border:1px solid var(--line);border-top-color:var(--edge);
  border-radius:14px;padding:16px;
  box-shadow:inset 0 1px 0 rgba(255,255,255,.04),0 12px 32px rgba(0,0,0,.22);
  backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);
  display:flex;flex-direction:column;gap:6px;
  transition:border-color .2s ease,transform .15s ease,box-shadow .2s ease;
}
.card:hover{border-color:var(--acc);box-shadow:inset 0 1px 0 rgba(255,255,255,.04),0 14px 36px rgba(0,0,0,.28),0 0 14px var(--soft)}
.prod-img{
  width:100%;max-width:340px;object-fit:contain;
  background:var(--panel2);border:1px solid var(--line);border-radius:12px;padding:8px;
}
.card img.pimg{
  width:100%;height:150px;object-fit:contain;
  background:var(--panel2);border:1px solid var(--line);border-radius:10px;
  padding:8px;
}
.card h3{margin:2px 0;font-size:16px;line-height:1.35}
.card h3 a{color:var(--txt);text-decoration:none}
.card h3 a:hover{color:var(--acc)}
.card .brand{font-size:13px}
.card button{margin-top:auto}
.price{
  font-size:21px;font-weight:700;color:var(--acc);
  font-variant-numeric:tabular-nums;letter-spacing:-.01em;margin:2px 0;
}
.mut{color:var(--mut)}
.stock{font-size:13.5px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.st{
  display:inline-block;padding:2px 9px;border-radius:999px;
  border:1px solid var(--line);font-size:12px;font-weight:650;
  letter-spacing:.02em;white-space:nowrap;color:var(--mut);
}
.st-ok{color:var(--acc);border-color:var(--acc);background:var(--soft)}
.st-warn{color:var(--warn);border-color:var(--warn)}
.st-bad{color:var(--bad);border-color:var(--bad)}
section.panel{
  background:linear-gradient(180deg,var(--glass-hi),var(--glass-lo) 42%,var(--panel));
  border:1px solid var(--line);border-top-color:var(--edge);
  border-radius:14px;padding:18px;margin-top:16px;
  box-shadow:inset 0 1px 0 rgba(255,255,255,.04),0 12px 32px rgba(0,0,0,.22);
  backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);
}
section.panel h2{font-size:18px;margin:0 0 10px;letter-spacing:.01em}
section.panel h3{
  font-size:12.5px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;
  color:var(--mut);margin:18px 0 8px;
}
#feed-note{font-size:12.5px;min-height:16px;margin:0 0 10px}
.cart-row{
  display:flex;justify-content:space-between;align-items:center;gap:10px;
  padding:8px 0;border-bottom:1px dashed var(--line);
  font-variant-numeric:tabular-nums;
}
.cart-row button{min-height:36px;padding:6px 12px;font-size:14px}
.total-big{
  font-size:28px;font-weight:250;line-height:1.1;
  font-variant-numeric:tabular-nums;color:var(--txt);
}
form .row{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:10px}
#chat-panel{
  position:fixed;right:16px;bottom:84px;width:min(92vw,370px);z-index:40;
  background:linear-gradient(180deg,var(--glass-hi),var(--glass-lo) 42%,var(--panel));
  border:1px solid var(--line);border-top-color:var(--edge);border-radius:16px;
  padding:16px;display:none;
  box-shadow:0 18px 44px rgba(0,0,0,.4);
  backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);
}
#chat-panel.open{display:block}
#chat-panel h3{margin:0 0 8px;font-size:16px}
#chat-log p{
  margin:0 0 8px;padding:9px 13px;border-radius:13px;
  background:var(--panel2);border:1px solid var(--line);border-top-color:var(--edge);
  font-size:14.5px;
}
#chat-toggle{
  position:fixed;right:16px;bottom:16px;z-index:41;border-radius:999px;
  padding:12px 18px;box-shadow:0 0 16px var(--soft),0 10px 26px rgba(0,0,0,.35);
}
footer{
  padding:18px;color:var(--mut);font-size:13.5px;text-align:center;
  border-top:1px solid var(--edge);max-width:1080px;margin:0 auto;line-height:1.9;
}
a{color:var(--acc)}
.szkielet{
  border:1px dashed var(--acc);border-radius:10px;
  padding:10px 14px;background:var(--soft);
}
table{border-collapse:collapse;width:100%;font-size:14.5px}
td,th{border-bottom:1px solid var(--line);padding:7px 8px;text-align:left;vertical-align:top}
th{
  font-size:11.5px;text-transform:uppercase;letter-spacing:.08em;
  color:var(--mut);font-weight:600;
}
tbody tr{transition:background .15s ease}
tbody tr:hover{background:var(--soft)}
pre{
  background:var(--panel2);border:1px solid var(--line);border-radius:10px;
  padding:12px 14px;overflow:auto;
  font:12.5px/1.55 ui-monospace,'SF Mono',Menlo,Consolas,monospace;
  font-variant-numeric:tabular-nums;color:var(--mut);white-space:pre-wrap;overflow-wrap:anywhere;
}
label input[type="checkbox"]{accent-color:var(--acc);width:16px;height:16px;min-height:0}
::-webkit-scrollbar{width:10px;height:10px}
::-webkit-scrollbar-thumb{background:var(--line);border-radius:99px}
::-webkit-scrollbar-track{background:transparent}
@media (max-width:640px){
  main{padding:14px 12px 30px}
  header{flex-wrap:wrap;row-gap:6px;padding:11px 12px}
  .pill{margin-left:0}
  form .row{grid-template-columns:1fr}
  .bar{flex-direction:column;align-items:stretch}
  .bar>*{width:100%}
  .bar select{max-width:none!important}
  table{font-size:13.5px}
  td,th{padding:5px 6px;overflow-wrap:anywhere}
  .grid{grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:10px}
  .total-big{font-size:24px}
}
@media (prefers-reduced-motion: reduce){
  *,*::before,*::after{
    animation-duration:.001s!important;animation-iteration-count:1!important;
    transition-duration:.001s!important;scroll-behavior:auto!important;
  }
  .card:hover{transform:none}
}
@media (prefers-contrast: more){
  .card,section.panel,#chat-panel{border-width:2px;box-shadow:none;backdrop-filter:none}
  button,.pill .dot{box-shadow:none}
}
</style></head><body>${body}</body></html>`;
}

function headerHtml() {
  return `<header><span class="logo">${IDENTITY_STORE.icon}</span>
<div><h1><a href="/" style="color:var(--txt);text-decoration:none">STORE</a></h1><div class="tag">Części samochodowe · dropshipping Auto Partner · rodzina LUMEN</div></div>
<span class="pill">Koszyk: <b id="cart-count">0</b></span></header>`;
}
function footerHtml() {
  return `<footer>STORE · ekosystem LUMEN · <a href="/regulamin">Regulamin</a> · <a href="/wysylka">Wysyłka</a> · <a href="/zwroty">Zwroty i reklamacje</a> · <a href="/zwrot">Zgłoś zwrot</a> · <a href="https://core.axelgadomski.workers.dev/applink">AppLink — jedno konto ekosystemu</a> · <a href="/admin">Panel właściciela</a></footer>`;
}
function chatHtml() {
  return `<div id="chat-panel"><h3 style="margin-top:0">Zapytaj CORE</h3>
<div id="chat-log"></div>
<form id="chat-form" style="display:flex;gap:.5rem"><input id="chat-input" placeholder="Np. dobierz klocki do mojego auta…"><button>Wyślij</button></form></div>
<button id="chat-toggle">⬢ Zapytaj CORE</button>`;
}

function storefrontPage(state) {
  const body = `${headerHtml()}
<main>
<div class="bar"><input id="q" type="search" placeholder="Szukaj części: nazwa, marka, kod AP, EAN…">
<select id="cat" style="max-width:260px"><option value="">Wszystkie kategorie</option></select>
<select id="brand" style="max-width:220px"><option value="">Wszystkie marki</option></select>
<select id="sort" style="max-width:220px"><option value="name">Sortuj: nazwa</option><option value="price_asc">Cena: od najniższej</option><option value="price_desc">Cena: od najwyższej</option></select>
<label class="mut" style="display:flex;align-items:center;gap:6px"><input id="avail" type="checkbox" style="width:auto"> Tylko dostępne</label>
<button id="search-btn">Szukaj</button></div>
<p id="feed-note" class="mut"></p>
<div id="products" class="grid"></div>
<section class="panel"><h2>Koszyk i zamówienie</h2>
<div id="cart-items"></div>
<p>Razem: <span class="total-big" id="cart-total">0,00 zł</span></p>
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
${chatHtml()}
${footerHtml()}
<script>${CLIENT_JS}</script>`;
  return pageShell('Sklep', body);
}

function productPage(p) {
  const av = p;
  const feedLine = av.feed_imported_at
    ? `Stan z feedu Auto Partner z ${av.feed_imported_at}${av.availability_status === 'do_potwierdzenia' ? ' — starszy niż próg: dostępność potwierdzimy przy realizacji zamówienia' : ''}.`
    : 'Brak danych feedu dla tego produktu.';
  const body = `${headerHtml()}
<main>
<p><a href="/">← Wróć do katalogu</a></p>
<section class="panel" style="margin-top:0">
<h2 style="margin-top:0">${escapeHtml(p.name)}</h2>
${p.image_url ? `<p><img class="prod-img" src="${escapeAttr(p.image_url)}" alt=""></p>` : ''}
<table>
<tr><th>Marka</th><td>${escapeHtml(p.brand || '—')}</td></tr>
<tr><th>Kategoria</th><td>${escapeHtml(p.category || '—')}</td></tr>
<tr><th>Kod towaru AP</th><td>${escapeHtml(p.ap_code)}</td></tr>
<tr><th>EAN</th><td>${escapeHtml(p.ean || '—')}</td></tr>
<tr><th>Cena brutto</th><td class="price">${p.price_label}</td></tr>
<tr><th>Dostępność</th><td>${av.available} szt. (w tym własne: ${av.available_own} szt., Auto Partner: ${av.available_ap} szt.)<br><span class="mut">${feedLine}</span></td></tr>
</table>
<div class="bar" style="margin-top:1rem;max-width:340px">
<input id="qty" type="number" value="1" min="1" max="999">
<button id="add-cart" data-code="${escapeAttr(p.ap_code)}" data-name="${escapeAttr(p.name)}" data-price="${p.price_grosze}" ${av.available <= 0 ? 'disabled' : ''}>${av.available <= 0 ? 'Niedostępny' : 'Dodaj do koszyka'}</button>
</div>
<p class="mut">Koszyk i finalizacja zamówienia znajdują się na <a href="/">stronie głównej sklepu</a>.</p>
</section></main>
${chatHtml()}
${footerHtml()}
<script>${PRODUCT_JS}</script>
<script>${CLIENT_JS}</script>`;
  const ld = {
    '@context': 'https://schema.org', '@type': 'Product',
    name: p.name, sku: p.ap_code,
    ...(p.brand ? { brand: { '@type': 'Brand', name: p.brand } } : {}),
    ...(p.ean ? { gtin13: p.ean } : {}),
    offers: {
      '@type': 'Offer', priceCurrency: 'PLN',
      price: (Number(p.price_grosze) / 100).toFixed(2),
      availability: av.available > 0 ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
    },
  };
  return pageShell(p.name, body, {
    ogType: 'product',
    description: `${p.name}${p.brand ? ' (' + p.brand + ')' : ''} — cena brutto ${p.price_label}, dostępność: ${av.available} szt. STORE, dropshipping Auto Partner.`,
    head: `\n<script type="application/ld+json">${JSON.stringify(ld)}</script>`,
  });
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escapeAttr(s) { return escapeHtml(s); }

function infoPage(kind) {
  const pages = {
    regulamin: { title: 'Regulamin sklepu', body: `
<p class="szkielet"><b>SZKIELET STRONY — treść do uzupełnienia przez właściciela przed startem sprzedaży.</b>
Poniższe punkty to szkielet struktury regulaminu, nie obowiązująca treść prawna.</p>
<h3>1. Sprzedawca</h3><p class="mut">[do uzupełnienia: pełna nazwa firmy, adres, NIP, e-mail kontaktowy — po rejestracji działalności]</p>
<h3>2. Model realizacji</h3><p>Zamówienia realizowane są w modelu dropshippingu: towar kompletuje i wysyła do kupującego Auto Partner SA na zlecenie sklepu. Sprzedawcą wobec kupującego jest sklep STORE.</p>
<h3>3. Ceny i płatność</h3><p class="mut">[do uzupełnienia: metody płatności, moment zawarcia umowy, zasady potwierdzania dostępności przy stanach z okresowego feedu]</p>
<h3>4. Reklamacje i odstąpienie</h3><p>Zasady opisuje strona <a href="/zwroty">Zwroty i reklamacje</a>.</p>` },
    wysylka: { title: 'Wysyłka i dostawa', body: `
<p class="szkielet"><b>SZKIELET STRONY — treść do uzupełnienia przez właściciela przed startem sprzedaży.</b></p>
<h3>Jak wysyłamy</h3><p>Wysyłkę realizuje Auto Partner SA ze swojego magazynu, wprost na adres kupującego (dropshipping). Sklep nie prowadzi własnej wysyłki towarów Auto Partnera.</p>
<h3>Koszty i czasy</h3><p class="mut">[do uzupełnienia po umowie z Auto Partner: koszty dostawy, przewoźnicy, czasy realizacji, zasady dla towarów z magazynu własnego sklepu]</p>` },
    zwroty: { title: 'Zwroty i reklamacje', body: `
<p class="szkielet"><b>SZKIELET STRONY — szczegóły (adres zwrotów, formularz papierowy) do uzupełnienia przez właściciela przed startem sprzedaży.</b></p>
<h3>Odstąpienie od umowy</h3><p>Konsument może odstąpić od umowy zawartej na odległość w terminie 14 dni bez podania przyczyny, zgodnie z ustawą o prawach konsumenta. Zgłoszenie złożysz online: <a href="/zwrot">formularz zwrotu</a>.</p>
<h3>Adres zwrotów</h3><p class="mut">[do uzupełnienia: adres, na który klienci odsyłają towar — decyzja właściciela, patrz analiza magazynowa §15 pkt 1]</p>
<h3>Przebieg zwrotu</h3><p>Po przyjęciu towaru oceniamy jego stan (jak nowy / otwarty / uszkodzony). Przyjęcie ze stanem jest dowodem, na podstawie którego wystawiana jest korekta i zwrot pieniędzy na zasadach z regulaminu.</p>
<h3>Reklamacje</h3><p>Wadliwy towar zgłosisz tym samym <a href="/zwrot">formularzem</a> (rodzaj: reklamacja). Odpowiadamy w terminie ustawowym 14 dni.</p>` },
  };
  const pg = pages[kind];
  const body = `${headerHtml()}
<main><section class="panel" style="margin-top:0"><h2 style="margin-top:0">${pg.title}</h2>${pg.body}</section></main>
${footerHtml()}`;
  return pageShell(pg.title, body);
}

function returnPage() {
  const reasons = RETURN_REASONS.map((r) => `<option value="${r}">${r}</option>`).join('');
  const body = `${headerHtml()}
<main><section class="panel" style="margin-top:0"><h2 style="margin-top:0">Zgłoś zwrot lub reklamację</h2>
<form id="return-form">
<div class="row"><input name="orderId" type="number" placeholder="Numer zamówienia" required><input name="buyerEmail" type="email" placeholder="E-mail z zamówienia" required></div>
<div class="row"><select name="kind"><option value="zwrot">Zwrot (odstąpienie)</option><option value="reklamacja">Reklamacja (wada)</option></select>
<select name="reason">${reasons}</select></div>
<div class="row"><input name="ap_code" placeholder="Kod AP produktu" required><input name="qty" type="number" value="1" min="1" placeholder="Ilość"></div>
<div class="row"><input name="description" placeholder="Opis (opcjonalnie)"><span></span></div>
<button type="submit">Wyślij zgłoszenie</button>
<p id="ret-msg" class="mut"></p></form>
<p class="mut">Zwracasz więcej produktów z tego zamówienia? Złóż osobne zgłoszenie dla każdego kodu albo dopisz kody w opisie — właściciel połączy je przy przyjęciu.</p>
</section></main>
${footerHtml()}
<script>${RETURN_JS}</script>`;
  return pageShell('Zgłoś zwrot', body);
}

/* Strona statusu zamówienia: SSR po tokenie z linku. Bez tokenu
 * (albo przy złym) ten sam formularz z uczciwym komunikatem — nie
 * rozróżniamy „nie ma zamówienia" od „zły token". Zamówienia sprzed
 * przyrostu 0.7.0 nie mają hasha tokenu: strona mówi to wprost. */
function orderStatusPage(orderId, data, opts = {}) {
  const payNote = opts.platnosc === 'powrot'
    ? '<p class="szkielet">Wróciłeś ze strony płatności Stripe. Zamówienie aktywuje się po potwierdzeniu płatności przez Stripe (webhook) — sam powrót na stronę niczego nie aktywuje. Odśwież tę stronę za chwilę, żeby zobaczyć aktualny status.</p>'
    : opts.platnosc === 'anulowana'
      ? '<p class="szkielet">Płatność została anulowana — zamówienie nie jest opłacone.</p>' : '';
  let inner;
  if (!data) {
    inner = `<p class="mut">${escapeHtml(opts.message || 'Podaj token z podsumowania zamówienia, żeby zobaczyć jego status. Token pokazaliśmy raz — w komunikacie po złożeniu zamówienia i w linku powrotu z płatności.')}</p>
<form method="get" action="/zamowienie/${orderId}">
<div class="row"><input name="t" placeholder="Token statusu zamówienia" required><span></span></div>
<button type="submit">Pokaż status</button></form>`;
  } else {
    const rows = data.items.map((i) => `<tr><td>${escapeHtml(i.name)}<br><span class="mut">${escapeHtml(i.ap_code)}</span></td><td>${i.qty} szt.</td><td>${escapeHtml(i.line_label)}</td></tr>`).join('');
    const rets = data.returns.length
      ? '<h3>Twoje zgłoszenia zwrotu / reklamacji</h3><table><tr><th>Nr</th><th>Rodzaj</th><th>Status</th><th>Data</th></tr>'
        + data.returns.map((r) => `<tr><td>#${r.id}</td><td>${escapeHtml(r.kind)}</td><td>${escapeHtml(r.status_label)}</td><td>${escapeHtml(r.created_at)}</td></tr>`).join('') + '</table>'
        + `<p class="mut">${escapeHtml(data.returns_note)}</p>`
      : '<p class="mut">Brak zgłoszeń zwrotu do tego zamówienia. Zwrot lub reklamację zgłosisz na stronie <a href="/zwrot">Zgłoś zwrot</a>.</p>';
    inner = `${payNote}
<p><span class="st st-ok">${escapeHtml(data.status_label)}</span></p>
${data.status_note ? `<p>${escapeHtml(data.status_note)}</p>` : ''}
<table>
<tr><th>Numer zamówienia</th><td>#${data.order_id}</td></tr>
<tr><th>Data</th><td>${escapeHtml(data.created_at)}</td></tr>
<tr><th>Status płatności</th><td>${escapeHtml(data.payment_status)}</td></tr>
<tr><th>Suma brutto</th><td class="price">${escapeHtml(data.total_label)}</td></tr>
</table>
<h3>Pozycje</h3>
<table><tr><th>Produkt</th><th>Ilość</th><th>Wartość</th></tr>${rows}</table>
${rets}
<p class="mut">Zachowaj adres tej strony — to Twój link do statusu tego zamówienia.</p>`;
  }
  const body = `${headerHtml()}
<main><section class="panel" style="margin-top:0"><h2 style="margin-top:0">Status zamówienia #${orderId}</h2>${inner}</section></main>
${footerHtml()}`;
  return pageShell(`Status zamówienia #${orderId}`, body);
}

function adminPage() {
  const body = `
<header><span class="logo">${IDENTITY_STORE.icon}</span><div><h1>STORE — panel właściciela</h1>
<div class="tag">Integracja Auto Partner, marża, feed, kolejka zamówień, magazyn</div></div></header>
<main>
<section class="panel"><h2>Dostęp</h2>
<p class="mut">Token administratora (sekret ADMIN_TOKEN Workera) — trzymany tylko w tej karcie przeglądarki.</p>
<div class="bar"><input id="tok" type="password" placeholder="x-admin-token"><button id="load">Wczytaj stan</button></div>
<p id="admin-msg" class="mut"></p></section>
<section class="panel"><h2>Stan integracji</h2><pre id="status" class="mut">—</pre></section>
<section class="panel"><h2>Marża i VAT</h2>
<div class="bar"><input id="margin" type="number" step="0.1" placeholder="Marża %"><input id="vat" type="number" step="0.1" placeholder="VAT %"><button id="save-settings">Zapisz</button></div></section>
<section class="panel"><h2>Import feedu Auto Partner</h2>
<p class="mut">Wklej feed (CSV/JSON) z kolumnami: kod towaru AP, nazwa, cena zakupu netto, opcjonalnie marka, kategoria, EAN, stan, zdjęcie. Po imporcie powstaje raport uzgodnienia stanów (feed vs nasza sprzedaż).</p>
<textarea id="feed" rows="8" style="width:100%"></textarea>
<div class="bar" style="margin-top:.6rem"><button id="import">Importuj feed</button></div>
<p id="feed-msg" class="mut"></p>
<h3>Ostatni raport uzgodnienia</h3><pre id="recon" class="mut">—</pre></section>
<section class="panel"><h2>Magazyn</h2>
<div id="warehouse" class="mut">—</div>
<h3>Ustawienia magazynu</h3>
<div class="bar"><input id="w-buffer" type="number" placeholder="Bufor bezpieczeństwa (szt.)"><input id="w-ttl" type="number" placeholder="TTL rezerwacji (h)"><input id="w-stale" type="number" placeholder="Próg wieku feedu (h)"><button id="save-warehouse">Zapisz</button></div>
<label class="mut"><input id="w-ownfirst" type="checkbox" style="width:auto"> Sprzedawaj najpierw stan własny</label>
<h3>Aktywne rezerwacje</h3><pre id="reservations" class="mut">—</pre>
<h3>Zwroty i reklamacje</h3><pre id="returns" class="mut">—</pre>
<h3>Przyjmij zwrot (PZ-ZWROT)</h3>
<div class="bar"><input id="rc-id" type="number" placeholder="ID zgłoszenia"><input id="rc-cond" placeholder="Oceny: item_id=jak_nowa/uszkodzona (po przecinku)"><button id="receive">Przyjmij</button></div>
<h3>Decyzja o sztuce zwrotu</h3>
<div class="bar"><input id="dc-ret" type="number" placeholder="ID zgłoszenia"><input id="dc-item" type="number" placeholder="ID pozycji"><select id="dc-dec"><option value="sprzedaz_wlasna">sprzedaż własna</option><option value="zwrot_ap">zwrot do AP (WZ)</option><option value="utylizacja">utylizacja (RW)</option><option value="oczekiwanie">oczekiwanie</option></select><button id="decide">Zastosuj</button></div>
<p id="wh-msg" class="mut"></p>
<h3>Księga zdarzeń stanów (ostatnie)</h3><pre id="events" class="mut">—</pre>
<h3>Kolejka zdarzeń do SALDO / CORE</h3><pre id="outbox" class="mut">—</pre></section>
<section class="panel"><h2>Kolejka oczekujących (z powodami)</h2>
<p class="mut">Zamówienia, które na coś czekają — każde z nazwanym powodem i brakującą integracją. Pusty powód nie istnieje: jeśli kolejka jest pusta, nic nie czeka.</p>
<div id="queue" class="mut">—</div>
<h3>Eksport księgowy pod SALDO</h3>
<div class="bar"><input id="exp-from" type="date"><input id="exp-to" type="date"><button id="exp-csv">Pobierz CSV</button><button id="exp-json" class="ghost">Pobierz JSON</button></div>
<p id="exp-msg" class="mut"></p></section>
<section class="panel"><h2>Ostatnie zamówienia</h2><pre id="orders" class="mut">—</pre></section>
</main>
<script>
const H = () => ({ 'x-admin-token': document.querySelector('#tok').value, 'content-type': 'application/json' });
const J = async (path, opts) => { const r = await fetch(path, opts); return r.json(); };
async function load(){
  const j = await J('/api/admin/status', { headers: H() });
  document.querySelector('#admin-msg').textContent = j.success ? 'Połączono.' : ('Błąd: ' + j.error.message);
  if(!j.success) return;
  document.querySelector('#status').textContent = JSON.stringify(j.data, null, 2);
  document.querySelector('#margin').value = j.data.settings.marginPct;
  document.querySelector('#vat').value = j.data.settings.vatPct;
  const jo = await J('/api/admin/orders', { headers: H() });
  if(jo.success) document.querySelector('#orders').textContent = JSON.stringify(jo.data, null, 2);
  const jq = await J('/api/admin/queue', { headers: H() });
  if(jq.success){
    const q = jq.data;
    let html = '<p>Razem oczekujących: ' + q.total + '</p>';
    if(q.queue.length){
      html += '<table><tr><th>Zam.</th><th>Data</th><th>Suma</th><th>Status</th><th>Powód oczekiwania</th><th>Brakuje</th></tr>';
      for(const o of q.queue) html += '<tr><td>#' + o.order_id + '</td><td>' + o.created_at + '</td><td>' + o.total_label + '</td><td>' + o.status + ' / ' + o.payment_status + '</td><td>' + o.reason_pl + '</td><td>' + (o.missing.join(', ') || '—') + '</td></tr>';
      html += '</table>';
    }
    document.querySelector('#queue').innerHTML = html;
  }
  const jr = await J('/api/admin/reconciliation', { headers: H() });
  document.querySelector('#recon').textContent = jr.success && jr.data ? JSON.stringify(jr.data, null, 2) : 'Brak importów.';
  const jw = await J('/api/admin/warehouse', { headers: H() });
  if(jw.success){
    const w = jw.data;
    document.querySelector('#w-buffer').value = w.settings.safetyBuffer;
    document.querySelector('#w-ttl').value = w.settings.reservationTtlHours;
    document.querySelector('#w-stale').value = w.settings.feedStaleHours;
    document.querySelector('#w-ownfirst').checked = !!w.settings.sellOwnFirst;
    let html = '<p>Feed: ' + (w.feed.last_imported_at || 'brak') + ' · wiek: ' + (w.feed.age_hours === null ? '—' : w.feed.age_hours + ' h') + (w.feed.stale ? ' · <b>PRZETERMINOWANY</b>' : '') + '</p>';
    html += '<p>Dzisiaj: zamówienia ' + w.daily.orders_today + ' (' + (w.daily.orders_total_grosze/100).toFixed(2) + ' zł), zwroty ' + w.daily.returns_today + ', otwarte zwroty: ' + w.daily.returns_open + ', reklamacje po terminie: ' + w.daily.complaints_overdue + '</p>';
    html += '<table><tr><th>Źródło</th><th>Lokalizacja</th><th>Produktów</th><th>Stan</th><th>Zarezerwowane</th></tr>';
    for(const l of w.levels) html += '<tr><td>' + l.source + '</td><td>' + (l.location || '—') + '</td><td>' + l.products + '</td><td>' + l.qty + '</td><td>' + l.reserved + '</td></tr>';
    html += '</table>';
    if(w.low_stock.length){ html += '<h3>Produkty pod buforem (lustro AP)</h3><table><tr><th>Kod</th><th>Nazwa</th><th>Feed</th><th>Dostępne</th></tr>';
      for(const p of w.low_stock) html += '<tr><td>' + p.ap_code + '</td><td>' + p.name + '</td><td>' + p.feed_stock + '</td><td>' + p.available + '</td></tr>';
      html += '</table>'; }
    document.querySelector('#warehouse').innerHTML = html;
    document.querySelector('#reservations').textContent = JSON.stringify(w.reservations_active, null, 2);
  }
  const jt = await J('/api/admin/returns', { headers: H() });
  if(jt.success) document.querySelector('#returns').textContent = JSON.stringify(jt.data, null, 2);
  const je = await J('/api/admin/stock-events?limit=50', { headers: H() });
  if(je.success) document.querySelector('#events').textContent = JSON.stringify(je.data, null, 2);
  const job = await J('/api/admin/outbox', { headers: H() });
  if(job.success) document.querySelector('#outbox').textContent = JSON.stringify(job.data, null, 2);
}
document.querySelector('#load').onclick = load;
document.querySelector('#save-settings').onclick = async () => {
  const j = await J('/api/admin/settings', { method: 'PATCH', headers: H(), body: JSON.stringify({ marginPct: Number(document.querySelector('#margin').value), vatPct: Number(document.querySelector('#vat').value) }) });
  document.querySelector('#admin-msg').textContent = j.success ? 'Zapisano ustawienia.' : ('Błąd: ' + j.error.message);
};
document.querySelector('#save-warehouse').onclick = async () => {
  const j = await J('/api/admin/settings', { method: 'PATCH', headers: H(), body: JSON.stringify({ safetyBuffer: Number(document.querySelector('#w-buffer').value), reservationTtlHours: Number(document.querySelector('#w-ttl').value), feedStaleHours: Number(document.querySelector('#w-stale').value), sellOwnFirst: document.querySelector('#w-ownfirst').checked }) });
  document.querySelector('#wh-msg').textContent = j.success ? 'Zapisano ustawienia magazynu.' : ('Błąd: ' + j.error.message);
};
document.querySelector('#import').onclick = async () => {
  const r = await fetch('/api/admin/feed', { method: 'POST', headers: H(), body: document.querySelector('#feed').value });
  const j = await r.json();
  document.querySelector('#feed-msg').textContent = j.success ? ('Zaimportowano ' + j.data.imported + ' produktów. Różnic uzgodnienia: ' + j.data.reconciliation.diffs.length + '. Ostrzeżenia: ' + (j.data.warnings.join('; ') || 'brak')) : ('Błąd: ' + j.error.message);
  if(j.success) load();
};
document.querySelector('#receive').onclick = async () => {
  const id = document.querySelector('#rc-id').value;
  const items = document.querySelector('#rc-cond').value.split(',').map((x) => x.trim()).filter(Boolean).map((pair) => { const kv = pair.split('='); return { item_id: Number(kv[0]), condition: (kv[1] || 'jak_nowa') }; });
  const j = await J('/api/admin/returns/' + id + '/receive', { method: 'POST', headers: H(), body: JSON.stringify({ items }) });
  document.querySelector('#wh-msg').textContent = j.success ? ('Przyjęto. Dokument ' + j.data.docNumber + '.') : ('Błąd: ' + j.error.message);
  if(j.success) load();
};
async function downloadExport(format){
  const from = document.querySelector('#exp-from').value;
  const to = document.querySelector('#exp-to').value;
  const qs = new URLSearchParams({ format });
  if(from) qs.set('from', from);
  if(to) qs.set('to', to);
  const r = await fetch('/api/admin/export/orders?' + qs.toString(), { headers: H() });
  const msg = document.querySelector('#exp-msg');
  if(!r.ok){ const j = await r.json().catch(() => null); msg.textContent = 'Błąd eksportu: ' + ((j && j.error && j.error.message) || r.status); return; }
  const blob = await r.blob();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'store-zamowienia.' + (format === 'json' ? 'json' : 'csv');
  a.click();
  URL.revokeObjectURL(a.href);
  msg.textContent = 'Eksport pobrany (' + format.toUpperCase() + ').';
}
document.querySelector('#exp-csv').onclick = () => downloadExport('csv');
document.querySelector('#exp-json').onclick = () => downloadExport('json');
document.querySelector('#decide').onclick = async () => {
  const ret = document.querySelector('#dc-ret').value;
  const j = await J('/api/admin/returns/' + ret + '/decide', { method: 'POST', headers: H(), body: JSON.stringify({ item_id: Number(document.querySelector('#dc-item').value), decision: document.querySelector('#dc-dec').value }) });
  document.querySelector('#wh-msg').textContent = j.success ? ('Zastosowano: ' + j.data.decision + (j.data.docNumber ? ', dokument ' + j.data.docNumber : '') + '.') : ('Błąd: ' + j.error.message);
  if(j.success) load();
};
</script>`;
  return pageShell('Panel właściciela', body);
}

/* ---------------- fetch handler ------------------------------------ */
async function handleFetch(req, env) {
    const url = new URL(req.url);
    try {
      if (url.pathname === '/healthz') {
        return json({ ok: true, app: 'store', version: APP_VERSION, integration: integrationState(env) });
      }
      if (url.pathname.startsWith('/api/')) return await handleApi(req, env, url);
      if (url.pathname === '/' || url.pathname === '/index.html') {
        return new Response(storefrontPage(integrationState(env)), {
          headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      const mPage = url.pathname.match(/^\/produkt\/(.+)$/);
      if (mPage && req.method === 'GET') {
        const db = env.DB;
        const s = await getSettings(db);
        await expireReservations(db);
        const p = await db.prepare('SELECT * FROM products WHERE ap_code = ? AND active = 1')
          .bind(decodeURIComponent(mPage[1])).first();
        if (!p) return new Response('Nie znaleziono produktu.', { status: 404 });
        const resAp = await activeReservations(db, 'AP');
        const resOwn = await activeReservations(db, 'OWN');
        const ownMap = await ownLevels(db);
        const av = availabilityOf(p, s, resAp, resOwn, ownMap, Date.now());
        return new Response(productPage({ ...p, ...publicProduct(p, s, av) }), {
          headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      const mOrderPage = url.pathname.match(/^\/zamowienie\/(\d+)$/);
      if (mOrderPage && req.method === 'GET') {
        const db = env.DB;
        const orderId = Number(mOrderPage[1]);
        const token = (url.searchParams.get('t') || '').trim();
        let data = null;
        let message = null;
        const order = await db.prepare('SELECT * FROM orders WHERE id = ?').bind(orderId).first();
        if (!order) {
          message = 'Nie ma zamówienia o tym numerze albo link statusu jest nieprawidłowy.';
        } else if (!order.access_token_hash) {
          message = 'To zamówienie powstało przed wprowadzeniem linków statusu — sklep nie wygenerował dla niego tokenu. Skontaktuj się ze sklepem, podając numer zamówienia.';
        } else if (token && safeEqual(await sha256Hex(token), String(order.access_token_hash))) {
          const items = await db.prepare(
            'SELECT ap_code, name, qty, price_grosze FROM order_items WHERE order_id = ? ORDER BY id')
            .bind(orderId).all();
          const rets = await db.prepare(
            'SELECT id, kind, reason, status, created_at, received_at FROM returns WHERE order_id = ? ORDER BY id DESC')
            .bind(orderId).all();
          const human = humanOrderStatus(order, integrationState(env));
          data = {
            order_id: order.id, created_at: order.created_at,
            payment_status: order.payment_status || 'nie_dotyczy',
            status_label: human.label, status_note: human.note,
            total_label: formatPln(order.total_grosze),
            items: items.results.map((i) => ({ ...i, line_label: formatPln(i.price_grosze * i.qty) })),
            returns: rets.results.map((r) => ({ ...r, status_label: RETURN_STATUS_PL[r.status] || r.status })),
            returns_note: 'Adres, na który odsyłasz towar przy zwrocie, właściciel sklepu uzupełni na stronie /zwroty przed startem sprzedaży — jeśli adresu tam jeszcze nie ma, poczekaj z wysyłką i zgłoś zwrot formularzem, a sklep potwierdzi adres.',
          };
        } else if (token) {
          message = 'Token nie pasuje do tego zamówienia. Sprawdź, czy kopiujesz cały link statusu z podsumowania zamówienia.';
        }
        return new Response(orderStatusPage(orderId, data, {
          message, platnosc: url.searchParams.get('platnosc') || '',
        }), { headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      if (url.pathname === '/robots.txt') {
        const body = `User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /api/\nSitemap: ${url.origin}/sitemap.xml\n`;
        return new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
      }
      if (url.pathname === '/sitemap.xml') {
        const db = env.DB;
        const prods = await db.prepare(
          'SELECT ap_code, updated_at FROM products WHERE active = 1 ORDER BY ap_code LIMIT 1000').all();
        const statics = ['', '/regulamin', '/wysylka', '/zwroty', '/zwrot'];
        const urls = statics.map((p) => `  <url><loc>${url.origin}${p || '/'}</loc></url>`)
          .concat(prods.results.map((p) => `  <url><loc>${url.origin}/produkt/${encodeURIComponent(p.ap_code)}</loc>${p.updated_at ? `<lastmod>${String(p.updated_at).slice(0, 10)}</lastmod>` : ''}</url>`));
        const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`;
        return new Response(xml, { headers: { 'content-type': 'application/xml; charset=utf-8' } });
      }
      if (url.pathname === '/regulamin') return new Response(infoPage('regulamin'), { headers: { 'content-type': 'text/html; charset=utf-8' } });
      if (url.pathname === '/wysylka') return new Response(infoPage('wysylka'), { headers: { 'content-type': 'text/html; charset=utf-8' } });
      if (url.pathname === '/zwroty') return new Response(infoPage('zwroty'), { headers: { 'content-type': 'text/html; charset=utf-8' } });
      if (url.pathname === '/zwrot') return new Response(returnPage(), { headers: { 'content-type': 'text/html; charset=utf-8' } });
      if (url.pathname === '/admin') {
        return new Response(adminPage(), { headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      return new Response('Nie znaleziono.', { status: 404 });
    } catch (e) {
      // Szczegół wyjątku zostaje po stronie serwera — klient dostaje
      // stały, ogólny komunikat (bez nazw tabel, zapytań i wnętrza).
      console.error('store_internal_error', e && e.message ? e.message : e);
      return err('INTERNAL', 'Błąd wewnętrzny.', 500);
    }
}

export default {
  async fetch(req, env) {
    // Nagłówki bezpieczeństwa na KAŻDEJ odpowiedzi (API, strony, błędy).
    return withSecurityHeaders(await handleFetch(req, env));
  },
};
