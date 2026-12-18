-- STORE — schemat D1, migracja 0004 (przyrost produkcyjny 2026-12-18).
-- Płatności Stripe Checkout: status płatności żyje OBOK statusu
-- realizacji; zamówienie aktywuje się do kolejki Auto Partner dopiero
-- po zweryfikowanym webhooku Stripe (checkout.session.completed).
-- Zamówienia sprzed przyrostu i przy nieskonfigurowanym Stripe mają
-- payment_status = 'nie_dotyczy' (przyjęte lokalnie, bez płatności online).

ALTER TABLE orders ADD COLUMN payment_status TEXT NOT NULL DEFAULT 'nie_dotyczy';
ALTER TABLE orders ADD COLUMN stripe_session_id TEXT;
CREATE INDEX IF NOT EXISTS idx_orders_stripe_session ON orders (stripe_session_id);
