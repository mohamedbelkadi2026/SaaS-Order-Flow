import { pool } from './db';
import { currentMetaSender, withMetaSender } from './meta-sender-context';

/** Sticky conversation sender wins over a changed magasin/default preference. */
export async function senderForOrder(storeId: number, orderId: number): Promise<string | undefined> {
  const result = await pool.query(`SELECT coalesce(
    (SELECT meta_phone_number_id FROM ai_conversations WHERE store_id=$1 AND order_id=$2 AND meta_phone_number_id IS NOT NULL ORDER BY id DESC LIMIT 1),
    (SELECT phone_number_id FROM meta_whatsapp_magasin_senders WHERE store_id=$1 AND magasin_id=o.magasin_id),
    (SELECT phone_number_id FROM meta_whatsapp_connections WHERE store_id=$1 AND is_default)
  ) AS phone_number_id FROM orders o WHERE o.store_id=$1 AND o.id=$2`, [storeId,orderId]);
  return result.rows[0]?.phone_number_id || undefined;
}

export async function withOrderMetaSender<T>(storeId: number, orderId: number, run: () => Promise<T>): Promise<T> {
  const existing = currentMetaSender(storeId);
  if (existing) return run();
  const phoneId = await senderForOrder(storeId,orderId);
  return phoneId ? withMetaSender(storeId,phoneId,run) : run();
}
