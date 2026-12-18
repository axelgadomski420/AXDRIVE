#!/usr/bin/env python3
"""Weryfikacja na żywo STORE (axdrive) po deployu — odpowiednik verify_live z LENS.

Sprawdza wyłącznie z zewnątrz, po HTTP, bez sekretów:
  1. /healthz           → 200, ok=true, app='store', wersja == oczekiwana (gdy podana)
  2. /                  → 200, marka STORE na stronie, komplet nagłówków bezpieczeństwa
  3. /api/products      → 200, koperta JSON {success:true, data:[...]} (katalog może być pusty)
  4. /api/admin/status  → błędny token odrzucony: 401 (albo 503, gdy ADMIN_TOKEN
                          nieskonfigurowany — panel i tak nikogo nie wpuszcza)

Użycie samodzielne:
  python3 verify_live.py [--base https://axdrive.axelgadomski.workers.dev]
                         [--expect-version 0.6.0-store-produkcja]
Kod wyjścia: 0 = wszystko PASS, 1 = co najmniej jeden FAIL.
Importowane także przez deploy_one_click.py (run_checks).
"""
import argparse
import json
import os
import subprocess
import sys

DEFAULT_BASE = "https://axdrive.axelgadomski.workers.dev"
UA = "Mozilla/5.0 (X11; Linux x86_64) axdrive-verify/1.0"

SECURITY_HEADERS = [
    "content-security-policy",
    "strict-transport-security",
    "x-content-type-options",
    "x-frame-options",
    "referrer-policy",
    "permissions-policy",
]


def fetch(url, headers=None, timeout=25):
    """Zwraca (status:int, headers:dict[str,str] lower-case, body:str).

    Nagłówki i ciało idą do osobnych plików tymczasowych, a status bierzemy
    z %{http_code} — odporne na blok proxy „Connection Established", który
    potrafi poprzedzać prawdziwą odpowiedź w nagłówkach curl -D -.
    """
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        hf, bf = os.path.join(td, "h"), os.path.join(td, "b")
        args = ["curl", "-s", "-m", str(timeout), "-D", hf, "-o", bf,
                "-w", "%{http_code}", "-H", f"User-Agent: {UA}"]
        for k, v in (headers or {}).items():
            args += ["-H", f"{k}: {v}"]
        args.append(url)
        r = subprocess.run(args, capture_output=True, text=True, timeout=timeout + 10)
        try:
            status = int((r.stdout or "0").strip() or 0)
        except ValueError:
            status = 0
        raw_h = open(hf, encoding="utf-8", errors="replace").read() if os.path.exists(hf) else ""
        body = open(bf, encoding="utf-8", errors="replace").read() if os.path.exists(bf) else ""
    hdrs = {}
    blocks = [b for b in raw_h.replace("\r\n", "\n").split("\n\n") if b.startswith("HTTP/")]
    if blocks:
        for line in blocks[-1].split("\n")[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                hdrs[k.strip().lower()] = v.strip()
    return status, hdrs, body


class Check:
    def __init__(self, name, ok, detail=""):
        self.name, self.ok, self.detail = name, ok, detail

    def __repr__(self):
        return f"{'PASS' if self.ok else 'FAIL'}  {self.name}  {self.detail}".rstrip()


def run_checks(base=DEFAULT_BASE, expect_version=None):
    base = base.rstrip("/")
    checks = []

    # 1. healthz
    try:
        st, _, body = fetch(f"{base}/healthz")
        data = json.loads(body) if st == 200 else {}
        ok = st == 200 and data.get("ok") is True and data.get("app") == "store"
        detail = f"HTTP {st}, app={data.get('app')!r}, version={data.get('version')!r}"
        if ok and expect_version and data.get("version") != expect_version:
            ok = False
            detail += f" — OCZEKIWANO wersji {expect_version!r}"
        checks.append(Check("healthz: 200, ok, app=store, wersja", ok, detail))
    except Exception as e:
        checks.append(Check("healthz: 200, ok, app=store, wersja", False, f"wyjątek: {e}"))

    # 2. strona główna + nagłówki bezpieczeństwa
    try:
        st, hdrs, body = fetch(f"{base}/")
        missing = [h for h in SECURITY_HEADERS if h not in hdrs]
        checks.append(Check("strona główna: 200 + marka STORE", st == 200 and "STORE" in body,
                            f"HTTP {st}, marka={'jest' if 'STORE' in body else 'BRAK'}"))
        checks.append(Check("nagłówki bezpieczeństwa (komplet 6)", not missing,
                            "brakuje: " + ", ".join(missing) if missing else "wszystkie obecne"))
    except Exception as e:
        checks.append(Check("strona główna: 200 + marka STORE", False, f"wyjątek: {e}"))
        checks.append(Check("nagłówki bezpieczeństwa (komplet 6)", False, f"wyjątek: {e}"))

    # 3. katalog
    try:
        st, _, body = fetch(f"{base}/api/products")
        data = json.loads(body) if st == 200 else {}
        items = (data.get("data") or {}).get("products")
        ok = st == 200 and data.get("success") is True and isinstance(items, list)
        checks.append(Check("katalog /api/products: koperta i lista", ok,
                            f"HTTP {st}, produktów={len(items) if isinstance(items, list) else '—'}"))
    except Exception as e:
        checks.append(Check("katalog /api/products: koperta i lista", False, f"wyjątek: {e}"))

    # 4. panel admina odrzuca błędny token (celowo zły token, nie sekret)
    try:
        st, _, body = fetch(f"{base}/api/admin/status",
                            headers={"x-admin-token": "verify-live-celowo-bledny-token"})
        ok = st in (401, 503)
        note = {401: "401 — token odrzucony", 503: "503 — ADMIN_TOKEN nieskonfigurowany, panel zamknięty"}.get(st, f"HTTP {st}")
        checks.append(Check("panel admina: błędny token odrzucony", ok, note))
    except Exception as e:
        checks.append(Check("panel admina: błędny token odrzucony", False, f"wyjątek: {e}"))

    return checks


def main():
    ap = argparse.ArgumentParser(description="Weryfikacja na żywo STORE po deployu.")
    ap.add_argument("--base", default=DEFAULT_BASE)
    ap.add_argument("--expect-version", default=None)
    a = ap.parse_args()
    checks = run_checks(a.base, a.expect_version)
    for c in checks:
        print(c)
    failed = [c for c in checks if not c.ok]
    print(f"\nWYNIK: {len(checks) - len(failed)}/{len(checks)} PASS")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
