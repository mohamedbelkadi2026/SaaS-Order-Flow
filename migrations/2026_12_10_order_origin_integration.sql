-- Preserve the exact storefront connection for future customer messages.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS integration_id integer;
