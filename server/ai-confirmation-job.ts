import { db } from "./db";
import { aiSettings, orders, orderItems, aiConversations, whatsappAutoSettings } from "@shared/schema";
import { and, eq, asc, sql } from "drizzle-orm";
import { triggerAIForNewOrder } from "./ai-agent";

// Catch every intake path, including imports and orders already in Nouveaux.
// Bounded per store to respect the existing WhatsApp send queue.
export async function runAiConfirmationBatch() {
  const settings = await db.select({ storeId: aiSettings.storeId, scopeMode: aiSettings.scopeMode,
    enabledProductIds: aiSettings.enabledProductIds }).from(aiSettings).where(and(eq(aiSettings.enabled, 1),
      sql`NOT EXISTS (SELECT 1 FROM ${whatsappAutoSettings}
        WHERE ${whatsappAutoSettings.storeId} = ${aiSettings.storeId}
          AND ${whatsappAutoSettings.aiConfirmation} = false)`,
      sql`EXISTS (SELECT 1 FROM meta_whatsapp_connections c WHERE c.store_id=${aiSettings.storeId}
        AND c.active=true AND coalesce(c.ai_enabled,c.is_default)=true)`,
      sql`(trim(coalesce(${aiSettings.openrouterApiKey}, '')) <> '' OR trim(coalesce(${aiSettings.openaiApiKey}, '')) <> '')`,
    ));
  for (const setting of settings) {
    const metaSender = sql`coalesce(
      (SELECT meta_phone_number_id FROM ai_conversations WHERE store_id=orders.store_id
        AND order_id=orders.id AND meta_phone_number_id IS NOT NULL ORDER BY id DESC LIMIT 1),
      (SELECT phone_number_id FROM meta_whatsapp_magasin_senders WHERE store_id=orders.store_id AND magasin_id=orders.magasin_id),
      (SELECT phone_number_id FROM meta_whatsapp_connections WHERE store_id=orders.store_id AND is_default=true))`;
    // The old local consent check stopped before creating a Meta send attempt.
    // A later failure must go through the normal manual retry flow.
    const blockedConversationId = sql<number | null>`(
      SELECT old.id FROM ai_conversations old WHERE old.store_id=orders.store_id AND old.order_id=orders.id
        AND old.meta_phone_number_id=${metaSender} AND old.status='send_failed' AND old.last_message IS NULL
        AND regexp_replace(old.customer_phone, '[^0-9]', '', 'g') =
            regexp_replace(orders.customer_phone, '[^0-9]', '', 'g')
        AND (SELECT l.message FROM ai_logs l WHERE l.store_id=old.store_id AND l.order_id=old.order_id
          AND l.meta_phone_number_id=old.meta_phone_number_id ORDER BY l.id DESC LIMIT 1)
          ='Enregistrez l’accord du destinataire avant le premier message WhatsApp.'
      ORDER BY old.id DESC LIMIT 1
    )`;
    const candidates = await db.select({ id: orders.id, customerPhone: orders.customerPhone,
      customerName: orders.customerName, blockedConversationId: blockedConversationId.as("blocked_conversation_id") }).from(orders).where(and(
      eq(orders.storeId, setting.storeId), eq(orders.status, "nouveau"),
      sql`coalesce(${orders.customerPhone}, '') <> ''`,
      sql`EXISTS (SELECT 1 FROM meta_whatsapp_connections c
        WHERE c.store_id=${orders.storeId} AND c.phone_number_id=${metaSender}
        AND c.active=true AND coalesce(c.ai_enabled,c.is_default)=true)`,
      setting.scopeMode === "whatsapp_only" ? sql`lower(trim(coalesce(${orders.source}, ''))) = 'whatsapp'` :
        setting.scopeMode === "non_whatsapp" ? sql`lower(trim(coalesce(${orders.source}, ''))) <> 'whatsapp'` : undefined,
      setting.enabledProductIds?.length ? sql`EXISTS (
        SELECT 1 FROM ${orderItems} WHERE ${orderItems.orderId} = ${orders.id}
          AND ${orderItems.productId} IN (${sql.join(setting.enabledProductIds.map(id => sql`${id}`), sql`, `)})
      )` : undefined,
      sql`(${blockedConversationId} IS NOT NULL OR NOT EXISTS (SELECT 1 FROM ${aiConversations}
        WHERE ${aiConversations.storeId} = ${orders.storeId} AND ${aiConversations.orderId} = ${orders.id}))`,
      sql`NOT EXISTS (SELECT 1 FROM ${aiConversations} WHERE ${aiConversations.storeId} = ${orders.storeId}
        AND ${aiConversations.status} = 'active'
        AND ${aiConversations.metaPhoneNumberId} IS NOT DISTINCT FROM ${metaSender}
        AND (coalesce(${aiConversations.isNewLead}, 0) = 1 OR EXISTS (
          SELECT 1 FROM orders busy_order WHERE busy_order.id = ${aiConversations.orderId}
            AND busy_order.store_id = ${aiConversations.storeId} AND busy_order.status = 'nouveau'
        ))
        AND regexp_replace(regexp_replace(${aiConversations.customerPhone}, '[^0-9]', '', 'g'), '^0', '212') =
          regexp_replace(regexp_replace(${orders.customerPhone}, '[^0-9]', '', 'g'), '^0', '212'))`,
    )).orderBy(asc(orders.id)).limit(5);
    for (const order of candidates) {
      await triggerAIForNewOrder(setting.storeId, order.id, order.customerPhone, order.customerName, undefined, order.blockedConversationId ? { blockedConversationId: order.blockedConversationId } : false);
    }
  }
}

export function startAiConfirmationJob(intervals: NodeJS.Timeout[]) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try { await runAiConfirmationBatch(); }
    catch (err: any) { console.error("[AI confirmation] Pending-order batch failed:", err.message); }
    finally { running = false; }
  };
  intervals.push(setTimeout(() => void run(), 15_000));
  intervals.push(setInterval(() => void run(), 60_000));
}
