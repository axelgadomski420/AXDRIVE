# Program magazynowy dla sklepu Częstuj — analiza zakresu (2026-12-16)

**Kontekst.** Częstuj (nazwa techniczna: axdrive) to sklep dropshippingowy oparty
o ofertę Auto Partner SA: klient kupuje u nas, AP kompletuje i wysyła z własnego
magazynu wprost do kupującego. Ten dokument analizuje, co program magazynowy dla
TAKIEGO modelu naprawdę musi umieć, co jest zbędne, a co stanie się potrzebne
dopiero, gdy właściciel uruchomi własny mini-magazyn. Analiza jest podstawą do
osobnego przyrostu budowy (zakres v1 na końcu dokumentu) — sama niczego nie wdraża.

**Zasady nadrzędne (z ekosystemu właściciela), które wiążą każdy obszar:**

- Zero atrap: brak danych to nazwany stan, nie udawana liczba. Stan AP zawsze
  pokazujemy z czasem feedu, z którego pochodzi („stan z feedu z 07:00"), nigdy
  jako „stan na żywo", skoro odświeża go plik, a nie zdarzenie.
- Pieniądze i ilości liczy kod deterministyczny (grosze, liczby całkowite),
  nie model językowy. CORE może raportować i proponować, nie księgować.
- Każda zmiana stanu ma autora i powód w historii ruchów — standard ekosystemu
  „dowód, nie obietnica".
- Jeden rejestr stanów: sklep Częstuj jest jedynym miejscem prawdy o stanach
  operacyjnych; SALDO dostaje dokumenty finansowe, nie drugi magazyn.

---

## 0. Sedno: w dropshippingu „magazyn" to lustro, nie hala

W czystym dropshippingu towar **nigdy nie przechodzi przez ręce właściciela**.
Fizyczny magazyn, kompletację, pakowanie i wysyłkę robi Auto Partner. Program
magazynowy Częstuj ma więc trzy zupełnie różne zadania, których nie wolno mylić:

| Warstwa | Czym jest | Kto jest źródłem prawdy |
|---|---|---|
| **A. Magazyn wirtualny AP** | Lustro stanów i cen z feedu AP + lokalne rezerwacje i reguły sprzedaży | Feed AP (okresowy), korygowany naszymi zamówieniami |
| **B. Strefa zwrotów** | Fizyczne miejsce, do którego wracają zwroty od klientów (sprzedawcą jesteśmy my, nie AP) | Nasze przyjęcia zwrotów |
| **C. Mini-magazyn własny** | Opcjonalny, późniejszy etap: szybkorotujące części i towar ze zwrotów nadający się do ponownej sprzedaży | Nasze dokumenty PZ/WZ |

Klasyczny WMS (lokalizacje regałowe, fale kompletacji, ścieżki pickerów) jest
dla warstwy A **zbędny w całości**, dla B potrzebny w wersji minimalnej,
a dopiero dla C — w wersji prostej, jednomagazynowej. Najczęstszy błąd projektów
dropshippingowych to budowanie pełnego WMS pod magazyn, którego nie ma; drugi
błąd to brak jakiejkolwiek ewidencji zwrotów, które fizycznie istnieją od
pierwszego dnia sprzedaży. Ta analiza rozdziela te warstwy konsekwentnie.

---

## 1. Stany magazynowe: feed AP kontra stany własne

**Werdykt: POTRZEBNE — serce systemu. Priorytet v1.**

### 1.1. Stan AP (warstwa A)

- Źródło: dedykowany feed produktowy AP (plik; format po umowie — dziś parser
  sklepu przyjmuje CSV/JSON z kolumnami: kod towaru AP, nazwa, cena zakupu
  netto, stan, EAN, marka, kategoria, zdjęcie). Skala oferty: ~0,5 mln produktów.
- Problem zasadniczy: **feed jest migawką, nie strumieniem**. Między importami
  stan w AP zmienia się przez sprzedaż innych partnerów. Sprzedaż „na żywo"
  z migawki = ryzyko sprzedaży towaru, którego już nie ma (overselling).
- Mechanizmy obronne, które program musi mieć od v1:
  1. **Bufor bezpieczeństwa** — konfigurowalna rezerwa (np. nie sprzedajemy
     ostatnich N sztuk wg feedu albo stan ≤ progu traktujemy jak 0). Parametr
     właściciela, nie stała w kodzie.
  2. **Wiek danych** — każdy stan ma `feed_imported_at`; UI i API pokazują wiek
     migawki; powyżej progu (np. 24 h bez nowego feedu) sklep oznacza ofertę
     jako „dostępność do potwierdzenia", zamiast udawać pewność.
  3. **Korekta własną sprzedażą** — nasze potwierdzone zamówienia odejmują się
     od stanu lustrzanego natychmiast (nie czekamy na następny feed), bo to
     jedyna zmiana, którą znamy na pewno.
  4. **Raport uzgodnienia** — po każdym imporcie feedu: lista produktów, których
     stan skoczył o więcej niż nasza sprzedaż (sprzedał ktoś inny / AP przyjął
     dostawę) — to jest „inwentaryzacja lustra" (patrz §6).
- Czego NIE budujemy: synchronizacji „real-time" z AP — AP nie publikuje API;
  udawanie jej byłoby atrapą. Jeśli umowa da kanał zapytań o stan (webservice),
  dopisujemy go jako v2 bez zmiany modelu danych (zdarzenie `stock_verified`).

### 1.2. Stan własny (warstwy B i C)

- Źródło: wyłącznie nasze dokumenty ruchów (przyjęcie zwrotu, PZ zakupu,
  WZ sprzedaży, RW, korekta inwentaryzacyjna). Stan własny **nigdy** nie miesza
  się ze stanem AP w jednej liczbie: produkt może mieć „AP: 14 (feed 07:00)"
  i „własny: 2 (strefa zwrotów)" — sklep sprzedaje najpierw własny (szybsza
  wysyłka, towar już opłacony), potem AP. Reguła kolejności to decyzja
  właściciela (patrz decyzje otwarte), program ma ją konfigurować, nie zgadywać.
- Źródło danych: D1 sklepu (tabele magazynowe z §11), zero arkuszy na boku.

---

## 2. Dokumenty magazynowe: PZ / WZ / RW / MM

**Werdykt: CZĘŚCIOWO — tylko te, które mają fizyczny lub księgowy powód.
Priorytet: PZ-zwrot i WZ-własne w v1; PZ zakupu w v1, jeśli rusza mini-magazyn;
RW w v2; MM — odrzucone przy jednym magazynie.**

| Dokument | W dropshippingu AP | We własnym mini-magazynie | Priorytet |
|---|---|---|---|
| **PZ** (przyjęcie zewnętrzne) | **Zbędny** — nie przyjmujemy towaru od AP; AP wysyła wprost do klienta. Jedyny wyjątek: zwroty od klientów (osobny typ: PZ-ZWROT) | Potrzebny: zakupy własne (np. od AP na magazyn) i przyjęcia zwrotów | v1 (PZ-ZWROT), v1/v2 (PZ zakupu) |
| **WZ** (wydanie zewnętrzne) | **Zbędny** — wydaje AP ze swojego magazynu; naszym dokumentem sprzedaży jest faktura/paragon z SALDO, nie WZ | Potrzebny przy wysyłce własnej: WZ = podstawa zejścia stanu | v1 (gdy jest co wydawać, choćby zwrot do AP) |
| **RW** (rozchód wewnętrzny) | Zbędny (nie mamy towaru) | Potrzebny: uszkodzenia, braki, zużycie własne, utylizacja zwrotów nienadających się do sprzedaży | v2 |
| **MM** (przesunięcie międzymagazynowe) | Zbędny | Zbędny przy JEDNYM magazynie; strefa zwrotów i półka sprzedażowa to lokalizacje w jednym magazynie (przesunięcie = ruch między lokalizacjami, nie dokument MM) | **Odrzucone** do czasu drugiego magazynu |

Zasady wspólne: dokument jest **nieedytowalny po zatwierdzeniu** (korekta =
nowy dokument stornujący), numeracja roczna ciągła, każdy dokument wskazuje
podstawę (zamówienie, zwrot, faktura zakupu AP, protokół szkody). Dokumenty
magazynowe są operacyjne; **dokumenty finansowe (faktury, korekty) wystawia
SALDO** — program magazynowy tylko przekazuje mu zdarzenia (§9.2).

---

## 3. Lokalizacje i kody kreskowe / EAN

**Werdykt: EAN — POTRZEBNY od v1 (jako klucz identyfikacji). Lokalizacje —
v2, wersja płaska. Skanowanie — v2.**

- **EAN/GTIN**: feed AP niesie EAN; to nasz drugi klucz produktu obok kodu
  towaru AP (kod AP jest kluczem zamówień do AP, EAN — kluczem identyfikacji
  fizycznej sztuki i dopasowania zwrotu do produktu). Program musi: trzymać
  EAN przy produkcie, wykrywać konflikty (ten sam EAN, dwa kody AP — zdarza się
  przy zamiennikach) i **nie** pozwalać, by EAN był kluczem głównym (zamienniki
  różnych producentów mają różne EAN-y przy tej samej funkcji części).
- **Kody własne**: dla towaru bez EAN (zwroty z uszkodzonym opakowaniem)
  generujemy własną etykietę z kodem wewnętrznym (kod AP + sufiks partii
  przyjęcia). Bez tego strefa zwrotów zamieni się w anonimowe pudła.
- **Lokalizacje**: w v1 wystarczy jedna wirtualna lokalizacja `ZWROTY` i jedna
  `MAGAZYN` (jeśli ruszy). Pełna siatka (regal/półka/poziom) ma sens dopiero,
  gdy własny stan przekroczy kilkaset sztuk — wcześniej to biurokracja bez
  zysku. Model danych od razu przewiduje pole lokalizacji, żeby v2 nie wymagał
  migracji koncepcji, tylko włączenia.
- **Skanowanie**: telefon z kamerą jako skaner (aplikacja webowa, Barcode
  Detection API tam, gdzie dostępna; fallback: wpisanie kodu) — v2, razem
  z przyjęciami zwrotów „na telefonie". Dedykowane skanery: odrzucone na tym
  etapie skali.

---

## 4. Kompletacja i etykiety (w tym etykieta A6 Auto Partnera)

**Werdykt: kompletacja AP — ZBĘDNA u nas (robi ją AP). Etykieta A6 — element
kanału zamówień AP, v1 integracji AP, nie funkcja magazynu własnego.
Kompletacja własna — v2, prosta lista.**

- W modelu AP kompletacja odbywa się w magazynie Auto Partnera. Według zgodnych
  relacji integratorów zewnętrznych (hipoteza robocza — do potwierdzenia
  w umowie właściciela, AP niczego nie publikuje) zamówienie do AP zawiera
  pozycje po kodzie towaru AP oraz **etykietę kurierską A6 generowaną po stronie
  sprzedawcy**. Jeśli umowa to potwierdzi, program potrzebuje modułu:
  generowanie/przekazywanie etykiety A6 w przepływie zamówienia (PDF w R2,
  hash pliku w historii zamówienia) — to funkcja **kanału AP**, nie WMS.
- Własna kompletacja (gdy ruszy mini-magazyn): jedna lista kompletacyjna na
  zamówienie (produkt, lokalizacja, ilość, checkbox), bez fal, bez optymalizacji
  ścieżki — przy skali kilku–kilkunastu wysyłek dziennie wszystko więcej jest
  przerostem formy. Etykiety własne: przez integrację kurierską wybraną przez
  właściciela (poza zakresem tej analizy; magazyn trzyma tylko numer listu
  przewozowego przy WZ).

---

## 5. Zwroty i reklamacje

**Werdykt: POTRZEBNE od pierwszego dnia sprzedaży — priorytet v1 (najwyższy
obok stanów). To jedyny towar, który fizycznie do nas wraca.**

- **Podstawa prawna**: sprzedawcą wobec konsumenta jesteśmy my. Odstąpienie od
  umowy (14 dni) i rękojmia obciążają Częstuj, niezależnie od tego, że wysyłał
  AP. Warunki regresu do AP (czy AP przyjmuje zwroty dropshippingowe i na jakich
  zasadach) będą w umowie właściciela — program musi obsłużyć oba warianty,
  bo dziś ich nie znamy.
- **Przepływ zwrotu (v1)**:
  1. Zgłoszenie zwrotu w sklepie (numer zamówienia + powód z zamkniętej listy
     + opis) → status `zgloszony`, klient dostaje instrukcję nadania na adres
     zwrotów właściciela.
  2. Przyjęcie fizyczne → dokument **PZ-ZWROT** ze stanem sztuki po oględzinach:
     `jak nowa` (wraca do sprzedaży), `otwarta/uszkodzona` (sprzedaż B lub
     odrzut), `uszkodzona` (RW/utylizacja albo reklamacja do AP).
  3. Rozliczenie: zdarzenie do SALDO (korekta faktury / zwrot pieniędzy wg
     polityki sklepu) — magazyn nie zwraca pieniędzy, tylko potwierdza
     przyjęcie i stan, bo to jest dowód, na podstawie którego SALDO działa.
  4. Dalszy los sztuki: sprzedaż własna (warstwa B/C), zwrot do AP (WZ-zwrot
     do dostawcy, jeśli umowa pozwala), utylizacja (RW z protokołem).
- **Reklamacje** (wada towaru): osobny rejestr ze statusami i terminami
  ustawowymi; magazyn trzyma sztukę w lokalizacji `REKLAMACJE` (nie sprzedaje
  jej przypadkiem), a decyzje i pisma prowadzi SALDO. Program magazynowy daje
  tylko: przyjęcie, lokalizację, historię i alert przekroczenia terminu.
- Źródło danych: zgłoszenia ze sklepu + przyjęcia w panelu; numery przesyłek
  zwrotnych wpisywane ręcznie lub z integracji kurierskiej (v2).

---

## 6. Inwentaryzacja

**Werdykt: dla lustra AP — jako raport uzgodnienia (v1). Dla stanu własnego —
prosta inwentaryzacja okresowa (v2).**

- **Warstwa A**: fizycznej inwentaryzacji nie ma — nie mamy towaru AP. Jej
  odpowiednikiem jest raport uzgodnienia po imporcie feedu (§1.1 pkt 4):
  różnice stanów niewyjaśnione naszą sprzedażą. To też sygnał jakości feedu:
  jeśli różnice są stale duże, feed jest za rzadki albo AP raportuje stany
  z opóźnieniem — fakt do rozmowy z AP, nie do „naprawiania" w kodzie.
- **Warstwy B/C**: inwentaryzacja z natury (arkusz spisowy generowany z systemu,
  wprowadzanie stanów rzeczywistych, dokument różnic: nadwyżka/niedobór
  z wymaganą przyczyną). Przy małej skali: spis z telefonu, bez trybu
  „zamrożenia magazynu". Częstotliwość: zwroty — co miesiąc; sprzedaż własna —
  kwartalnie. Wynik inwentaryzacji to jedyny legalny sposób „ręcznej" zmiany
  stanu poza dokumentami — każda inna korekta też wymaga powodu (§8).

---

## 7. Alerty niskich stanów

**Werdykt: POTRZEBNE, ale inne niż w klasycznym magazynie. Priorytet v1
(wersja prosta: progi + raport dzienny).**

- **Warstwa A (AP)**: niski stan u AP nie oznacza „zamów" (nie zamawiamy na
  magazyn), tylko: (a) ryzyko wycofania oferty — produkt znika ze sklepu, gdy
  stan AP spadnie do bufora; (b) sygnał handlowy — produkt, który u nas
  sprzedaje się szybko, a AP ma go mało, to kandydat do podniesienia marży
  albo do zakupu własnego (przejście do warstwy C). Alert = wpis w raporcie
  dziennym + flaga przy produkcie, nie osobny system powiadomień.
- **Warstwy B/C**: klasyczny alert „zostało ≤ X sztuk" ma sens tylko z akcją:
  dosłanie z AP na magazyn własny (zamówienie zakupu) albo wycofanie z oferty
  własnej. Bez akcji alert jest szumem — dlatego v1: jeden raport dzienny
  (CORE, §9.3), a nie powiadomienia per zdarzenie.
- Progi: per produkt albo per kategoria (części eksploatacyjne vs rzadkie),
  konfigurowalne; domyślnie: próg = bufor bezpieczeństwa z §1.1.

---

## 8. Rezerwacje pod zamówienia

**Werdykt: POTRZEBNE w wersji miękkiej od v1 — to główna obrona przed
oversellingiem przy stanach z migawki.**

- **Rezerwacja miękka (lokalna)**: złożone zamówienie natychmiast rezerwuje
  stan lustrzany (i własny) na czas do potwierdzenia wysłania do AP
  (TTL konfigurowalny, np. 24 h). Stan dostępny dla sklepu =
  stan z feedu − rezerwacje aktywne − bufor. Koszyk sam w sobie **nie**
  rezerwuje (standard rynkowy; rezerwacja od złożenia zamówienia).
- **Rezerwacja twarda**: powstaje dopiero, gdy AP potwierdzi przyjęcie
  zamówienia swoim kanałem (po umowie). Do tego momentu uczciwie mówimy
  klientowi „zamówienie przyjęte, potwierdzamy dostępność" — statusy zamówień
  w sklepie już dziś rozróżniają kolejkę bez konfiguracji AP.
- **Wyzwalacze zwolnienia**: anulowanie, brak płatności po TTL, odrzucenie
  przez AP (wtedy: zwrot rezerwacji + zdarzenie do historii + propozycja
  zamiennika dla klienta — obsługa w sklepie/SALDO, nie w magazynie).
- Własny stan (B/C): rezerwacja działa tak samo; wydanie WZ zamyka rezerwację.

---

## 9. Historia ruchów (ślad audytowy)

**Werdykt: POTRZEBNE od v1, fundament wszystkiego powyżej. Bez niej stany są
opiniami, nie danymi.**

- **Księga zdarzeń (append-only)**: każde zdarzenie zmieniające stan lub jego
  interpretację: `feed_import` (z ID importu i wiekiem migawki), `rezerwacja+`,
  `rezerwacja−`, `zamowienie_wyslane_ap`, `potwierdzenie_ap`, `odrzucenie_ap`,
  `pz_zwrot`, `pz_zakup`, `wz_sprzedaz`, `wz_zwrot_ap`, `rw_utylizacja`,
  `korekta_inwentaryzacyjna`, `korekta_reczna` (z obowiązkowym powodem
  i autorem). Zdarzeń się nie edytuje ani nie kasuje; błąd prostuje się
  zdarzeniem przeciwnym.
- **Stan = suma zdarzeń** (z materializacją dla wydajności: tabela stanów
  bieżących przeliczana z księgi; przy rozjechaniu — księga wygrywa).
- To ta księga zasila: raport uzgodnienia (§6), alerty (§7), raporty CORE (§9.3)
  i eksport dokumentów do SALDO (§9.2). Retencja: bezterminowo (koszt w D1
  pomijalny przy tej skali), eksport roczny do R2 jako archiwum.

---

## 10. Integracje

### 10.1. Sklep Częstuj (wewnętrzna) — v1, już częściowo istnieje

Sklep już trzyma katalog i stany w D1 (`products.stock`) i import feedu.
Przyrost magazynowy **nie buduje drugiego systemu** — rozbudowuje ten sam
Worker i tę samą bazę: `products.stock` staje się widokiem stanu AP
(migawka), a nowe tabele (§12) dokładają rezerwacje, księgę zdarzeń, zwroty
i stan własny. Panel właściciela `/admin` dostaje sekcję „Magazyn" obok
istniejących (integracja, marża, feed, zamówienia).

### 10.2. SALDO (faktury i dokumenty finansowe) — v1: zdarzenia; v2: automat

- SALDO jest systemem finansowym ekosystemu — to ono wystawia faktury
  sprzedaży, korekty za zwroty i księguje faktury zakupu od AP. Magazyn
  dostarcza SALDO **zdarzenia-dowody**: zamówienie opłacone (do faktury),
  przyjęcie zwrotu z oceną stanu (do korekty), PZ zakupu (do faktury zakupu
  AP), raport miesięczny ruchów własnych (do uzgodnienia wartości magazynu).
- Kierunek odwrotny: z SALDO magazyn dostaje tylko potwierdzenie płatności
  (zwolnienie rezerwacji po TTL zależy od statusu płatności).
- Forma: na start (v1) eksport/zdarzenia przez API ekosystemu (AppLink/klucz
  aplikacji, jak czat do CORE); pełna automatyzacja dokumentów — v2, po tym
  jak SALDO domknie swoje brakujące miejsca składania pism. Zakaz duplikacji:
  SALDO **nie** prowadzi własnych stanów magazynowych Częstuj.

### 10.3. CORE (raporty głosem i czatem) — v1: odczyt; v2: propozycje

- CORE jako mózg ekosystemu dostaje **odczyt** księgi zdarzeń i stanów przez
  Brain API (klucz aplikacji, zakres tylko-odczyt): raport dzienny właściciela
  („wczoraj: 12 zamówień, 3 zwroty, 5 produktów pod buforem u AP, feed starszy
  niż doba"), odpowiedzi na pytania („ile mamy własnych klocków X?") i alerty
  z §7.
- CORE **nie zmienia** stanów, cen ani dokumentów — propozycje (np. „kup na
  własny magazyn 20 szt. filtra Y, rotuje w 3 dni") idą bramką propozycji
  właściciela, zgodnie z zasadami piramidy uczenia. Zmiana stanu zawsze
  dokumentem człowieka albo regułą deterministyczną sklepu.

---

## 11. Uprawnienia ról

**Werdykt: POTRZEBNE od v1 w wersji prostej (4 role), bez rozbudowanego RBAC.**

| Rola | Magazyn — zakres | Uwagi |
|---|---|---|
| **Właściciel** (admin) | Wszystko: progi, bufor, korekty z powodem, zatwierdzanie dokumentów, eksport do SALDO | Dziś: sekret `ADMIN_TOKEN` panelu; docelowo konto ekosystemu |
| **Magazynier** | Przyjęcia (PZ, PZ-ZWROT z oceną stanu), wydania WZ, inwentaryzacja, podgląd stanów | Bez cen zakupu i bez korekt stanów „z palca" |
| **Obsługa klienta** | Podgląd stanów i rezerwacji, rejestr zwrotów/reklamacji (zgłoszenia, statusy), bez dokumentów | Widzi tylko dane potrzebne do rozmowy z klientem |
| **Księgowość (SALDO)** | Odczyt dokumentów i raportów wartościowych, eksport | Rola systemowa (klucz aplikacji), nie osoba |
| **CORE** | Tylko odczyt (§10.3) | Klucz aplikacji z zakresem read-only |

Zasada: ceny zakupu (marża!) widzi tylko właściciel. Każde użycie roli zapisuje
się w księdze zdarzeń polem autora. Na etapie jednoosobowym role mogą fizycznie
być jedną osobą — program i tak je rozdziela, bo rozdzielenie jest tanie teraz,
a drogie do dorobienia później.

---

## 12. Szkic modelu danych (D1 sklepu, migracja 0002 w przyszłym przyroście)

- `stock_events` — księga zdarzeń (§9): id, ts, typ, ap_code, lokalizacja,
  ilość (+/−), ref_typ + ref_id (zamówienie/zwrot/dokument/import), autor,
  powód. Indeksy: (ap_code, ts), (ref_typ, ref_id).
- `stock_levels` — materializacja: ap_code, źródło (`AP`/`OWN`), lokalizacja,
  ilość, zarezerwowane, feed_imported_at (dla AP), updated_at.
- `reservations` — id, order_id, ap_code, źródło, ilość, status
  (`aktywna`/`zamknieta`/`wygasla`/`odrzucona_ap`), expires_at.
- `returns` + `return_items` — zgłoszenia i przyjęcia zwrotów: status,
  ocena stanu sztuki, dokument PZ-ZWROT, decyzja o dalszym losie.
- `warehouse_docs` — nagłówki PZ/WZ/RW (+ pozycje w `warehouse_doc_items`):
  numer, typ, podstawa, status (`roboczy`/`zatwierdzony`/`stornowany`).
- `stocktakes` + `stocktake_items` — inwentaryzacje warstw B/C (v2).
- Ustawienia magazynu w istniejącej tabeli `settings`: bufor bezpieczeństwa,
  TTL rezerwacji, próg wieku feedu, kolejność sprzedaży (własny → AP).

Uwaga o skali: katalog AP to ~0,5 mln produktów, ale księga zdarzeń rośnie
tylko od produktów, które **sprzedajemy lub ruszamy** — import feedu zapisuje
jeden rekord importu i aktualizuje migawkę, nie pół miliona zdarzeń.

---

## 13. Czego świadomie NIE budujemy (odrzucone)

- Pełny WMS: fale kompletacji, optymalizacja ścieżek, slotowanie, terminale
  dedykowane — brak fizycznego magazynu tej skali.
- Dokument MM i wielomagazynowość — jeden magazyn, lokalizacje wystarczą.
- Własne etykiety kurierskie dla wysyłek AP — wysyła AP swoim kanałem.
- Prognozowanie popytu modelem w v1 — najpierw dane z księgi zdarzeń;
  prognozy to v2 i domena CORE (propozycje, nie automat).
- Osobna aplikacja „magazyn" — magazyn jest modułem panelu Częstuj; rodzina
  aplikacji nie rośnie bez potrzeby.

---

## 14. Proponowany zakres budowy v1 (osobny przyrost)

1. **Migracja 0002 + księga zdarzeń** (`stock_events`, `stock_levels`,
  `reservations`) i podpięcie istniejących przepływów: import feedu zapisuje
  migawkę jako zdarzenie, złożenie zamówienia tworzy rezerwację miękką,
  anulowanie/wygaszenie ją zwalnia. Raport uzgodnienia po imporcie.
2. **Reguły dostępności**: stan dostępny = migawka − rezerwacje − bufor;
  wiek feedu widoczny w API i panelu; próg wieku przełącza ofertę w tryb
  „dostępność do potwierdzenia".
3. **Moduł zwrotów**: zgłoszenie w sklepie, przyjęcie PZ-ZWROT w panelu
  z oceną stanu, lokalizacja `ZWROTY`, zdarzenie-dowód dla SALDO, rejestr
  reklamacji z alertem terminu.
4. **Panel „Magazyn"**: stany AP/własne rozdzielone, rezerwacje aktywne,
  raport dzienny (zamówienia, zwroty, produkty pod buforem, wiek feedu),
  ustawienia: bufor, TTL, kolejność sprzedaży.
5. **Integracje v1**: zdarzenia do SALDO (eksport/API, bez automatycznych
  faktur), odczyt dla CORE (raport dzienny właściciela czatem/głosem).
6. **Testy**: rezerwacje i TTL, bufor, uzgodnienie feedu, zwrot pełny cykl,
  księga append-only (brak edycji zdarzeń), kontrasty i parsowanie JS jak
  w dotychczasowych przyrostach.

Warunek startu v1: **umowa z Auto Partner i pierwszy prawdziwy feed** —
bez nich księga zdarzeń nie ma danych, a budowanie pod format zgadywany
z relacji integratorów byłoby atrapą. Do tego czasu sklep działa jak dziś
(kolejka zamówień `autopartner_unconfigured`).

## 15. Otwarte decyzje właściciela

1. **Adres zwrotów**: czy zwroty od klientów idą na adres właściciela
   (dom/biuro), czy od razu szukamy taniego punktu/magazynku zewnętrznego?
2. **Mini-magazyn własny**: startujemy od razu (szybkorotujące części +
   towar ze zwrotów) czy dopiero, gdy wolumen zwrotów/sprzedaży to wymusi?
3. **Kolejność sprzedaży**: własny stan przed AP (rekomendacja analizy)
   czy zawsze AP, a własny tylko jako rezerwa?
4. **Bufor bezpieczeństwa AP**: ile sztuk/procent zostawiamy „pod kreską"
   (startowo: 2 szt. albo 10%) i próg wieku feedu (startowo: 24 h)?
5. **Regres zwrotów do AP**: negocjować w umowie przyjęcie zwrotów
   dropshippingowych przez AP (kluczowy punkt umowy — wpływa na cały §5).
6. **Dokument zakupu od AP**: faktura zbiorcza miesięczna czy per zamówienie
   (ustala umowa; SALDO musi wiedzieć przed automatyzacją §10.2).
7. **Budżet v1 magazynu**: budowa dopiero po umowie z AP (rekomendacja)
   czy budujemy księgę i zwroty już teraz, pod pusty katalog?

---

*Źródła stanu faktycznego: kod sklepu (`cloudflare/src/worker.js`, migracja
0001), `docs/autopartner-dropshipping.md` (oficjalna strona AP
autopartner.com/dropshipping-w-ap/ + relacje integratorów oznaczone jako
hipotezy), zasady ekosystemu z MEMORY.md właściciela. Wszystko, co zależy
od umowy z Auto Partner SA, jest w tym dokumencie oznaczone jako nieznane —
nie jako założenie.*
