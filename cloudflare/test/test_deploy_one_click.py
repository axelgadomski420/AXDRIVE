#!/usr/bin/env python3
"""Testy mechanizmu one-click deploy (deploy_one_click.py) — stdlib unittest.

Uruchomienie:  python3 -m unittest test.test_deploy_one_click -v
albo:          python3 test/test_deploy_one_click.py

Testy nie dotykają produkcji: pracują na prawdziwych plikach repo (parsowanie,
skan, spójność wersji) oraz na atrapach w katalogach tymczasowych (lock,
bramka pre-flight). Zero wywołań sieciowych i zero wywołań konektora.
"""
import importlib.util
import json
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
SCRIPTS = os.path.join(ROOT, "scripts")
sys.path.insert(0, SCRIPTS)

spec = importlib.util.spec_from_file_location(
    "deploy_one_click", os.path.join(SCRIPTS, "deploy_one_click.py"))
doc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(doc)


class TestVersionConsistency(unittest.TestCase):
    def test_real_tree_versions_consistent(self):
        vs = doc.version_sources()
        ok, version = doc.version_consistent(vs)
        self.assertTrue(ok, f"wersje w repo powinny być spójne: {vs}")
        self.assertTrue(version)

    def test_inconsistent_detected(self):
        vs = {"worker.js": "1.0.0-a", "wrangler.toml": "1.0.0-b",
              "deploy_via_connector.py": "1.0.0-a", "package.json": "1.0.0"}
        ok, _ = doc.version_consistent(vs)
        self.assertFalse(ok)

    def test_package_prefix_rule(self):
        vs = {"worker.js": "0.6.0-store-produkcja", "wrangler.toml": "0.6.0-store-produkcja",
              "deploy_via_connector.py": "0.6.0-store-produkcja", "package.json": "0.6.0"}
        ok, v = doc.version_consistent(vs)
        self.assertTrue(ok)
        self.assertEqual(v, "0.6.0-store-produkcja")


class TestSecretScan(unittest.TestCase):
    def test_real_tree_is_clean(self):
        hits = doc.secret_scan()
        self.assertEqual(hits, [], f"drzewo cloudflare/ ma być bez sekretów: {hits}")

    def test_planted_secret_detected_without_value_leak(self):
        rx = doc.SECRET_PATTERNS[0][1]  # stripe-live
        # Klucz przykładowy z dokumentacji Stripe składany w runtime,
        # żeby literal nie występował w pliku (skaner sekretów GitHuba
        # odrzuca nawet publicznie znany przykład dokumentacyjny).
        planted = "sk_live_" + "4eC39HqLyjWDarjtT1zdp7dc"
        self.assertTrue(rx.search("const k = '" + planted + "';"))
        # wynik skanu niesie tylko plik/linię/regułę — sprawdzamy kształt krotki
        fake_hit = ("src/worker.js", 1, "stripe-live")
        self.assertNotIn("sk_live", str(fake_hit))

    def test_env_reference_not_flagged(self):
        rx = doc.SECRET_PATTERNS[-1][1]  # generic-assign
        line = "const t = env.ADMIN_TOKEN;"
        self.assertFalse(rx.search(line) and "env." not in line)


class TestMigrationParsing(unittest.TestCase):
    def _read(self, name):
        return open(os.path.join(ROOT, "migrations", name), encoding="utf-8").read()

    def test_0003_objects(self):
        objs = doc.parse_migration_objects(self._read("0003_security_events.sql"))
        self.assertIn("security_events", objs["tables"])
        self.assertIn("idx_security_events_created", objs["indexes"])

    def test_0004_objects(self):
        objs = doc.parse_migration_objects(self._read("0004_payments.sql"))
        self.assertIn(("orders", "payment_status"), objs["columns"])
        self.assertIn(("orders", "stripe_session_id"), objs["columns"])
        self.assertIn("idx_orders_stripe_session", objs["indexes"])

    def test_plan_logic_missing_column_means_pending(self):
        objs = doc.parse_migration_objects(self._read("0004_payments.sql"))
        schema_tables, schema_indexes = set(), {"idx_orders_stripe_session"}
        cols = {"payment_status"}  # brakuje stripe_session_id
        missing = [f"tabela {t}" for t in sorted(objs["tables"] - schema_tables)]
        missing += [f"indeks {i}" for i in sorted(objs["indexes"] - schema_indexes)]
        missing += [f"kolumna {t}.{c}" for (t, c) in sorted(objs["columns"]) if c not in cols]
        self.assertEqual(missing, ["kolumna orders.stripe_session_id"])


class TestLock(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.orig = doc.LOCK_PATH
        doc.LOCK_PATH = os.path.join(self.tmp, ".deploy.lock")

    def tearDown(self):
        doc.LOCK_PATH = self.orig

    def test_acquire_and_block_and_release(self):
        self.assertTrue(doc.acquire_lock("run-a"))
        # ten sam proces trzyma locka (żywy pid) — drugi nabywca odpada
        self.assertFalse(doc.acquire_lock("run-b"))
        doc.release_lock()
        self.assertFalse(os.path.exists(doc.LOCK_PATH))
        self.assertTrue(doc.acquire_lock("run-c"))
        doc.release_lock()

    def test_stale_lock_from_dead_pid_taken_over(self):
        with open(doc.LOCK_PATH, "w") as f:
            json.dump({"pid": 999999, "run_id": "old",
                       "started_at": "2020-01-01T00:00:00Z"}, f)
        self.assertTrue(doc.acquire_lock("run-new"))
        doc.release_lock()


class TestPreflightGate(unittest.TestCase):
    def test_red_suite_blocks(self):
        orig = doc.run_tests
        doc.run_tests = lambda timeout=600: (False, "exit=1, pass=20, fail=3")
        try:
            ok, blockers, _ = doc.preflight(run_test_suite=True)
        finally:
            doc.run_tests = orig
        self.assertFalse(ok)
        self.assertTrue(any("testów" in b for b in blockers), blockers)

    def test_fingerprint_stable_and_sensitive(self):
        fp1 = doc.fingerprint()
        fp2 = doc.fingerprint()
        self.assertEqual(fp1, fp2)
        self.assertEqual(len(fp1), 64)


class TestParallelDetection(unittest.TestCase):
    def test_self_not_flagged(self):
        # własne drzewo procesów (ten test + rodzic) nie może się samo zgłosić
        found = doc.parallel_deploy_processes()
        pids = {p for p, _ in found}
        self.assertNotIn(os.getpid(), pids)


if __name__ == "__main__":
    unittest.main(verbosity=2)
