#!/usr/bin/env python3
"""Deploy AxDrive na Cloudflare drogą konektora Muse (bez tokenu wranglera).

Wzorzec: scripts/ship_core.py z repo CORE (udowodniony 2026-12-15/16).
Kroki: 1) znajdź/utwórz D1 `axdrive`, 2) utwórz R2 `axdrive-files`,
3) migracja 0001, 4) stage bundla w deploy_chunks, 5) PUT skryptu
`axdrive` z bindingami, 6) włącz subdomenę workers.dev, 7) weryfikacja.
"""
import base64
import json
import os
import subprocess
import sys
import time

ACCOUNT = "905d45c83393e29b74162929307dcee7"
SCRIPT = "axdrive"
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
BUNDLE = os.path.join(ROOT, "src", "worker.js")
MIGRATIONS_DIR = os.path.join(ROOT, "migrations")
APP_VERSION = "0.6.0-store-produkcja"
STATE = os.path.join(ROOT, "deploy-state.json")
CHUNK = 110_000


def log(stage, msg):
    print(f"[{stage}] {msg}", flush=True)


def cf_execute(code, timeout=600):
    args = json.dumps({"code": code, "account_id": ACCOUNT})
    r = subprocess.run(
        ["/opt/hatch/bin/cloudflare", "execute", "--arguments-json", args],
        capture_output=True, text=True, timeout=timeout)
    out = r.stdout or r.stderr or ""
    if '"isError":true' in out or "Error:" in out[:200]:
        raise RuntimeError(f"cloudflare execute failed: {out[:600]}")
    inner = json.loads(out)
    return json.loads(inner["content"][0]["text"])


def req(method, path, body=None):
    body_js = f", body: {json.dumps(body)}" if body is not None else ""
    return cf_execute(f"""async () => {{
      const r = await cloudflare.request({{ method: "{method}", path: `{path}`{body_js} }});
      return {{ success: r.success, errors: r.errors, result: r.result }};
    }}""")


def ensure_db():
    res = req("GET", f"/accounts/{ACCOUNT}/d1/database?per_page=100")
    for db in (res.get("result") or []):
        if db.get("name") == "axdrive":
            log("d1", f"istnieje: {db['uuid']}")
            return db["uuid"]
    res = req("POST", f"/accounts/{ACCOUNT}/d1/database", {"name": "axdrive"})
    if not res.get("success"):
        raise RuntimeError(f"D1 create failed: {res}")
    uuid = res["result"]["uuid"]
    log("d1", f"utworzona: {uuid}")
    return uuid


def ensure_bucket():
    try:
        res = req("POST", f"/accounts/{ACCOUNT}/r2/buckets", {"name": "axdrive-files"})
        log("r2", f"create: success={res.get('success')} errors={res.get('errors')}")
    except RuntimeError as e:
        if "10004" in str(e) or "already exists" in str(e):
            log("r2", "bucket już istnieje (10004) — OK")
        else:
            raise


def d1_query(db, sql, params=None):
    body = {"sql": sql}
    if params is not None:
        body["params"] = params
    return req("POST", f"/accounts/{ACCOUNT}/d1/database/{db}/query", body)


def migrate(db):
    total = 0
    for name in sorted(os.listdir(MIGRATIONS_DIR)):
        if not name.endswith(".sql"):
            continue
        raw = open(os.path.join(MIGRATIONS_DIR, name)).read()
        sql = "\n".join(l for l in raw.splitlines() if not l.strip().startswith("--"))
        stmts = [s.strip() for s in sql.split(";") if s.strip()]
        for st2 in stmts:
            res = d1_query(db, st2)
            if not res.get("success"):
                # ALTER TABLE ... ADD COLUMN na już wdrożonej migracji 0002
                # zwróci "duplicate column" przy ponownym deployu — pomijamy
                # wyłącznie ten znany przypadek, reszta błędów jest twarda.
                err_txt = json.dumps(res.get("errors") or [])
                if "duplicate column" in err_txt:
                    continue
                raise RuntimeError(f"migration {name} failed: {res} :: {st2[:120]}")
            total += 1
        log("d1", f"migracja {name} OK")
    log("d1", f"migracje OK ({total} poleceń)")


def deploy(db):
    data = open(BUNDLE, "rb").read()
    b64 = base64.b64encode(data).decode()
    chunks = [b64[i:i + CHUNK] for i in range(0, len(b64), CHUNK)]
    d1_query(db, "CREATE TABLE IF NOT EXISTS deploy_chunks (idx INTEGER PRIMARY KEY, data TEXT NOT NULL)")
    d1_query(db, "DELETE FROM deploy_chunks")
    for i, ch in enumerate(chunks):
        res = d1_query(db, "INSERT INTO deploy_chunks (idx, data) VALUES (?, ?)", [i, ch])
        if not res.get("success"):
            raise RuntimeError(f"stage chunk {i} failed: {res}")
    log("deploy", f"staged {len(chunks)} chunk(s), {len(data)} B")
    bindings = [
        {"type": "d1", "name": "DB", "database_id": db},
        {"type": "r2_bucket", "name": "FILES", "bucket_name": "axdrive-files"},
        {"type": "plain_text", "name": "APP_VERSION", "text": APP_VERSION},
    ]
    assemble = f"""async () => {{
      const q = async (sql) => (await cloudflare.request({{ method: "POST", path: `/accounts/${{accountId}}/d1/database/{db}/query`, body: {{ sql }} }}));
      const rows = (await q("SELECT idx, data FROM deploy_chunks ORDER BY idx")).result[0].results;
      const b64 = rows.map(r => r.data).join("");
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const metadata = {{ main_module: "worker.js", bindings: {json.dumps(bindings)}, compatibility_date: "2025-01-01" }};
      const fd = new FormData();
      fd.append("metadata", new Blob([JSON.stringify(metadata)], {{ type: "application/json" }}));
      fd.append("worker.js", new Blob([bytes], {{ type: "application/javascript+module" }}), "worker.js");
      const r = await cloudflare.request({{ method: "PUT", path: `/accounts/${{accountId}}/workers/scripts/{SCRIPT}`, body: fd }});
      await q("DROP TABLE IF EXISTS deploy_chunks");
      return {{ success: r.success, errors: r.errors, etag: r.result && r.result.etag }};
    }}"""
    res = cf_execute(assemble)
    if not res.get("success"):
        raise RuntimeError(f"assemble PUT failed: {res}")
    log("deploy", f"PUT OK etag={res.get('etag')}")
    sub = req("POST", f"/accounts/{ACCOUNT}/workers/scripts/{SCRIPT}/subdomain", {"enabled": True})
    log("deploy", f"subdomain: {sub}")


def verify():
    url = "https://axdrive.axelgadomski.workers.dev/healthz"
    for attempt in range(6):
        r = subprocess.run(["curl", "-s", "-m", "20", "-w", "\n%{http_code}",
                            "-H", "User-Agent: Mozilla/5.0 (X11; Linux x86_64) axdrive-deploy/1.0", url],
                           capture_output=True, text=True)
        body, _, code = r.stdout.rpartition("\n")
        log("verify", f"próba {attempt + 1}: HTTP {code} {body[:200]}")
        if code == "200":
            return json.loads(body)
        time.sleep(10)
    raise RuntimeError("weryfikacja na żywo nieudana")


def main():
    db = ensure_db()
    ensure_bucket()
    migrate(db)
    deploy(db)
    health = verify()
    json.dump({"d1": db, "health": health}, open(STATE, "w"), indent=2)
    log("done", f"AxDrive na żywo: {health}")


if __name__ == "__main__":
    main()
