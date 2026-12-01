// NearYa has returned HTTP 429 to simultaneous parcel creation requests.
// Serialize only this provider's traffic, including its background tracking.
export class NearyaCooldownError extends Error {
  readonly code = 'NEARYA_COOLDOWN';
  constructor(readonly retryAfterMs: number) {
    super(`NEARYA_COOLDOWN: NearYa demande une pause. Réessayez dans ${Math.ceil(retryAfterMs / 1000)} seconde(s). Aucune nouvelle requête n'a été envoyée.`);
    this.name = 'NearyaCooldownError';
  }
}

export function nearyaRetryAfterMs(value: unknown, now: number): number {
  if (value != null && String(value).trim() !== '') {
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.max(1000, seconds * 1000);
    const date = Date.parse(String(value));
    if (Number.isFinite(date) && date > now) return date - now;
  }
  return 60_000;
}

export function isNearyaNetworkError(error: any): boolean {
  return !error?.response && ['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'ERR_CANCELED'].includes(error?.code);
}

export class NearyaTrafficGate {
  private tail: Promise<unknown> = Promise.resolve();
  private blockedUntil = 0;
  private nextStart = 0;
  constructor(
    private now: () => number = Date.now,
    private wait: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
    private intervalMs = 1000,
  ) {}

  pause(ms: number): void {
    this.blockedUntil = Math.max(this.blockedUntil, this.now() + ms);
  }

  run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(async () => {
      this.assertAvailable();
      const delay = this.nextStart - this.now();
      if (delay > 0) await this.wait(delay);
      this.assertAvailable();
      this.nextStart = this.now() + this.intervalMs;
      return operation();
    });
    // A failure releases the queue but keeps the shared cooldown in force.
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  private assertAvailable(): void {
    const remaining = this.blockedUntil - this.now();
    if (remaining > 0) throw new NearyaCooldownError(remaining);
  }
}
