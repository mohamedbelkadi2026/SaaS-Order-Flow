CREATE TABLE IF NOT EXISTS ai_product_welcome_media (
 store_id integer NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
 conversation_id integer NOT NULL REFERENCES ai_conversations(id) ON DELETE CASCADE,
 order_id integer NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
 product_id integer NOT NULL REFERENCES products(id) ON DELETE CASCADE,
 phone_number_id text NOT NULL DEFAULT '',kind text NOT NULL,asset_key text NOT NULL,
 state text NOT NULL,error text,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(store_id,conversation_id,product_id,phone_number_id,kind,asset_key)
);
