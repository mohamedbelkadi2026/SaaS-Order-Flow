export interface ShippingFailure {
  httpStatus?: number;
  permanent?: boolean;
  error?: string;
}

/** Repeating an authorization refusal cannot repair the connection. A timeout
 * explicitly requiring parcel verification must not offer a blind resend.
 * Text matching covers jobs completed by an older backend without metadata.
 */
export function canOfferShippingRetry(failure: ShippingFailure): boolean {
  if (failure.permanent) return false;
  if ([401, 403, 422, 429].includes(failure.httpStatus ?? -1)) return false;
  const message = failure.error || '';
  if (/Imunify360|NEARYA_COOLDOWN|HTTP\s*[:·-]?\s*(?:401|403|422|429)\b/i.test(message)) return false;
  if (/vérifiez si ce colis existe|avant de réexpédier pour éviter un doublon/i.test(message)) return false;
  return true;
}
