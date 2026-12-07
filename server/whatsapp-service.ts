import { sendMetaMessage, sendMetaFile } from "./meta-whatsapp-service";
import { metaInteractive } from "./meta-whatsapp-core";

export interface WhatsAppSendOutcome {
  manual?: boolean;
  error?: string;
  uncertain?: boolean;
}

export async function sendWhatsAppMessage(phone: string, message: string, storeId: number, outcome: WhatsAppSendOutcome = {}): Promise<boolean> {
  return sendMetaMessage(storeId, phone, { type: "text", text: { body: message } }, outcome);
}

export async function sendWhatsAppImage(phone: string, imageUrl: string, caption: string, storeId: number, outcome: WhatsAppSendOutcome = {}): Promise<boolean> {
  return sendWhatsAppFile(phone, imageUrl, "produit.jpg", caption, storeId, outcome);
}

export async function sendWhatsAppFile(phone: string, fileUrl: string, fileName: string, caption: string, storeId: number, outcome: WhatsAppSendOutcome = {}): Promise<boolean> {
  return sendMetaFile(storeId, phone, fileUrl, fileName, caption, outcome);
}

export async function sendWhatsAppButtons(
  phone: string,
  body: string,
  buttons: { id: string; text: string }[],
  storeId: number,
  header?: string,
  footer?: string,
  outcome: WhatsAppSendOutcome = {},
): Promise<boolean> {
  return sendMetaMessage(storeId, phone, metaInteractive(body, buttons, header, footer), outcome);
}
