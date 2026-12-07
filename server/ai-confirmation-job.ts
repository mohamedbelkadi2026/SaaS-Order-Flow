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
      sql`(EXISTS (SELECT 1 FROM meta_whatsapp_connections m WHERE m.store_id=${aiSettings.storeId} AND m.active=true) OR
        (NOT EXISTS (SELECT 1 FROM meta_whatsapp_connections m WHERE m.store_id=${aiSettings.storeId} AND m.is_default=true) AND
         trim(coalesce(${aiSettings.greenApiInstanceId}, '')) <> '' AND trim(coalesce(${aiSettings.greenApiApiToken}, '')) <> ''))`,
      sql`(trim(coalesce(${aiSettings.openrouterApiKey}, '')) <> '' OR trim(coalesce(${aiSettings.openaiApiKey}, '')) <> '')`,
    ));
  for (const setting of settings) {
    const metaSender = sql`coalesce(
      (SELECT phone_number_id FROM meta_whatsapp_magasin_senders WHERE store_id=${orders.storeId} AND magasin_id=${orders.magasinId}),
      (SELECT phone_number_id FROM meta_whatsapp_connections WHERE store_id=${orders.storeId} AND is_default=true))`;
    const candidates = await db.select({ id: orders.id, customerPhone: orders.customerPhone,
      customerName: orders.customerName }).from(orders).where(and(
      eq(orders.storeId, setting.storeId), eq(orders.status, "nouveau"),
      sql`coalesce(${orders.customerPhone}, '') <> ''`,
      sql`(${metaSender} IS NULL OR EXISTS (SELECT 1 FROM meta_whatsapp_connections c
        WHERE c.store_id=${orders.storeId} AND c.phone_number_id=${metaSender}
        AND c.active=true AND coalesce(c.ai_enabled,c.is_default)=true))`,
      setting.scopeMode === "whatsapp_only" ? sql`lower(trim(coalesce(${orders.source}, ''))) = 'whatsapp'` :
        setting.scopeMode === "non_whatsapp" ? sql`lower(trim(coalesce(${orders.source}, ''))) <> 'whatsapp'` : undefined,
      setting.enabledProductIds?.length ? sql`EXISTS (
        SELECT 1 FROM ${orderItems} WHERE ${orderItems.orderId} = ${orders.id}
          AND ${orderItems.productId} IN (${sql.join(setting.enabledProductIds.map(id => sql`${id}`), sql`, `)})
      )` : undefined,
      sql`NOT EXISTS (SELECT 1 FROM ${aiConversations} WHERE ${aiConversations.storeId} = ${orders.storeId}
        AND ${aiConversations.orderId} = ${orders.id})`,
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
      await triggerAIForNewOrder(setting.storeId, order.id, order.customerPhone, order.customerName);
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
