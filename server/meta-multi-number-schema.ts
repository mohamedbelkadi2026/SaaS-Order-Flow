/** One-time, transactional migration. Existing sender IDs and histories survive. */
export const META_MULTI_NUMBER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta_whatsapp_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
DO $migration$
BEGIN
 PERFORM pg_advisory_xact_lock(72391,0);
 IF NOT EXISTS(SELECT 1 FROM meta_whatsapp_migrations WHERE version='multi_number_v1') THEN
  ALTER TABLE meta_whatsapp_connections ADD COLUMN IF NOT EXISTS is_default boolean NOT NULL DEFAULT false;
  UPDATE meta_whatsapp_connections SET is_default=true;
  ALTER TABLE meta_whatsapp_connections DROP CONSTRAINT meta_whatsapp_connections_pkey;
  ALTER TABLE meta_whatsapp_connections ADD PRIMARY KEY(store_id,phone_number_id);
  CREATE UNIQUE INDEX meta_whatsapp_one_default ON meta_whatsapp_connections(store_id) WHERE is_default;

  ALTER TABLE ai_conversations ADD COLUMN IF NOT EXISTS meta_phone_number_id text;
  ALTER TABLE ai_logs ADD COLUMN IF NOT EXISTS meta_phone_number_id text;
  UPDATE ai_conversations a SET meta_phone_number_id=c.phone_number_id FROM meta_whatsapp_connections c WHERE a.store_id=c.store_id AND a.meta_phone_number_id IS NULL;
  UPDATE ai_logs a SET meta_phone_number_id=c.phone_number_id FROM meta_whatsapp_connections c WHERE a.store_id=c.store_id AND a.meta_phone_number_id IS NULL;

  ALTER TABLE meta_whatsapp_windows ADD COLUMN phone_number_id text NOT NULL DEFAULT '';
  ALTER TABLE meta_whatsapp_threads ADD COLUMN phone_number_id text NOT NULL DEFAULT '';
  ALTER TABLE meta_whatsapp_consents ADD COLUMN phone_number_id text NOT NULL DEFAULT '';
  ALTER TABLE meta_whatsapp_messages ADD COLUMN phone_number_id text NOT NULL DEFAULT '';
  ALTER TABLE meta_whatsapp_inbox ADD COLUMN phone_number_id text NOT NULL DEFAULT '';
  ALTER TABLE meta_whatsapp_content_queue ADD COLUMN phone_number_id text NOT NULL DEFAULT '';
  ALTER TABLE meta_whatsapp_status_events ADD COLUMN phone_number_id text NOT NULL DEFAULT '';
  UPDATE meta_whatsapp_windows t SET phone_number_id=c.phone_number_id FROM meta_whatsapp_connections c WHERE t.store_id=c.store_id;
  UPDATE meta_whatsapp_threads t SET phone_number_id=c.phone_number_id FROM meta_whatsapp_connections c WHERE t.store_id=c.store_id;
  UPDATE meta_whatsapp_consents t SET phone_number_id=c.phone_number_id FROM meta_whatsapp_connections c WHERE t.store_id=c.store_id;
  UPDATE meta_whatsapp_messages t SET phone_number_id=c.phone_number_id FROM meta_whatsapp_connections c WHERE t.store_id=c.store_id;
  UPDATE meta_whatsapp_inbox t SET phone_number_id=c.phone_number_id FROM meta_whatsapp_connections c WHERE t.store_id=c.store_id;
  UPDATE meta_whatsapp_content_queue t SET phone_number_id=c.phone_number_id FROM meta_whatsapp_connections c WHERE t.store_id=c.store_id;
  UPDATE meta_whatsapp_status_events t SET phone_number_id=c.phone_number_id FROM meta_whatsapp_connections c WHERE t.store_id=c.store_id;
  ALTER TABLE meta_whatsapp_windows DROP CONSTRAINT meta_whatsapp_windows_pkey;
  ALTER TABLE meta_whatsapp_windows ADD PRIMARY KEY(store_id,phone_number_id,phone);
  ALTER TABLE meta_whatsapp_threads DROP CONSTRAINT meta_whatsapp_threads_pkey;
  ALTER TABLE meta_whatsapp_threads ADD PRIMARY KEY(store_id,phone_number_id,phone);
  ALTER TABLE meta_whatsapp_consents DROP CONSTRAINT meta_whatsapp_consents_pkey;
  ALTER TABLE meta_whatsapp_consents ADD PRIMARY KEY(store_id,phone_number_id,phone);
  DROP INDEX IF EXISTS meta_whatsapp_manual_request;
  CREATE UNIQUE INDEX meta_whatsapp_manual_request ON meta_whatsapp_messages(store_id,phone_number_id,request_key) WHERE request_key IS NOT NULL;
  INSERT INTO meta_whatsapp_migrations(version) VALUES('multi_number_v1');
 END IF;
END $migration$;
CREATE TABLE IF NOT EXISTS meta_whatsapp_magasin_senders (
 store_id integer NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
 magasin_id integer NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
 phone_number_id text NOT NULL,
 PRIMARY KEY(store_id,magasin_id),
 FOREIGN KEY(store_id,phone_number_id) REFERENCES meta_whatsapp_connections(store_id,phone_number_id)
);
CREATE INDEX IF NOT EXISTS meta_whatsapp_inbox_sender ON meta_whatsapp_inbox(store_id,phone_number_id,phone,created_at DESC);
CREATE INDEX IF NOT EXISTS meta_whatsapp_messages_sender ON meta_whatsapp_messages(store_id,phone_number_id,phone,created_at DESC);
CREATE INDEX IF NOT EXISTS ai_conversations_meta_sender ON ai_conversations(store_id,meta_phone_number_id,customer_phone,id DESC);
`;
