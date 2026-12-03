import { verifiedOzonParcel } from "../../../shared/ozon-shipping";

interface OzonReferenceInput {
  orderId: number;
  orderNumber: string;
  customerName: string;
  phone: string;
  address: string;
  totalPrice: number;
}

export class OzonReferenceVerificationError extends Error {}

export function ozonTrackingReferences(input: Pick<OzonReferenceInput, "orderId" | "orderNumber">) {
  const legacy = input.orderNumber ? `TG-${input.orderNumber}` : null;
  // Keep the immutable YouCan UUID in our database. Only the Ozon barcode
  // changes, using the globally unique database ID rather than a truncated
  // UUID or the shop's non-unique order counter.
  const longYouCan = /^YC-\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.orderNumber);
  const requested = longYouCan && Number.isSafeInteger(input.orderId) && input.orderId > 0
    ? `TG-YCU-${input.orderId}` : legacy;
  return { legacy, requested };
}

export async function prepareOzonTrackingReference(
  input: OzonReferenceInput,
  lookup: (tracking: string) => Promise<{ status: number; data: any }>,
): Promise<{ tracking: string | null; existing: boolean }> {
  const { legacy, requested } = ozonTrackingReferences(input);
  if (!legacy || requested === legacy) return { tracking: requested, existing: false };

  // An earlier send may have succeeded before a timeout or a failed DB write.
  // Check the old reference before changing it; never create a replacement
  // merely because a lookup failed, was denied or returned unfamiliar data.
  // Also recognize the first compact format during a rolling deployment.
  // An in-flight request from the previous release must never become a second parcel.
  for (const previous of [legacy, `TG-YC-${input.orderId}`]) {
    const response = await lookup(previous);
    if (response.status === 200 && verifiedOzonParcel(response.data, previous, input)) {
      return { tracking: previous, existing: true };
    }
    const data = response.data;
    const parcel = data?.["PARCEL-INFO"];
    const explicitlyMissing = response.status === 200 &&
      data?.CHECK_API?.RESULT === "SUCCESS" &&
      parcel?.CUSTOMER?.RESULT === "SUCCESS" &&
      parcel?.RESULT === "ERROR" &&
      parcel?.MESSAGE === "Invalid Tracking Number" && !parcel?.INFOS;
    if (!explicitlyMissing) {
      throw new OzonReferenceVerificationError(`Ozon Express: impossible de vérifier l'ancien suivi (${previous}). Aucun nouveau colis envoyé. Vérifiez le colis dans le portail Ozon avant de réessayer.`);
    }
  }
  return { tracking: requested, existing: false };
}
