/** Validate an explicitly selected account before using any of its secrets.
 * A stale selection must fail closed rather than silently use another account.
 */
export function shippingAccountMatches(
  account: { storeId: number; carrierName: string; isActive: number | null } | null | undefined,
  storeId: number,
  provider: string,
): boolean {
  return !!account && account.storeId === storeId && account.isActive === 1 &&
    account.carrierName.trim().toLowerCase() === provider.trim().toLowerCase();
}
