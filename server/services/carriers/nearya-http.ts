import axios, { type AxiosAdapter } from 'axios';
import { createNearyaRelayAgent, nearyaRelayConfig } from './nearya-relay-agent';
import { isNearyaNetworkError, nearyaRetryAfterMs, NearyaTrafficGate } from './nearya-traffic';

// One provider-local queue prevents bulk shipping and tracking from producing
// bursts together. Other carriers keep their own clients and are never queued.
// Credentials, payloads, TLS and request timeouts stay at existing call sites.
export function createNearyaHttpClient(options: { adapter?: AxiosAdapter; gate?: NearyaTrafficGate } = {}) {
  const client = axios.create();
  const relay = nearyaRelayConfig();
  if (relay) client.defaults.httpsAgent = createNearyaRelayAgent(relay);
  const adapter = options.adapter ?? axios.getAdapter(client.defaults.adapter!);
  const gate = options.gate ?? new NearyaTrafficGate();
  client.defaults.adapter = config => gate.run(async () => {
    try {
      const response = await adapter(config);
      if (response.status === 429) {
        gate.pause(nearyaRetryAfterMs(response.headers?.['retry-after'], Date.now()));
      }
      return response;
    } catch (error: any) {
      if (error?.response?.status === 429) {
        gate.pause(nearyaRetryAfterMs(error.response.headers?.['retry-after'], Date.now()));
      } else if (isNearyaNetworkError(error)) {
        // A failed link must not be hammered by thousands of tracking requests.
        gate.pause(60_000);
      }
      throw error;
    }
  });
  return client;
}

export const nearyaHttp = createNearyaHttpClient();
