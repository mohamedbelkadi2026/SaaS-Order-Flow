export interface WaselexTrackingBatchResponse {
  status: number;
  data: { orders?: Array<Record<string, any>> } | null;
}

/** A rejected first batch must not produce more requests for the same account.
 * Preserve completed reads, but never invent statuses for unread batches.
 */
export async function readWaselexTrackingBatches(
  codes: string[],
  read: (batch: string[], index: number) => Promise<WaselexTrackingBatchResponse>,
): Promise<{ orders: Array<Record<string, any>>; error?: string }> {
  const orders: Array<Record<string, any>> = [];
  for (let offset = 0; offset < codes.length; offset += 100) {
    let response: WaselexTrackingBatchResponse;
    try {
      response = await read(codes.slice(offset, offset + 100), offset / 100);
    } catch {
      return { orders, error: 'WASELEX_UNAVAILABLE' };
    }
    if (response.status === 401) return { orders, error: 'WASELEX_401' };
    if (response.status === 403) return { orders, error: 'WASELEX_FORBIDDEN' };
    if (response.status === 429) return { orders, error: 'WASELEX_RATE_LIMITED' };
    if (response.status < 200 || response.status >= 300) {
      return { orders, error: `WASELEX_HTTP_${response.status}` };
    }
    if (Array.isArray(response.data?.orders)) orders.push(...response.data.orders);
  }
  return { orders };
}
