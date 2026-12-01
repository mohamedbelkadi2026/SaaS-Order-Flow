import test from 'node:test';
import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import type tls from 'node:tls';
import { createNearyaRelayAgent, nearyaRelayConfig } from '../server/services/carriers/nearya-relay-agent';
// The relay uses only Node built-ins and can run independently of the app.
// @ts-ignore JS transport module is exercised directly.
import { createNearyaRelayHandler } from '../server/services/carriers/nearya-relay-server.mjs';

class Socket extends Duplex {
  writes: Buffer[] = [];
  idleMs = 0;
  _read() {}
  _write(chunk: Buffer, _encoding: string, done: () => void) { this.writes.push(Buffer.from(chunk)); done(); }
  setTimeout(ms: number, callback: () => void) { this.idleMs = ms; this.on('timeout', callback); return this; }
  setNoDelay() { return this; }
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test('NearYa relay is opt-in and accepts only private Railway hostnames and valid ports', () => {
  assert.equal(nearyaRelayConfig({}), undefined);
  assert.deepEqual(nearyaRelayConfig({NEARYA_RELAY_HOST:' NearYa-route.railway.internal '}), {host:'nearya-route.railway.internal', port:7443});
  for (const host of ['example.com', 'localhost', '127.0.0.1', 'x.railway.internal.evil.com', 'https://x.railway.internal', 'x.y.railway.internal']) {
    assert.throws(() => nearyaRelayConfig({NEARYA_RELAY_HOST:host}));
  }
  for (const port of ['0', '65536', '-1', 'NaN', '7.5', '']) {
    assert.throws(() => nearyaRelayConfig({NEARYA_RELAY_HOST:'route.railway.internal', NEARYA_RELAY_PORT:port}));
  }
});

test('NearYa agent preserves end-to-end TLS identity and cannot route another carrier', () => {
  let captured: tls.ConnectionOptions | undefined;
  const socket = new Socket();
  const agent = createNearyaRelayAgent({host:'route.railway.internal', port:7443}, options => {
    captured = options;
    return socket as unknown as tls.TLSSocket;
  });
  const result = agent.createConnection({host:'nearya.express', port:443, path:'/api/region', rejectUnauthorized:false} as any);
  assert.equal(result, socket);
  assert.equal(captured?.host, 'route.railway.internal');
  assert.equal(captured?.port, 7443);
  assert.equal(captured?.servername, 'nearya.express');
  assert.equal(captured?.rejectUnauthorized, true);
  assert.equal((captured as any).path, undefined);
  assert.throws(() => agent.createConnection({host:'ameex.app', port:443} as any));
  agent.destroy(); socket.destroy();
});

test('private relay forwards opaque bytes in both directions only to NearYa and cleans up', async () => {
  const upstream = new Socket(), client = new Socket();
  const destinations: unknown[] = [];
  const handle = createNearyaRelayHandler({connect: (target: unknown) => { destinations.push(target); return upstream; }});
  handle(client); upstream.emit('connect');
  const encrypted = Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05, 0xff, 0x00]);
  client.push(encrypted); upstream.push(Buffer.from('encrypted response'));
  await tick();
  assert.deepEqual(destinations, [{host:'nearya.express', port:443}]);
  assert.deepEqual(Buffer.concat(upstream.writes), encrypted);
  assert.equal(Buffer.concat(client.writes).toString(), 'encrypted response');
  assert.equal(client.idleMs, 45000);
  assert.equal(upstream.idleMs, 45000);
  client.destroy(); await tick();
  assert.equal(upstream.destroyed, true);
});

test('relay bounds concurrent connections and releases capacity after an upstream error', async () => {
  const upstreams: Socket[] = [];
  const handle = createNearyaRelayHandler({maxConnections:1, connect: () => { const s = new Socket(); upstreams.push(s); return s; }});
  const first = new Socket(), blocked = new Socket();
  handle(first); upstreams[0].emit('connect'); handle(blocked);
  assert.equal(blocked.destroyed, true);
  assert.equal(upstreams.length, 1);
  upstreams[0].emit('error', new Error('test connection failed'));
  await tick(); assert.equal(first.destroyed, true);
  const next = new Socket(); handle(next); upstreams[1].emit('connect');
  assert.equal(upstreams.length, 2);
  next.destroy(); await tick();
});
