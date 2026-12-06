CREATE TABLE IF NOT EXISTS ai_upsell_state (
 store_id integer NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
 conversation_id integer NOT NULL REFERENCES ai_conversations(id) ON DELETE CASCADE,
 order_id integer NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
 product_id integer NOT NULL REFERENCES products(id) ON DELETE CASCADE,
 variant_id integer, pending jsonb, awaiting_variant boolean NOT NULL DEFAULT false,
 last_applied boolean NOT NULL DEFAULT false, updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(store_id,conversation_id)
);
CREATE TABLE IF NOT EXISTS meta_delivery_followup_settings (
 store_id integer NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
 phone_number_id text NOT NULL, enabled boolean NOT NULL DEFAULT false,
 enabled_at timestamptz NOT NULL DEFAULT now(), templates jsonb NOT NULL DEFAULT '{}', checked_at timestamptz,
 PRIMARY KEY(store_id,phone_number_id)
);
CREATE TABLE IF NOT EXISTS ai_delivery_followup_state (
 store_id integer NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
 order_id integer NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
 phone_number_id text NOT NULL, tracking text NOT NULL DEFAULT '', stage text NOT NULL DEFAULT '',
 driver_phone text NOT NULL DEFAULT '', updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(store_id,order_id,phone_number_id)
);
CREATE TABLE IF NOT EXISTS ai_delivery_followup_events (
 id bigserial PRIMARY KEY, store_id integer NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
 order_id integer NOT NULL REFERENCES orders(id) ON DELETE CASCADE, phone_number_id text NOT NULL,
 tracking text NOT NULL, kind text NOT NULL, driver_phone text NOT NULL DEFAULT '',
 state text NOT NULL DEFAULT 'pending', error text, message_id text, next_attempt_at timestamptz NOT NULL DEFAULT now(),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(store_id,order_id,phone_number_id,tracking,kind,driver_phone)
);
CREATE INDEX IF NOT EXISTS ai_delivery_followup_pending ON ai_delivery_followup_events(next_attempt_at) WHERE state='pending';

CREATE INDEX IF NOT EXISTS ai_delivery_followup_channel ON ai_delivery_followup_events(store_id,phone_number_id,state);
CREATE INDEX IF NOT EXISTS ai_delivery_followup_errors ON ai_delivery_followup_events(store_id,phone_number_id,updated_at DESC) WHERE error IS NOT NULL;
