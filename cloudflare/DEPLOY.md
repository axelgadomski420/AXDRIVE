# STORE — one-click deploy (automatyzacja pełna)

Profesjonalny, jednoetapowy deploy Workera `axdrive` (sklep STORE) na produkcję.
Jedno polecenie robi całość: kontrole wstępne, migracje, wgranie, weryfikację
na żywo i — przy błędzie weryfikacji — automatyczny rollback.

## Jedno polecenie

```bash
python3 cloudflare/scripts/deploy_one_click.py
```

Z repozytorium `~/workspace/axdrive`. Flagi:

| Flaga | Działanie |
|---|---|
| `--dry-run` | Tylko plan: pre-flight + sonda schematu D1 + gotowość rollbacku. Żadnych zapisów, żadnego PUT-a. Kod wyjścia 2, gdy są blokady. |
| `--push` | Po udanym deployu: jeden commit + push na GitHub (drzewo `cloudflare/` + `PROGRESS.md`, długi opis po polsku). |
| `--allow-dirty` | Dopuszcza niezatwierdzone zmiany w śledzonych plikach git (domyślnie STOP). |
| `--skip-tests` | Pomija suitę testów w pre-flight (domyślnie STOP przy czerwonej suicie). |
| `--no-rollback-ok` | Świadoma rezygnacja z deployu bez ścieżki rollbacku (domyślnie STOP). |

## Etapy

0. **LOCK** — plik `cloudflare/.deploy.lock` (pid + czas). Żywy lock = STOP.
   Nieaktywny lock (martwy pid albo starszy niż 1 h) jest przejmowany z meldunkiem.
   Dodatkowo skrypt wykrywa żywy proces innego deployu (też starego
   `deploy_via_connector.py`) i odmawia startu — dwa deploye naraz są niemożliwe.
1. **PRE-FLIGHT** — przed dotknięciem produkcji, wszystko musi być zielone:
   czyste drzewo git (pliki śledzone), pełna suita `npm test`, skan sekretów
   w kodzie (wzory Stripe/AWS/GitHub/Slack/klucze prywatne/przypisania generic;
   raportuje tylko plik:linię:regułę, nigdy wartość), spójność wersji
   (worker.js = wrangler.toml = deploy_via_connector.py, package.json jako prefiks).
   Projekt nie ma typecheck/lint dla warstwy cloudflare — etap o tym mówi wprost
   w kodzie pre-flight (brak narzędzia, nie pominięcie po cichu).
2. **PLAN MIGRACJI** — sonda schematu D1 (`sqlite_master` + `PRAGMA table_info`)
   porównana z obiektami każdej migracji (tabele, indeksy, kolumny z ALTER-ów)
   oraz księgą `schema_migrations`. Wypisuje, co dokładnie wejdzie i dlaczego.
3. **SNAPSHOT** — bieżące wdrożenie Workera (Workers Deployments API) zapisywane
   jako cel rollbacku. Brak ścieżki rollbacku = STOP przed deployem.
4. **MIGRACJE** — oczekujące migracje w kolejności plików; polecenia idempotentne
   (tolerancja `duplicate column` / `already exists` jak w mechanizmie legacy),
   każda odnotowana w księdze `schema_migrations` z sumą kontrolną pliku.
   Migracje już obecne w schemacie, a spoza księgi, są do niej dopisywane
   (backfill po sondzie) — bez ponownego wykonywania.
5. **DEPLOY** — PUT Workera sprawdzonym mechanizmem konektora
   (`deploy_via_connector.py`: stage bundla chunkami w D1, PUT z bindingami,
   włączenie subdomeny workers.dev). Wersja pochodzi z jednego źródła prawdy
   zweryfikowanego w pre-flight.
6. **WERYFIKACJA NA ŻYWO** — `scripts/verify_live.py`: `/healthz` (200, ok,
   app=store, wersja = cel), strona główna (200, marka STORE), komplet 6
   nagłówków bezpieczeństwa, `/api/products` (koperta i lista produktów),
   panel admina odrzuca błędny token (401; 503 też zalicza — panel zamknięty,
   gdy ADMIN_TOKEN nieskonfigurowany), plus ponowna sonda schematu D1.
   **Dowolny FAIL = automatyczny ROLLBACK** do snapshotu z etapu 3
   i ponowny odczyt healthz po rollbacku.
7. **ZAPIS** — przebieg do `cloudflare/deploy-runs/<run_id>.json`
   (wersja, fingerprint, migracje, wyniki weryfikacji, czasy; bez sekretów),
   `last-success.json` po sukcesie, wpis do `PROGRESS.md`, odświeżenie
   `deploy-state.json`. Z `--push`: jeden commit + push.

## Idempotencja

Ponowny przebieg bez zmian kończy się jako **NO-OP** z raportem, gdy naraz:
wersja na żywo = wersja celu, brak oczekujących migracji, a fingerprint
(sha256 bundla + migracji) równa się fingerprintowi ostatniego udanego
przebiegu. Żadnego PUT-a, żadnych migracji.

## Rollback — jak działa

Przed PUT-em skrypt pobiera bieżące wdrożenie (deployment) Workera z API
Cloudflare. Po nieudanej weryfikacji wysyła nowe wdrożenie wskazujące w 100%
na zapisaną wersję (wersje) — produkcja wraca do stanu sprzed przebiegu,
a przebieg kończy się kodem 2 (rollback udany) albo 3 (rollback nieudany —
wtedy liczy się tylko ręczna interwencja; szczegóły w pliku przebiegu).

Kody wyjścia: `0` sukces/NO-OP · `1` STOP w pre-flight albo brak rollbacku ·
`2` weryfikacja FAIL + rollback udany (albo blokady w --dry-run) ·
`3` weryfikacja FAIL + rollback nieudany · `4` konflikt locka / równoległy deploy.

## Weryfikacja samodzielna

```bash
python3 cloudflare/scripts/verify_live.py [--expect-version X]
```

Działa bez deployu, tylko odczytuje produkcję po HTTP. Na wersji 0.1.0
(2026-12-18, przed deployem 0.6.0) daje 2/5 PASS — FAIL-e to dokładnie delta
przyrostu 0.6.0 (app=store, marka STORE, nagłówki bezpieczeństwa).

## Testy mechanizmu

```bash
python3 cloudflare/test/test_deploy_one_click.py
```

14 testów (stdlib unittest): spójność wersji na prawdziwym drzewie, skan
sekretów (czyste drzewo + wykrywanie wzoru), parsowanie obiektów migracji
0003/0004, logika planu, lock (blokada i przejęcie po martwym pidzie),
bramka pre-flight przy czerwonej suicie, fingerprint, niewykrywanie
własnego procesu jako równoległego deployu.

## Bezpieczeństwo procesu

- Zero sekretów w kodzie, logach i plikach przebiegów; skrypt nie czyta
  żadnych sekretów — uwierzytelnienie niesie konektor Muse.
- `.deploy.lock` jest w `.gitignore` (stan lokalny, nie kod).
- Deploy nigdy nie startuje równolegle z innym deployem ani przy czerwonym
  pre-flight; rollback jest warunkiem startu, nie opcją.
