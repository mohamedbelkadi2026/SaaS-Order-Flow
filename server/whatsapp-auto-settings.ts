import { eq } from "drizzle-orm";
import { aiSettings, whatsappAutoSettings } from "@shared/schema";
import { db } from "./db";

type WhatsAppAutoSettings = {
  aiConfirmation: boolean;
  recoveryMessages: boolean;
  marketingAuto: boolean;
};

export async function getWaAutoSettings(storeId: number): Promise<WhatsAppAutoSettings> {
  const [saved] = await db.select().from(whatsappAutoSettings)
    .where(eq(whatsappAutoSettings.storeId, storeId));
  // The pending-order worker already used the main IA switch before preferences
  // were stored. Preserve that behavior until the merchant saves a choice.
  const aiConfirmation = saved?.aiConfirmation ?? ((
    await db.select({ enabled: aiSettings.enabled }).from(aiSettings)
      .where(eq(aiSettings.storeId, storeId))
  )[0]?.enabled === 1);
  return {
    aiConfirmation,
    recoveryMessages: saved?.recoveryMessages ?? false,
    marketingAuto: saved?.marketingAuto ?? false,
  };
}

export async function saveWaAutoSettings(storeId: number, changes: Partial<WhatsAppAutoSettings>) {
  if (Object.keys(changes).length) {
    await db.insert(whatsappAutoSettings).values({ storeId, ...changes })
      .onConflictDoUpdate({ target: whatsappAutoSettings.storeId, set: changes });
  }
  return getWaAutoSettings(storeId);
}
