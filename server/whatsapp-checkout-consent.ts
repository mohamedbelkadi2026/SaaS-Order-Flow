import { metaPhone } from "./meta-whatsapp-core";

/** Only accept explicit opt-ins for WhatsApp order confirmation. */
export function checkoutWhatsAppConsent(value: unknown, phone: string) {
  if (typeof value === "string") value = value.trim().toLowerCase();
  if (value !== true && value !== 1 && value !== "true" && value !== "yes" && value !== "1" && value !== "on") {
    return null;
  }
  try {
    return { phone: metaPhone(phone), recordedAt: new Date().toISOString() };
  } catch {
    return null;
  }
}

export function webhookWhatsAppConsent(payload: any, phone: string) {
  const key = "whatsapp_confirmation_opt_in";
  const meta = Array.isArray(payload?.meta_data) ? payload.meta_data.filter((field: any) => field?.key === key) : [];
  const attributes = Array.isArray(payload?.note_attributes) ? payload.note_attributes.filter((field: any) => field?.name === key) : [];
  const values = [...meta, ...attributes].map(field => field.value);
  if (Object.hasOwn(payload ?? {}, key)) values.push(payload[key]);
  if (!values.length) return null;
  const consent = values.map(value => checkoutWhatsAppConsent(value, phone));
  return consent.every(Boolean) ? consent[0] : null;
}
