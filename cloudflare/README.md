# Częstuj — warstwa Cloudflare (dropshipping Auto Partner)

Sklep **Częstuj** ekosystemu LUMEN: sprzedaje ofertę **Auto Partner SA** w modelu
dropshipping (AP kompletuje i wysyła do kupującego). Rekonesans integracji:
`~/workspace/axdrive/docs/autopartner-dropshipping.md`. Analiza programu
magazynowego: `~/workspace/axdrive/docs/PROGRAM-MAGAZYNOWY-analiza.md`.

## Nazwa i domena (decyzja 2026-12-16)

- Marka sklepu: **Częstuj** — gra słów „części" + „częstuj się": krótka, polska,
  łatwa do wymówienia i zapamiętania, bez „Ax". Wcześniejsza nazwa robocza: AxDrive.
- Domena docelowa: **czestuj.pl — wolna** (RDAP dns.pl: brak wpisu, 2026-12-16).
  **Niezarejestrowana** — rejestracja to ruch właściciela (Muse nie kupuje domen).
- Nazwa techniczna aplikacji, Workera, bazy D1 i repozytorium pozostaje
  `axdrive` (historia projektu, jak `@radar/*` w CORE). Zmiana nazwy Workera
  zmieniłaby adres `*.workers.dev` — to osobna, skoordynowana decyzja właściciela,
  nie część tego przyrostu.
- Kandydat właściciela „PARTNER" został sprawdzony i **odrzucony** — powody
  w PROGRESS.md (krok 5) i w analizie nazw: domena partner.pl zajęta, słowo
  generyczne (brak zdolności odróżniającej, słaba ochrona znaku), a w handlu
  częściami „Partner" to rdzeń marki samego dostawcy (Auto Partner SA) —
  sklep o tej nazwie wyglądałby na sklep własny AP, z ryzykiem zarzutu
  wprowadzania klientów w błąd i sporu o znak, zanim jeszcze ruszy sprzedaż.

## Stan na żywo (2026-12-16)

- Worker: https://axdrive.axelgadomski.workers.dev (`/healthz` = wersja + stany integracji)
  — adres techniczny bez zmian; branding Częstuj w kodzie od wersji 0.2.0,
  redeploy tym samym skryptem co zwykle.
- D1 `axdrive` (460f5619-62a2-43d3-a7ea-7f214a0661f0), migracja `0001_init.sql`
- R2 `axdrive-files` (binding FILES — pod grafiki katalogu, gdy feed je dostarczy)
- Deploy: `python3 scripts/deploy_via_connector.py` (droga konektora, jak CORE)

## Co działa naprawdę

- Katalog z D1: `GET /api/products` (szukaj/kategoria/paginacja), `GET /api/products/:kodAP`,
  `GET /api/categories`. Ceny sprzedaży liczy deterministyczny kod:
  cena zakupu netto × (1 + marża) × (1 + VAT), grosze, half-up.
- Koszyk po stronie klienta (localStorage, klucz `czestuj_cart`; stary klucz
  `axdrive_cart` jest odczytywany awaryjnie po zmianie nazwy), zamówienie
  `POST /api/orders`: walidacja, kontrola stanów z D1, zapis zamówienia i pozycji.
- Panel właściciela `/admin` + `/api/admin/*` (nagłówek `x-admin-token`):
  stan integracji, marża/VAT (D1 `settings`), import feedu, lista zamówień.
- Import feedu Auto Partner: `POST /api/admin/feed` — CSV (`;`/`,`/tab) lub JSON,
  kolumny: kod towaru AP, nazwa, cena zakupu netto (+ marka, kategoria, EAN, stan, zdjęcie).
  Upsert po kodzie AP; synchronizacja = ponowny import nowszego feedu.
- Okienko czatu do CORE (`/api/core/chat`) — proxy do CORE Brain API, gdy jest klucz
  (aplikacja zgłasza się do CORE jako `czestuj`).

## Uczciwe stany (zero atrap)

- `autopartner_unconfigured` — brak umowy i danych dostępowych AP (numer klienta,
  hasło webservice jako sekrety Workera). Zamówienia dostają status
  `queued_autopartner_unconfigured`: są zapisane lokalnie i **nie** są wysyłane do AP.
  AP nie publikuje dokumentacji API — protokół kanału dopisujemy po umowie właściciela.
- `core_unconfigured` — brak sekretu `CORE_API_KEY` (klucz aplikacji sklepu w CORE).
- `admin_unconfigured` — brak sekretu `ADMIN_TOKEN`; panel zwraca 503 do czasu ustawienia.
- Katalog startuje pusty: produkty pojawią się dopiero z prawdziwego feedu AP
  (żadnych fikcyjnych produktów).

## Sekrety (właściciel, panel Cloudflare → Worker `axdrive` → Settings → Variables and Secrets)

`ADMIN_TOKEN`, `CORE_API_KEY`, a po umowie z AP: `AP_CLIENT_NO`, `AP_CLIENT_PASSWORD`, `AP_WS_PASSWORD`.

## Tożsamość

Częstuj: grafit i limonka, ikona ⬢, akcent jasny `#3f6212` / ciemny `#a3e635`
(kontrasty ≥ 4,5:1 zweryfikowane testem) — kolory i ikona bez zmian po zmianie
nazwy; zmieniła się tylko nazwa (rejestr w kodzie: `IDENTITY_CZESTUJ`, id `CZESTUJ`).
Wpis do kanonicznego rejestru tożsamości (SALDO `src/domain/identity.ts` + lustro
w CORE) wymaga jednej skoordynowanej zmiany w tamtych repozytoriach — zgłoszone
w PROGRESS.md, nie wykonane w tym przyroście; przy tej zmianie trzeba też
zaktualizować nazwę z AxDrive na Częstuj.

## Testy

`npm test` (node --test, 11 testów: ceny, parser feedu, walidacja, kontrasty,
parsowanie serwowanego JS, stany integracji, healthz, tożsamość Częstuj).
