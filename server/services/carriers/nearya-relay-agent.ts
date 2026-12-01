import https from 'node:https';
import tls from 'node:tls';

export interface NearyaRelayConfig { host: string; port: number }

export function nearyaRelayConfig(env: Record<string, string | undefined> = process.env): NearyaRelayConfig | undefined {
  const host = env.NEARYA_RELAY_HOST?.trim().toLowerCase();
  if (!host) return undefined;
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.railway\.internal$/.test(host)) {
    throw new Error('NEARYA_RELAY_HOST must be a private Railway service hostname');
  }
  const portText = env.NEARYA_RELAY_PORT ?? '7443';
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error('NEARYA_RELAY_PORT must be a valid TCP port');
  }
  return { host, port };
}

/** Only the network hop changes. TLS terminates at nearya.express, never at
 * the private relay: API keys and customer data remain encrypted end to end.
 */
export function createNearyaRelayAgent(
  config: NearyaRelayConfig,
  connect: (options: tls.ConnectionOptions) => tls.TLSSocket = tls.connect,
): https.Agent {
  // Validate direct callers too, not only environment configuration.
  const checked = nearyaRelayConfig({ NEARYA_RELAY_HOST: config.host, NEARYA_RELAY_PORT: String(config.port) })!;
  const agent = new https.Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1, timeout: 45_000 });
  agent.createConnection = (options: any) => {
    const target = options.servername || options.hostname || options.host;
    if (target !== 'nearya.express') throw new Error('NearYa relay agent cannot route another destination');
    const tlsOptions = { ...options };
    // HTTP request paths are not Unix socket paths for tls.connect().
    delete tlsOptions.path;
    delete tlsOptions.socket;
    return connect({
      ...tlsOptions,
      host: checked.host,
      port: checked.port,
      servername: 'nearya.express',
      rejectUnauthorized: true,
    });
  };
  return agent;
}
