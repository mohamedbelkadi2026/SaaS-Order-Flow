import test from 'node:test';
import assert from 'node:assert/strict';
import { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { createNearyaHttpClient } from '../server/services/carriers/nearya-http';
import { NearyaTrafficGate, nearyaRetryAfterMs } from '../server/services/carriers/nearya-traffic';

function clock() {
  let time = 0;
  return { now: () => time, wait: async (ms: number) => { time += ms; }, advance: (ms: number) => { time += ms; } };
}
function response(config: InternalAxiosRequestConfig, status = 201, headers = {}) {
  return { config, status, statusText: String(status), headers, data: { code: 'TEST-ONLY' } };
}

test('NearYa burst requests run serially with spacing and preserve each account/payload', async () => {
  const c = clock();
  const seen: Array<{time: number; credential: unknown; data: unknown}> = [];
  let inFlight = 0, peak = 0;
  const client = createNearyaHttpClient({ gate: new NearyaTrafficGate(c.now, c.wait), adapter: async config => {
    peak = Math.max(peak, ++inFlight);
    seen.push({ time: c.now(), credential: config.headers.get('x-api-key'), data: JSON.parse(config.data) });
    await Promise.resolve();
    --inFlight;
    return response(config);
  }});
  const orders = Array.from({length: 10}, (_, i) => ({orderId: `order-${i}`, company: `company-${i}`, price: '199', region: 'region-1'}));
  await Promise.all(orders.map((body, i) => client.post('https://nearya.express/api/parcelTrash/v1/simple', body, {headers: {'x-api-key': `key-${i}`}})));
  assert.equal(peak, 1);
  assert.deepEqual(seen.map(x => x.time), Array.from({length:10}, (_, i) => i * 1000));
  assert.deepEqual(seen.map(x => x.data), orders);
  assert.deepEqual(seen.map(x => x.credential), orders.map((_, i) => `key-${i}`));
});

test('429 pauses queued shipping and tracking; honors Retry-After without replaying a POST', async () => {
  const c = clock();
  let calls = 0;
  const client = createNearyaHttpClient({gate: new NearyaTrafficGate(c.now, c.wait), adapter: async config => response(config, ++calls === 1 ? 429 : 201, {'retry-after': '120'})});
  const result = await Promise.allSettled([
    client.post('https://nearya.express/api/parcelTrash/v1/simple', {orderId:'first'}),
    client.post('https://nearya.express/api/parcelTrash/v1/simple', {orderId:'second'}),
    client.get('https://nearya.express/api/docParcelStatus/v1'),
  ]);
  assert.equal(calls, 1);
  assert.equal(result[0].status, 'fulfilled');
  assert.equal(result[1].status, 'rejected');
  assert.equal(result[2].status, 'rejected');
  for (const r of result.slice(1)) if (r.status === 'rejected') assert.equal(r.reason.code, 'NEARYA_COOLDOWN');
  c.advance(119_000);
  await assert.rejects(client.get('https://nearya.express/api/region'), {code:'NEARYA_COOLDOWN'});
  c.advance(1000);
  assert.equal((await client.get('https://nearya.express/api/region')).status, 201);
  assert.equal(calls, 2);
});

test('an unreachable NearYa link stops subsequent polling and never replays an uncertain creation', async () => {
  const c = clock(); let calls = 0;
  const client = createNearyaHttpClient({gate: new NearyaTrafficGate(c.now, c.wait), adapter: async config => {
    calls++;
    throw new AxiosError('timeout of 30000ms exceeded', 'ECONNABORTED', config);
  }});
  await assert.rejects(client.post('https://nearya.express/api/parcelTrash/v1/simple', {orderId:'uncertain'}), {code:'ECONNABORTED'});
  for (let i=0; i<20; i++) await assert.rejects(client.get('https://nearya.express/api/docParcelStatus/v1'), {code:'NEARYA_COOLDOWN'});
  assert.equal(calls, 1);
});

test('a validation rejection does not pause other valid NearYa requests', async () => {
  const c = clock(); let calls = 0;
  const client = createNearyaHttpClient({gate: new NearyaTrafficGate(c.now, c.wait), adapter: async config => response(config, ++calls === 1 ? 422 : 201)});
  assert.equal((await client.post('https://nearya.express/api/parcelTrash/v1/simple', {})).status, 422);
  assert.equal((await client.post('https://nearya.express/api/parcelTrash/v1/simple', {})).status, 201);
  assert.equal(calls, 2);
});

test('Retry-After accepts seconds or HTTP dates and safely defaults for invalid values', () => {
  const now = Date.parse('2026-12-01T20:00:00Z');
  assert.equal(nearyaRetryAfterMs('90', now), 90_000);
  assert.equal(nearyaRetryAfterMs('Tue, 01 Dec 2026 20:02:00 GMT', now), 120_000);
  for (const value of [undefined, '', 'invalid', '-1']) assert.equal(nearyaRetryAfterMs(value, now), 60_000);
});
