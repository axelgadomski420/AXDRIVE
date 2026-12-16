# AxDrive — PROGRESS

## Krok 1 — Audyt repo (2026-12-16, ukończony)
- Repo `github.com/axelgadomski420/AXDRIVE` sklonowane do `~/workspace/axdrive`.
- **Prawda o repo: to NIE jest dysk chmurowy.** To kompletny backend marketplace'u części samochodowych „AutoParts Marketplace" (rynek nigeryjski): Node 20 + Express (CommonJS) + MySQL (mysql2), architektura repository→service→controller→route, JWT dla 5 aktorów (buyer, seller, admin RBAC, logistics, rider), płatności Paystack, weryfikacja CAC przez Dojah, uploady multer na dysk lokalny, 42 migracje SQL, seedy katalogu, testy Jest + Mocha, kolekcje Postman. Historycznie wdrażany na cPanel/Apache + PM2 (port 3000), webhooki Paystack na domenie Railway.
- W repo nie ma frontendu (samo API), nie ma nic z Cloudflare, R2 ani D1.
- Decyzja wykonawcy: NIE kasuję działającego marketplace'u pod inny produkt. Adaptuję AxDrive do zasad ekosystemu właściciela jako warstwę Cloudflare (Worker + D1 + R2) dla publicznego katalogu kupującego — z zachowaniem legacy backendu w repo jako źródła prawdy o domenach i danych.

## Krok 2 — KOREKTA WŁAŚCICIELA (2026-12-16 07:28)
- AxDrive NIE jest dyskiem. **AxDrive = dropshipping oparty o Auto Partner** (polska hurtownia części samochodowych): sklep sprzedaje ofertę Auto Partnera, zamówienia i realizacja idą przez ich kanał partnerski.
- Legacy backend z repo zostaje jako osobny, cudzy projekt (marketplace NG) — nie jest bazą AxDrive i nie będzie kasowany; warstwa AxDrive powstaje obok, w `cloudflare/`.

## Krok 3 — Rekonesans Auto Partner (2026-12-16, ukończony)
- Oficjalne źródło: autopartner.com/dropshipping-w-ap/ — dropshipping przez dedykowany interfejs, dedykowane feedy produktowe, ~0,5 mln produktów; droga: kontakt drop@autopartner.com → umowa współpracy → dopiero potem wybór integracji i dostęp do katalogu. Pełne ustalenia: `docs/autopartner-dropshipping.md`.
- AP NIE publikuje dokumentacji API/webservice. Kształt techniczny (3 dane: numer klienta, hasło klienta, hasło webservice; plik produktowy; kod towaru AP w zamówieniu) potwierdzony tylko u integratorów zewnętrznych — hipoteza robocza, do potwierdzenia w umowie.

## Krok 4 — Budowa i deploy (2026-12-16, ukończone)
- Warstwa `cloudflare/`: Worker (katalog, koszyk, zamówienia, panel właściciela, czat do CORE), D1 `axdrive` 460f5619-62a2-43d3-a7ea-7f214a0661f0 (migracja 0001), R2 `axdrive-files`. Tożsamość: grafit i limonka ⬢ (#3f6212/#a3e635, kontrast testowany).
- Testy: 11/11 PASS (ceny deterministyczne, parser feedu CSV/JSON, walidacja, kontrasty, parsowanie serwowanego JS, healthz).
- Deploy drogą konektora (jak CORE): https://axdrive.axelgadomski.workers.dev — /healthz 200, sklep 200, /api/products działa na żywym D1, walidacja zamówień działa, panel uczciwie `admin_unconfigured`.
- Stany uczciwe: autopartner_unconfigured (zamówienia kolejkowane lokalnie, nic nie idzie do AP), core_unconfigured, admin_unconfigured. Katalog pusty do pierwszego prawdziwego feedu.

## Następny krok (właściciel)
- Sekrety na Workerze `axdrive`: ADMIN_TOKEN, CORE_API_KEY (klucz aplikacji AxDrive w CORE).
- Umowa dropshippingowa z Auto Partner (drop@autopartner.com) → dane dostępowe + feed → aktywacja synchronizacji i kanału zamówień.
- Skoordynowany wpis AXDRIVE do kanonicznego rejestru tożsamości (repo SALDO + lustro CORE) — poza tym przyrostem.

## Stan wznowienia
- AxDrive v1 na żywo. Legacy Express/MySQL (marketplace NG) nietknięty, świadomie poza zakresem.
