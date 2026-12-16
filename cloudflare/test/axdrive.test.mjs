import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import worker, {
  APP_VERSION, CLIENT_JS, IDENTITY_CZESTUJ, contrastRatio,
  salePriceGrosze, formatPln, parseFeed, parseMoneyToGrosze,
  validateOrder, integrationState,
} from '../src/worker.js';

test('wersja i tożsamość Częstuj obecne', () => {
  assert.ok(APP_VERSION.includes('czestuj'));
  assert.equal(IDENTITY_CZESTUJ.id, 'CZESTUJ');
  assert.equal(IDENTITY_CZESTUJ.brandPl, 'Częstuj');
  assert.equal(IDENTITY_CZESTUJ.domainPl, 'czestuj.pl');
  assert.equal(IDENTITY_CZESTUJ.icon, '⬢');
});

test('kontrast tożsamości ≥ 4,5:1 (kontrakt rejestru rodziny)', () => {
  assert.ok(contrastRatio(IDENTITY_CZESTUJ.accentLight, '#f6f7f9') >= 4.5,
    `light: ${contrastRatio(IDENTITY_CZESTUJ.accentLight, '#f6f7f9')}`);
  assert.ok(contrastRatio(IDENTITY_CZESTUJ.accentLight, '#ffffff') >= 4.5);
  assert.ok(contrastRatio(IDENTITY_CZESTUJ.accentDark, '#0a0c10') >= 4.5,
    `dark: ${contrastRatio(IDENTITY_CZESTUJ.accentDark, '#0a0c10')}`);
  assert.ok(contrastRatio(IDENTITY_CZESTUJ.accentDark, '#000000') >= 4.5);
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
});

test('healthz odpowiada bez bazy (stan integracji)', async () => {
  const res = await worker.fetch(new Request('https://x/healthz'), {});
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.app, 'czestuj');
  assert.equal(j.integration.autopartner, 'autopartner_unconfigured');
});
