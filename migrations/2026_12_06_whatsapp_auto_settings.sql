CREATE TABLE IF NOT EXISTS whatsapp_auto_settings (
  store_id integer PRIMARY KEY REFERENCES stores(id) ON DELETE CASCADE,
  ai_confirmation boolean,
  recovery_messages boolean NOT NULL DEFAULT false,
  marketing_auto boolean NOT NULL DEFAULT false
);
