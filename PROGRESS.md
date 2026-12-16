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

## Krok 5 — Nowa nazwa sklepu: CZĘSTUJ + analiza programu magazynowego (2026-12-16, ukończony)
- Polecenie właściciela: ciekawa nazwa zamiast AxDrive (bez „Ax") + analiza wszystkiego, co może być potrzebne programowi magazynowemu.
- **Metoda wyboru nazwy:** wygenerowano ~30 kandydatów; dla finalistów sprawdzono wolność domeny .pl przez RDAP (dns.pl) i kolizje w sieci. Prawie wszystkie oczywiste polskie słowa motoryzacyjne mają domeny zajęte (m.in. tlok.pl, moment.pl, podmaska.pl, wtrysk.pl, magazynek.pl, motorek.pl, czesciowo.pl, zamiennik.pl, hamuj.pl). Wolne domeny miały tylko: czestuj.pl, dokrec.pl, przykrec.pl, turbinka.pl, partnerczesci.pl.
- **Wybrana nazwa: CZĘSTUJ** (domena **czestuj.pl wolna** wg RDAP 2026-12-16, niezarejestrowana — rejestracja to ruch właściciela). Uzasadnienie: gra słów „części" + „częstuj się" — krótka, polska, łatwa do wymówienia i podyktowania, zapamiętywalna; zero kolizji ze sklepami motoryzacyjnymi w web checku (słowo występuje tylko jako zwrot „częstuj się"); charakter sugestywny, nie opisowy — realna szansa na ochronę jako znak, w przeciwieństwie do słów generycznych. Kandydaci rezerwowi: Dokręć (dokrec.pl), Turbinka (turbinka.pl).
- **Kandydat właściciela „PARTNER" — sprawdzony i ODRZUCONY, wprost:** (1) domena partner.pl jest ZAJĘTA (RDAP 200; zajęte też motopartner.pl i autopartner.pl; wolne jest tylko opisowe partnerczesci.pl); (2) słowo jest w pełni generyczne — brak zdolności odróżniającej, znak praktycznie nie do ochrony, a w wyszukiwarce sklep o nazwie „Partner" jest niewidzialny; (3) w handlu częściami „Partner" to rdzeń marki samego dostawcy (Auto Partner SA) — sklep sprzedający towar AP pod nazwą PARTNER wyglądałby na sklep własny AP: ryzyko zarzutu wprowadzania klientów w błąd co do powiązań i sporu o znak z jedynym dostawcą, od którego zależy cały biznes; umowa dropshippingowa może dodatkowo regulować branding partnera. Zaleta („sygnał zaufania B2B") jest osiągalna bez ryzyka — opisem współpracy po umowie, nie nazwą sklepu. Werdykt: PARTNER przegrywa z Częstuj na każdym z trzech kryteriów (domena, ochrona, kolizje).
- **Zmiany w aplikacji (wersja 0.2.0-czestuj):** branding UI Workera (nagłówek, stopka, panel właściciela, tytuły stron), rejestr tożsamości `IDENTITY_CZESTUJ` (id CZESTUJ, domena czestuj.pl; kolory grafit/limonka i ikona ⬢ bez zmian), komunikat czatu CORE i identyfikator aplikacji `czestuj` w Brain API, klucz koszyka `czestuj_cart` (stary `axdrive_cart` odczytywany awaryjnie), healthz `app: czestuj`, dokumentacja (cloudflare/README.md, docs/autopartner-dropshipping.md), testy zaktualizowane — **11/11 PASS**. Nazwa techniczna Workera/bazy/repo zostaje `axdrive` (historia, jak @radar/* w CORE); adres *.workers.dev bez zmian; redeploy brandingu tym samym skryptem przy najbliższym deployu.
- **Analiza magazynowa:** `docs/PROGRAM-MAGAZYNOWY-analiza.md` — pełna analiza: magazyn wirtualny AP (lustro feedu) vs strefa zwrotów vs mini-magazyn własny; dokumenty PZ/WZ/RW/MM (MM odrzucone), EAN i lokalizacje, kompletacja i etykieta A6 AP, zwroty/reklamacje, inwentaryzacja, alerty, rezerwacje miękkie, księga zdarzeń (ślad audytowy), integracje ze sklepem/SALDO/CORE, role; proponowany zakres v1 + 7 otwartych decyzji właściciela. Najważniejszy wniosek: w dropshippingu program magazynowy to lustro stanów AP + ewidencja zwrotów, nie klasyczny WMS; budowa v1 ma sens dopiero po umowie z AP i pierwszym prawdziwym feedzie.

## Następny krok (właściciel)
- **Rejestracja domeny czestuj.pl** (wolna wg RDAP 2026-12-16) — ruch właściciela; potem podpięcie domeny do Workera.
- Ewentualna zmiana nazwy repozytorium GitHub (AXDRIVE → CZESTUJ) i nazwy Workera — aplikacja GitHub Muse nie ma uprawnień do rename; ruch właściciela, skoordynowany z deployem (zmiana nazwy Workera = nowy adres *.workers.dev).
- Sekrety na Workerze `axdrive`: ADMIN_TOKEN, CORE_API_KEY (klucz aplikacji sklepu Częstuj w CORE).
- Umowa dropshippingowa z Auto Partner (drop@autopartner.com) → dane dostępowe + feed → aktywacja synchronizacji i kanału zamówień; po niej: przyrost „magazyn v1" wg analizy (księga zdarzeń, rezerwacje, zwroty).
- Skoordynowany wpis do kanonicznego rejestru tożsamości (repo SALDO + lustro CORE) — od razu pod nazwą CZĘSTUJ, poza tym przyrostem.

## Stan wznowienia
- Sklep Częstuj (technicznie axdrive) v0.2.0 w kodzie i na GitHubie; produkcja działa na v0.1.0 do najbliższego redeployu (sam branding, bez zmian funkcjonalnych). Legacy Express/MySQL (marketplace NG) nietknięty, świadomie poza zakresem.
