-- Częstuj (technicznie axdrive) — migracja 0002: moduł magazynu v1
-- wg docs/PROGRAM-MAGAZYNOWY-analiza.md.
-- Warstwa A: lustro stanów Auto Partner (migawka feedu + rezerwacje).
-- Warstwa B/C: stan własny (strefa zwrotów / magazyn) z dokumentów.
-- Fundament: księga zdarzeń append-only; stan = suma zdarzeń
-- (stock_levels to materializacja; przy rozjechaniu wygrywa księga).

-- Ustawienia magazynu (rozszerzenie istniejącej tabeli settings).
ALTER TABLE settings ADD COLUMN safety_buffer INTEGER NOT NULL DEFAULT 2;
ALTER TABLE settings ADD COLUMN reservation_ttl_hours INTEGER NOT NULL DEFAULT 24;
ALTER TABLE settings ADD COLUMN feed_stale_hours INTEGER NOT NULL DEFAULT 24;
ALTER TABLE settings ADD COLUMN sell_own_first INTEGER NOT NULL DEFAULT 1;

-- Czas migawki feedu przy produkcie (lustro AP).
ALTER TABLE products ADD COLUMN feed_imported_at TEXT;

-- Raport uzgodnienia po imporcie (JSON) przy imporcie feedu.
ALTER TABLE feed_imports ADD COLUMN details TEXT;

-- Księga zdarzeń stanów — append-only, zdarzeń się nie edytuje ani
-- nie kasuje; błąd prostuje zdarzenie przeciwne.
CREATE TABLE IF NOT EXISTS stock_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL DEFAULT (datetime('now')),
  type TEXT NOT NULL,
  ap_code TEXT,
  source TEXT NOT NULL DEFAULT 'AP',
  location TEXT NOT NULL DEFAULT '',
  qty_delta INTEGER NOT NULL DEFAULT 0,
  ref_type TEXT NOT NULL DEFAULT '',
  ref_id TEXT NOT NULL DEFAULT '',
  author TEXT NOT NULL DEFAULT 'system',
  reason TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_stock_events_code_ts ON stock_events (ap_code, ts);
CREATE INDEX IF NOT EXISTS idx_stock_events_ref ON stock_events (ref_type, ref_id);

-- Materializacja stanów bieżących.
CREATE TABLE IF NOT EXISTS stock_levels (
  ap_code TEXT NOT NULL,
  source TEXT NOT NULL,
  location TEXT NOT NULL DEFAULT '',
  qty INTEGER NOT NULL DEFAULT 0,
  reserved INTEGER NOT NULL DEFAULT 0,
  feed_imported_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (ap_code, source, location)
);

-- Rezerwacje miękkie pod zamówienia (TTL) — obrona przed oversellingiem.
CREATE TABLE IF NOT EXISTS reservations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders (id),
  ap_code TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'AP',
  qty INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'aktywna',
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_reservations_order ON reservations (order_id);
CREATE INDEX IF NOT EXISTS idx_reservations_active ON reservations (status, expires_at);

-- Zwroty i reklamacje: zgłoszenia klientów.
CREATE TABLE IF NOT EXISTS returns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL DEFAULT 'zwrot',
  order_id INTEGER NOT NULL REFERENCES orders (id),
  buyer_name TEXT NOT NULL DEFAULT '',
  buyer_email TEXT NOT NULL,
  reason TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'zgloszony',
  tracking_no TEXT NOT NULL DEFAULT '',
  due_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  received_at TEXT
);
CREATE TABLE IF NOT EXISTS return_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  return_id INTEGER NOT NULL REFERENCES returns (id),
  ap_code TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  qty INTEGER NOT NULL,
  condition TEXT,
  decision TEXT,
  doc_id INTEGER
);
CREATE INDEX IF NOT EXISTS idx_return_items_return ON return_items (return_id);

-- Dokumenty magazynowe: PZ-ZWROT, PZ, WZ, RW (nieedytowalne po
-- zatwierdzeniu; korekta = dokument stornujący).
CREATE TABLE IF NOT EXISTS warehouse_docs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL,
  basis TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'zatwierdzony',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS warehouse_doc_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id INTEGER NOT NULL REFERENCES warehouse_docs (id),
  ap_code TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  qty INTEGER NOT NULL,
  location TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_warehouse_doc_items_doc ON warehouse_doc_items (doc_id);

-- Kolejka wychodząca zdarzeń-dowodów do systemów ekosystemu
-- (SALDO: dokumenty finansowe; CORE: odczyt/raporty). Bez klucza
-- aplikacji zdarzenia czekają ze statusem queued_unconfigured —
-- nic nie jest wysyłane ani udawane.
CREATE TABLE IF NOT EXISTS outbox_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued_unconfigured',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_outbox_target_status ON outbox_events (target, status);
