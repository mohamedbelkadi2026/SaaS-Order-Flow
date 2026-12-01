import net from 'node:net';
import http from 'node:http';
import { pathToFileURL } from 'node:url';

// Fixed destination, no CONNECT protocol, no arbitrary URLs, no HTTP parsing,
// no credentials, no database. Only the originating app and NearYa see TLS data.
const TARGET = Object.freeze({ host: 'nearya.express', port: 443 });

export function createNearyaRelayHandler({ connect = options => net.createConnection(options), maxConnections = 32 } = {}) {
  let active = 0;
  return client => {
    if (active >= maxConnections) { client.destroy(); return; }
    active++;
    let upstream;
    let deadline;
    const close = () => { client.destroy(); upstream?.destroy(); clearTimeout(deadline); };
    client.once('close', () => { active--; upstream?.destroy(); clearTimeout(deadline); });
    client.on('error', close);
    try {
      upstream = connect(TARGET);
      deadline = setTimeout(close, 8_000);
      upstream.once('connect', () => { clearTimeout(deadline); });
      upstream.on('error', close);
      upstream.once('close', () => client.destroy());
      // Bound idle streams while allowing the application's 30s request timeout.
      client.setTimeout(45_000, close);
      upstream.setTimeout(45_000, close);
      client.setNoDelay(true);
      upstream.setNoDelay(true);
      client.pipe(upstream);
      upstream.pipe(client);
    } catch { close(); }
  };
}

export function startNearyaRelay() {
  const relay = net.createServer(createNearyaRelayHandler());
  const health = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.writeHead(req.url === '/health' ? 200 : 404);
    res.end(req.url === '/health' ? '{"ok":true,"service":"nearya-private-route"}' : '{"error":"not found"}');
  });
  const fail = error => { console.error('[NEARYA-RELAY] startup failed', error.code); process.exit(1); };
  relay.on('error', fail);
  health.on('error', fail);
  relay.listen(7443, '::', () => console.log('[NEARYA-RELAY] private encrypted route ready on 7443'));
  health.listen(Number(process.env.PORT || 3000), '::');
  const stop = () => {
    relay.close(); health.close();
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  return { relay, health };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) startNearyaRelay();
