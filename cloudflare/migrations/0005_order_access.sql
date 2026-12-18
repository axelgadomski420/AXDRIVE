-- STORE — migracja 0005: status zamówienia dla klienta bez konta
-- (przyrost 0.7.0-store-klient).
-- Klient dostaje przy zamówieniu jednorazowy token statusu; w bazie
-- trzymamy WYŁĄCZNIE jego SHA-256 — wyciek bazy nie daje dostępu do
-- statusów zamówień. Zamówienia sprzed tej migracji mają NULL
-- (strona statusu mówi o tym wprost, bez atrapy dostępu).
ALTER TABLE orders ADD COLUMN access_token_hash TEXT;
CREATE INDEX IF NOT EXISTS idx_orders_access_token ON orders (access_token_hash);
