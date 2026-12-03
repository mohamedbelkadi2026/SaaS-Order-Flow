import { AsyncLocalStorage } from 'node:async_hooks';

export interface MetaSenderScope { storeId: number; phoneNumberId: string }
const sender = new AsyncLocalStorage<MetaSenderScope>();

export function currentMetaSender(storeId: number): string | undefined {
  const value = sender.getStore();
  if (value && value.storeId !== storeId) throw new Error('Connexion WhatsApp appartenant à un autre compte.');
  return value?.phoneNumberId;
}

export function withMetaSender<T>(storeId: number, phoneNumberId: string, run: () => T): T {
  if (!Number.isSafeInteger(storeId) || storeId <= 0 || !/^\d{5,25}$/.test(phoneNumberId)) {
    throw new Error('Connexion WhatsApp invalide.');
  }
  return sender.run({ storeId, phoneNumberId }, run);
}

/** Clear a queue creator’s channel before running an unrelated item. */
export function withoutMetaSender<T>(run: () => T): T { return sender.exit(run); }
