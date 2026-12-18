-- STORE — schemat D1, migracja 0003 (przyrost bezpieczeństwa 2026-12-18).
-- Rejestr zdarzeń bezpieczeństwa: odrzucone próby tokenu admina,
-- przekroczenia limitów prób. Bez danych zamówień, bez sekretów, bez IP.

CREATE TABLE IF NOT EXISTS security_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  path TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_security_events_created ON security_events (created_at);
