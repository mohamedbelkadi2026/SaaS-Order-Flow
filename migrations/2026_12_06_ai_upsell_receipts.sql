ALTER TABLE ai_upsell_state ADD COLUMN IF NOT EXISTS result_order_id integer;
ALTER TABLE ai_upsell_state ADD COLUMN IF NOT EXISTS result_conversation_id integer;
