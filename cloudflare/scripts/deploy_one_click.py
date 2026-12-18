#!/usr/bin/env python3
"""ONE-CLICK DEPLOY — STORE (Worker `axdrive`, warstwa cloudflare/).

Jedno polecenie robi całość, profesjonalnie i z bezpiecznikami:

    python3 cloudflare/scripts/deploy_one_click.py [--dry-run] [--allow-dirty]
                                                   [--no-rollback-ok] [--push]

Etapy:
  0. LOCK        — blokada przeciw równoległym deployom (plik .deploy.lock)
                   + wykrywanie żywego procesu innego deployu (legacy też).
  1. PRE-FLIGHT  — czyste drzewo git (śledzone pliki), pełna suita testów,
                   skan sekretów w kodzie, spójność wersji z jednego źródła.
                   Cokolwiek czerwone = STOP przed dotknięciem produkcji.
  2. PLAN        — wykrycie oczekujących migracji D1 przez sondę schematu
                   (sqlite_master + PRAGMA) i księgę schema_migrations.
  3. SNAPSHOT    — zapis bieżącej wersji Workera (deployments API) = cel rollbacku.
  4. MIGRACJE    — aplikacja oczekujących migracji w kolejności, z księgą.
  5. DEPLOY      — PUT Workera mechanizmem konektora (deploy_via_connector).
  6. WERYFIKACJA — verify_live (healthz, strona, katalog, nagłówki, panel)
                   + ponowna sonda schematu. FAIL = automatyczny ROLLBACK.
  7. ZAPIS       — przebieg do deploy-runs/*.json, wpis do PROGRESS.md,
                   opcjonalnie (--push) jeden commit+push na GitHub.

Idempotencja: ten sam fingerprint drzewa + ta sama wersja na żywo + brak
oczekujących migracji = NO-OP z raportem (bez PUT-a i bez migracji).

Kody wyjścia: 0 OK/NO-OP · 1 STOP w pre-flight/brak rollbacku · 2 weryfikacja
FAIL, rollback udany · 3 weryfikacja FAIL, rollback nieudany · 4 konflikt locka
lub równoległy deploy.

Zero sekretów w logach: skrypt nie czyta żadnych sekretów; uwierzytelnienie
niesie konektor Muse (/opt/hatch/bin/cloudflare), jak w deploy_via_connector.
"""
import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)                      # .../axdrive/cloudflare
REPO = os.path.dirname(ROOT)                      # .../axdrive
sys.path.insert(0, HERE)

import deploy_via_connector as dvc                # noqa: E402  (mechanizm PUT/stage)
import verify_live                                # noqa: E402

ACCOUNT = dvc.ACCOUNT
SCRIPT = dvc.SCRIPT
BASE = verify_live.DEFAULT_BASE
LOCK_PATH = os.path.join(ROOT, ".deploy.lock")
RUNS_DIR = os.path.join(ROOT, "deploy-runs")
STATE = os.path.join(ROOT, "deploy-state.json")
PROGRESS = os.path.join(REPO, "PROGRESS.md")
LOCK_STALE_S = 3600


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def log(stage, msg):
    print(f"[{stage}] {msg}", flush=True)


# --------------------------------------------------------------------------
# LOCK i równoległe deploye
# --------------------------------------------------------------------------

def _pid_alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except (ProcessLookupError, PermissionError):
        return False
    except Exception:
        return False


def read_lock():
    try:
        return json.load(open(LOCK_PATH))
    except Exception:
        return None


def acquire_lock(run_id):
    """Zwraca True po zajęciu locka; False, gdy trzyma go żywy proces."""
    if os.path.exists(LOCK_PATH):
        lk = read_lock() or {}
        pid, started = lk.get("pid"), lk.get("started_at", "")
        age = None
        try:
            age = time.time() - datetime.strptime(started, "%Y-%m-%dT%H:%M:%SZ").replace(
                tzinfo=timezone.utc).timestamp()
        except Exception:
            pass
        if pid and _pid_alive(pid) and (age is None or age < LOCK_STALE_S):
            log("lock", f"STOP: lock trzyma pid {pid} od {started} (run {lk.get('run_id')})")
            return False
        log("lock", f"przejmuję nieaktywny lock (pid {pid}, wiek {age and int(age)} s)")
        os.unlink(LOCK_PATH)
    fd = os.open(LOCK_PATH, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    with os.fdopen(fd, "w") as f:
        json.dump({"pid": os.getpid(), "run_id": run_id, "started_at": now_iso()}, f)
    return True


def release_lock():
    try:
        lk = read_lock() or {}
        if lk.get("pid") == os.getpid():
            os.unlink(LOCK_PATH)
    except Exception:
        pass


def _ancestor_pids():
    pids, pid = set(), os.getpid()
    while pid and pid > 1:
        pids.add(pid)
        try:
            with open(f"/proc/{pid}/stat") as f:
                pid = int(f.read().rsplit(") ", 1)[1].split()[1])
        except Exception:
            break
    return pids


def parallel_deploy_processes():
    """Żywe procesy innych deployów (legacy i one-click), poza własnym drzewem."""
    mine = _ancestor_pids()
    found = []
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        pid = int(name)
        if pid in mine:
            continue
        try:
            with open(f"/proc/{pid}/cmdline", "rb") as f:
                cmd = f.read().replace(b"\0", b" ").decode(errors="replace")
        except Exception:
            continue
        if "deploy_via_connector" in cmd or "deploy_one_click" in cmd:
            found.append((pid, cmd.strip()[:140]))
    return found


# --------------------------------------------------------------------------
# PRE-FLIGHT
# --------------------------------------------------------------------------

def git_state():
    r = subprocess.run(["git", "-C", REPO, "status", "--porcelain"],
                       capture_output=True, text=True)
    dirty, untracked = [], []
    for line in (r.stdout or "").splitlines():
        if line.startswith("??"):
            untracked.append(line[3:].strip())
        elif line.strip():
            dirty.append(line.strip())
    return dirty, untracked


SECRET_PATTERNS = [
    ("stripe-live", re.compile(r"sk_live_[A-Za-z0-9]{8,}")),
    ("stripe-whsec", re.compile(r"whsec_[A-Za-z0-9]{8,}")),
    ("aws-key", re.compile(r"AKIA[0-9A-Z]{16}")),
    ("github-token", re.compile(r"gh[pousr]_[A-Za-z0-9]{20,}")),
    ("slack-token", re.compile(r"xox[baprs]-[A-Za-z0-9-]{10,}")),
    ("private-key", re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----")),
    ("generic-assign", re.compile(
        r"(?i)(secret|token|password|passwd|api[_-]?key)\s*[:=]\s*[\"'][^\"'\s]{8,}[\"']")),
]
SECRET_ALLOW_SUBSTR = ("env.", "process.env", "twoj", "example", "changeme", "placeholder",
                       "x-admin-token", "celowo-bledny")


def secret_scan():
    """Skanuje drzewo cloudflare/ (src, scripts, konfigurację). Zwraca trafienia
    jako (plik, linia, reguła) — NIGDY wartości sekretu."""
    hits = []
    targets = []
    for sub in ("src", "scripts"):
        d = os.path.join(ROOT, sub)
        for name in sorted(os.listdir(d)):
            if name.endswith((".js", ".py", ".json", ".toml")):
                targets.append(os.path.join(d, name))
    for name in ("wrangler.toml", "package.json"):
        targets.append(os.path.join(ROOT, name))
    for path in targets:
        try:
            lines = open(path, encoding="utf-8", errors="replace").read().splitlines()
        except Exception:
            continue
        for i, line in enumerate(lines, 1):
            for rule, rx in SECRET_PATTERNS:
                if rx.search(line):
                    if any(a in line for a in SECRET_ALLOW_SUBSTR):
                        continue
                    hits.append((os.path.relpath(path, ROOT), i, rule))
    return hits


def version_sources():
    src = open(os.path.join(ROOT, "src", "worker.js"), encoding="utf-8").read()
    m = re.search(r"APP_VERSION\s*=\s*'([^']+)'", src)
    worker_v = m.group(1) if m else None
    toml = open(os.path.join(ROOT, "wrangler.toml"), encoding="utf-8").read()
    m = re.search(r'APP_VERSION\s*=\s*"([^"]+)"', toml)
    toml_v = m.group(1) if m else None
    pkg = json.load(open(os.path.join(ROOT, "package.json")))
    return {"worker.js": worker_v, "wrangler.toml": toml_v,
            "deploy_via_connector.py": dvc.APP_VERSION, "package.json": pkg.get("version")}


def version_consistent(vs):
    vers = {vs["worker.js"], vs["wrangler.toml"], vs["deploy_via_connector.py"]}
    if None in vers or len(vers) != 1:
        return False, None
    v = vers.pop()
    if vs["package.json"] and not (v == vs["package.json"] or v.startswith(vs["package.json"] + "-")):
        return False, v
    return True, v


def fingerprint():
    h = hashlib.sha256()
    files = [os.path.join(ROOT, "src", "worker.js")]
    files += [os.path.join(dvc.MIGRATIONS_DIR, n)
              for n in sorted(os.listdir(dvc.MIGRATIONS_DIR)) if n.endswith(".sql")]
    for p in files:
        h.update(os.path.basename(p).encode())
        with open(p, "rb") as f:
            h.update(f.read())
    return h.hexdigest()


def run_tests(timeout=600):
    r = subprocess.run(["npm", "test"], cwd=ROOT, capture_output=True, text=True,
                       timeout=timeout)
    out = (r.stdout or "") + (r.stderr or "")
    m_pass = re.search(r"pass\s+(\d+)", out)
    m_fail = re.search(r"fail\s+(\d+)", out)
    return (r.returncode == 0 and (m_fail is None or m_fail.group(1) == "0"),
            f"exit={r.returncode}, pass={m_pass.group(1) if m_pass else '?'}, "
            f"fail={m_fail.group(1) if m_fail else '?'}")


def preflight(allow_dirty=False, run_test_suite=True):
    """Zwraca (ok, blockers:list[str], info:dict)."""
    blockers, info = [], {}
    dirty, untracked = git_state()
    info["git_dirty_tracked"] = dirty
    info["git_untracked_count"] = len(untracked)
    if dirty and not allow_dirty:
        blockers.append(f"git: niezatwierdzone zmiany w śledzonych plikach: {dirty}")
    elif dirty:
        log("preflight", f"git: brudne drzewo dopuszczone flagą --allow-dirty ({len(dirty)})")
    log("preflight", f"git: śledzone czyste={not dirty}, nieśledzonych wpisów={len(untracked)}")

    if run_test_suite:
        ok, summary = run_tests()
        info["tests"] = summary
        log("preflight", f"testy: {summary}")
        if not ok:
            blockers.append(f"suita testów niezielona ({summary})")
    else:
        log("preflight", "testy: POMINIĘTE (--skip-tests)")

    hits = secret_scan()
    info["secret_hits"] = hits
    if hits:
        blockers.append(f"skan sekretów: {len(hits)} trafień: {hits}")
    log("preflight", f"skan sekretów: {'CZYSTY' if not hits else hits}")

    vs = version_sources()
    ok_v, version = version_consistent(vs)
    info["versions"] = vs
    info["version"] = version
    if not ok_v:
        blockers.append(f"wersje niespójne: {vs}")
    log("preflight", f"wersja: {vs} -> {'spójna: ' + str(version) if ok_v else 'NIESPÓJNA'}")
    info["fingerprint"] = fingerprint()
    return not blockers, blockers, info


# --------------------------------------------------------------------------
# MIGRACJE — sonda schematu i księga
# --------------------------------------------------------------------------

def parse_migration_objects(sql_text):
    sql = "\n".join(l for l in sql_text.splitlines() if not l.strip().startswith("--"))
    tables = set(re.findall(r"CREATE TABLE (?:IF NOT EXISTS )?(\w+)", sql))
    indexes = set(re.findall(r"CREATE (?:UNIQUE )?INDEX (?:IF NOT EXISTS )?(\w+)", sql))
    columns = set(re.findall(r"ALTER TABLE (\w+) ADD COLUMN (\w+)", sql))
    return {"tables": tables, "indexes": indexes, "columns": columns}


def find_db_id():
    res = dvc.req("GET", f"/accounts/{ACCOUNT}/d1/database?per_page=100")
    for db in (res.get("result") or []):
        if db.get("name") == "axdrive":
            return db["uuid"]
    return None


def probe_schema(db):
    res = dvc.d1_query(db, "SELECT type, name FROM sqlite_master WHERE type IN ('table','index')")
    rows = res["result"][0]["results"]
    tables = {r["name"] for r in rows if r["type"] == "table"}
    indexes = {r["name"] for r in rows if r["type"] == "index"}
    columns = {}
    return {"tables": tables, "indexes": indexes, "columns": columns, "_tables_raw": tables}


def probe_columns(db, schema, table):
    if table in schema["columns"]:
        return schema["columns"][table]
    res = dvc.d1_query(db, f"PRAGMA table_info({table})")
    cols = {r["name"] for r in res["result"][0]["results"]} if res.get("success") else set()
    schema["columns"][table] = cols
    return cols


def migration_plan(db):
    schema = probe_schema(db)
    ledger = set()
    if "schema_migrations" in schema["tables"]:
        res = dvc.d1_query(db, "SELECT name FROM schema_migrations")
        ledger = {r["name"] for r in res["result"][0]["results"]}
    plan = []
    for name in sorted(os.listdir(dvc.MIGRATIONS_DIR)):
        if not name.endswith(".sql"):
            continue
        raw = open(os.path.join(dvc.MIGRATIONS_DIR, name), encoding="utf-8").read()
        objs = parse_migration_objects(raw)
        missing = [f"tabela {t}" for t in sorted(objs["tables"] - schema["tables"])]
        missing += [f"indeks {i}" for i in sorted(objs["indexes"] - schema["indexes"])]
        for (t, c) in sorted(objs["columns"]):
            if c not in probe_columns(db, schema, t):
                missing.append(f"kolumna {t}.{c}")
        plan.append({"name": name, "applied": not missing, "missing": missing,
                     "in_ledger": name in ledger,
                     "checksum": hashlib.sha256(raw.encode()).hexdigest()})
    return plan


def apply_migrations(db, plan):
    dvc.d1_query(db, "CREATE TABLE IF NOT EXISTS schema_migrations "
                     "(name TEXT PRIMARY KEY, checksum TEXT NOT NULL, "
                     "applied_at TEXT NOT NULL DEFAULT (datetime('now')))")
    applied = []
    for item in plan:
        name = item["name"]
        if item["applied"]:
            dvc.d1_query(db, "INSERT OR IGNORE INTO schema_migrations (name, checksum) "
                             "VALUES (?, ?)", [name, item["checksum"]])
            continue
        raw = open(os.path.join(dvc.MIGRATIONS_DIR, name), encoding="utf-8").read()
        sql = "\n".join(l for l in raw.splitlines() if not l.strip().startswith("--"))
        for st in [s.strip() for s in sql.split(";") if s.strip()]:
            res = dvc.d1_query(db, st)
            if not res.get("success"):
                err_txt = json.dumps(res.get("errors") or [])
                if "duplicate column" in err_txt or "already exists" in err_txt:
                    continue
                raise RuntimeError(f"migracja {name} padła: {err_txt[:300]} :: {st[:100]}")
        dvc.d1_query(db, "INSERT OR REPLACE INTO schema_migrations (name, checksum) "
                         "VALUES (?, ?)", [name, item["checksum"]])
        applied.append(name)
        log("migrate", f"{name} zastosowana (brakowało: {', '.join(item['missing'])})")
    return applied


# --------------------------------------------------------------------------
# SNAPSHOT / ROLLBACK (Workers deployments API)
# --------------------------------------------------------------------------

def snapshot_deployment():
    """Bieżące wdrożenie Workera = cel rollbacku. Zwraca (snapshot|None, błąd)."""
    try:
        res = dvc.req("GET", f"/accounts/{ACCOUNT}/workers/scripts/{SCRIPT}/deployments")
        if not res.get("success"):
            return None, f"deployments GET: {res.get('errors')}"
        deps = (res.get("result") or {}).get("deployments") or []
        if not deps:
            return None, "brak wdrożeń na liście deployments"
        cur = deps[0]
        versions = [{"version_id": v["version_id"], "percentage": v.get("percentage", 100)}
                    for v in cur.get("versions") or []]
        if not versions:
            return None, "bieżące wdrożenie bez wersji"
        return {"deployment_id": cur.get("id"), "versions": versions,
                "created_on": cur.get("created_on")}, None
    except Exception as e:
        return None, str(e)[:300]


def rollback(snapshot):
    body = {"strategy": "percentage", "versions": snapshot["versions"]}
    res = dvc.req("POST", f"/accounts/{ACCOUNT}/workers/scripts/{SCRIPT}/deployments", body)
    return bool(res.get("success")), res.get("errors")


# --------------------------------------------------------------------------
# ZAPIS PRZEBIEGU
# --------------------------------------------------------------------------

def write_run_record(rec):
    os.makedirs(RUNS_DIR, exist_ok=True)
    path = os.path.join(RUNS_DIR, f"{rec['run_id']}.json")
    json.dump(rec, open(path, "w"), indent=2, ensure_ascii=False)
    if rec.get("result") == "success":
        json.dump(rec, open(os.path.join(RUNS_DIR, "last-success.json"), "w"),
                  indent=2, ensure_ascii=False)
    return path


def last_success():
    try:
        return json.load(open(os.path.join(RUNS_DIR, "last-success.json")))
    except Exception:
        return None


def append_progress(rec):
    lines = [f"\n## Deploy one-click — {rec['finished_at']}\n",
             f"- Wersja: **{rec.get('version')}**; wynik: **{rec.get('result')}**; "
             f"czas: {rec.get('duration_s')} s; przebieg: `deploy-runs/{rec['run_id']}.json`.",
             f"- Migracje zastosowane w tym przebiegu: "
             f"{', '.join(rec.get('migrations_applied') or []) or 'brak (wszystkie już były)'}.",
             f"- Weryfikacja na żywo: "
             f"{sum(1 for c in rec.get('verify', []) if c['ok'])}/{len(rec.get('verify', []))} PASS."]
    if rec.get("rollback"):
        lines.append(f"- ROLLBACK wykonany: {rec['rollback']}.")
    with open(PROGRESS, "a", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")


def git_push(version, run_id):
    """Jeden commit + push drzewa cloudflare/ i PROGRESS.md, długi opis PL."""
    msg = (f"STORE: deploy one-click {version} (przebieg {run_id})\n\n"
           f"Automatyczny zapis przebiegu one-click deploy dla Workera axdrive "
           f"(sklep STORE): pre-flight (testy, skan sekretów, spójność wersji), "
           f"migracje D1 wg księgi schema_migrations, PUT Workera drogą konektora, "
           f"weryfikacja na żywo z automatycznym rollbackiem przy FAIL. "
           f"Szczegóły przebiegu: cloudflare/deploy-runs/{run_id}.json.")
    subprocess.run(["git", "-C", REPO, "add", "--", "cloudflare", "PROGRESS.md"],
                   capture_output=True, text=True)
    c = subprocess.run(["git", "-C", REPO, "commit", "-m", msg],
                       capture_output=True, text=True)
    if c.returncode != 0:
        return f"commit pominięty: {(c.stdout or c.stderr).strip()[:160]}"
    p = subprocess.run(["git", "-C", REPO, "push"], capture_output=True, text=True)
    if p.returncode != 0:
        return f"PUSH NIEUDANY: {(p.stderr or p.stdout).strip()[:200]}"
    return "commit+push OK"


def live_health():
    try:
        st, _, body = verify_live.fetch(f"{BASE}/healthz")
        return json.loads(body) if st == 200 else {}
    except Exception:
        return {}


# --------------------------------------------------------------------------
# PRZEBIEGI
# --------------------------------------------------------------------------

def dry_run(args):
    rec = {"run_id": args.run_id, "mode": "dry-run", "started_at": now_iso()}
    blockers = []
    log("dry-run", "PLAN bez wykonania — żadne zapisy, żaden PUT, żadne migracje.")
    lk = read_lock()
    if lk:
        log("dry-run", f"lock: trzyma pid {lk.get('pid')} (run {lk.get('run_id')})")
    par = parallel_deploy_processes()
    if par:
        blockers.append(f"równoległy deploy w toku: {par}")
        log("dry-run", f"równoległy deploy: {par}")
    ok, bl, info = preflight(allow_dirty=args.allow_dirty,
                             run_test_suite=not args.skip_tests)
    blockers += bl
    rec["preflight"] = info
    db = find_db_id()
    if not db:
        blockers.append("nie znaleziono bazy D1 axdrive (odczyt)")
    else:
        plan = migration_plan(db)
        rec["migration_plan"] = plan
        for p in plan:
            log("plan", f"migracja {p['name']}: "
                        f"{'ZASTOSOWANA' if p['applied'] else 'OCZEKUJĄCA — brakuje: ' + ', '.join(p['missing'])}"
                        f"{' (w księdze)' if p['in_ledger'] else ' (poza księgą)'}")
        snap, err = snapshot_deployment()
        rec["rollback_ready"] = bool(snap)
        log("plan", f"rollback: {'gotowy (deployment ' + str(snap and snap['deployment_id']) + ')' if snap else 'NIEDOSTĘPNY — ' + str(err)}")
        if not snap:
            blockers.append(f"brak ścieżki rollbacku: {err}")
    health = live_health()
    rec["live_now"] = health
    log("plan", f"na żywo teraz: wersja {health.get('version')!r}; cel: {info.get('version')!r}")
    pending = [p["name"] for p in rec.get("migration_plan", []) if not p["applied"]]
    ls = last_success()
    noop = (health.get("version") == info.get("version") and not pending and ls
            and ls.get("fingerprint") == info.get("fingerprint"))
    log("plan", f"oczekujące migracje: {pending or 'brak'}; "
                f"przebieg byłby: {'NO-OP (idempotencja)' if noop else 'PEŁNY DEPLOY'}")
    rec["would_be"] = "no-op" if noop else "deploy"
    rec["blockers"] = blockers
    rec["finished_at"] = now_iso()
    log("dry-run", f"BLOKADY: {blockers or 'brak'}")
    print(json.dumps({"dry_run": True, "would_be": rec["would_be"],
                      "blockers": blockers}, ensure_ascii=False, indent=2))
    return 2 if blockers else 0


def real_run(args):
    t0 = time.time()
    rec = {"run_id": args.run_id, "mode": "deploy", "started_at": now_iso(),
           "migrations_applied": [], "verify": []}
    if not acquire_lock(args.run_id):
        return 4
    try:
        par = parallel_deploy_processes()
        if par:
            log("lock", f"STOP: równoległy deploy w toku: {par}")
            rec["result"] = "conflict_parallel_deploy"
            return 4
        ok, blockers, info = preflight(allow_dirty=args.allow_dirty,
                                        run_test_suite=not args.skip_tests)
        rec["preflight"] = info
        rec["version"] = info.get("version")
        rec["fingerprint"] = info.get("fingerprint")
        if not ok:
            log("preflight", f"STOP: {blockers}")
            rec["result"] = "preflight_stop"
            rec["blockers"] = blockers
            return 1

        db = dvc.ensure_db()
        dvc.ensure_bucket()
        plan = migration_plan(db)
        rec["migration_plan"] = plan
        pending = [p for p in plan if not p["applied"]]
        health = live_health()
        ls = last_success()
        if (health.get("version") == rec["version"] and not pending and ls
                and ls.get("fingerprint") == rec["fingerprint"]):
            log("deploy", "NO-OP: ta sama wersja na żywo, brak oczekujących migracji, "
                          "ten sam fingerprint — nic do zrobienia.")
            rec["result"] = "no-op"
            return 0

        snap, err = snapshot_deployment()
        if not snap and not args.no_rollback_ok:
            log("snapshot", f"STOP przed deployem: brak ścieżki rollbacku ({err}). "
                            f"Świadoma rezygnacja: --no-rollback-ok.")
            rec["result"] = "no_rollback_path"
            return 1
        rec["snapshot"] = snap
        log("snapshot", f"cel rollbacku: deployment {snap and snap.get('deployment_id')}")

        rec["migrations_applied"] = apply_migrations(db, plan)

        dvc.APP_VERSION = rec["version"]
        dvc.deploy(db)
        log("deploy", f"PUT OK, wersja {rec['version']}")

        checks = verify_live.run_checks(BASE, rec["version"])
        for c in checks:
            log("verify", str(c))
        rec["verify"] = [{"name": c.name, "ok": c.ok, "detail": c.detail} for c in checks]
        plan_after = migration_plan(db)
        schema_ok = all(p["applied"] for p in plan_after)
        rec["verify"].append({"name": "schemat D1 po migracjach (sonda)",
                              "ok": schema_ok,
                              "detail": "komplet" if schema_ok else str(
                                  [p["name"] for p in plan_after if not p["applied"]])})
        log("verify", f"schemat D1: {'komplet' if schema_ok else 'NIEKOMPLETNY'}")

        if not all(c["ok"] for c in rec["verify"]):
            log("verify", "FAIL — automatyczny ROLLBACK")
            if snap:
                ok_rb, errs = rollback(snap)
                rec["rollback"] = {"ok": ok_rb, "errors": errs}
                time.sleep(5)
                h2 = live_health()
                rec["rollback_health"] = h2
                rec["result"] = "verify_fail_rolled_back" if (ok_rb and h2) else \
                    "verify_fail_rollback_failed"
                return 2 if rec["result"] == "verify_fail_rolled_back" else 3
            rec["result"] = "verify_fail_no_rollback"
            return 3

        health = live_health()
        json.dump({"d1": db, "health": health}, open(STATE, "w"), indent=2)
        rec["result"] = "success"
        if args.push:
            rec["git"] = git_push(rec["version"], args.run_id)
            log("git", rec["git"])
        return 0
    finally:
        rec["finished_at"] = now_iso()
        rec["duration_s"] = round(time.time() - t0, 1)
        path = write_run_record(rec)
        log("record", f"zapis przebiegu: {path} (wynik: {rec.get('result')})")
        if rec.get("result") in ("success", "no-op", "verify_fail_rolled_back"):
            append_progress(rec)
        release_lock()


def main():
    ap = argparse.ArgumentParser(description="One-click deploy STORE (axdrive).")
    ap.add_argument("--dry-run", action="store_true", help="tylko plan, bez wykonania")
    ap.add_argument("--allow-dirty", action="store_true",
                    help="dopuść niezatwierdzone zmiany w śledzonych plikach git")
    ap.add_argument("--skip-tests", action="store_true", help="pomiń suitę w pre-flight")
    ap.add_argument("--no-rollback-ok", action="store_true",
                    help="świadomie deployuj bez ścieżki rollbacku")
    ap.add_argument("--push", action="store_true",
                    help="po sukcesie: jeden commit+push na GitHub")
    args = ap.parse_args()
    args.run_id = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    return dry_run(args) if args.dry_run else real_run(args)


if __name__ == "__main__":
    sys.exit(main())
