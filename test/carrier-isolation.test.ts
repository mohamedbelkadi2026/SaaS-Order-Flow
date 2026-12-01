import test from 'node:test';
import assert from 'node:assert/strict';
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { ameexHttp } from '../server/services/carriers/ameex-http';
import { nearyaHttp } from '../server/services/carriers/nearya-http';
import { shippingAccountMatches } from '../server/services/carriers/account-scope';

const ok = (config: InternalAxiosRequestConfig) => ({ data: { tracking: 'test-only' }, status: 200, statusText: 'OK', headers: {}, config });

test('a stale NearYa selection cannot supply credentials to Ameex or vice versa', () => {
  const ameex = {storeId: 1, carrierName: 'ameex', isActive: 1};
  const nearya = {storeId: 1, carrierName: 'nearya', isActive: 1};
  assert.equal(shippingAccountMatches(ameex, 1, 'ameex'), true);
  assert.equal(shippingAccountMatches(nearya, 1, 'nearya'), true);
  assert.equal(shippingAccountMatches(ameex, 1, 'nearya'), false);
  assert.equal(shippingAccountMatches(nearya, 1, 'ameex'), false);
  assert.equal(shippingAccountMatches(ameex, 2, 'ameex'), false);
  assert.equal(shippingAccountMatches({...ameex, isActive: 0}, 1, 'ameex'), false);
  assert.equal(shippingAccountMatches(undefined, 1, 'ameex'), false);
});

test('each carrier has independent defaults and interceptors', async () => {
  assert.notEqual(ameexHttp, nearyaHttp);
  assert.notEqual(ameexHttp.defaults, nearyaHttp.defaults);
  assert.notEqual(ameexHttp.defaults, axios.defaults);
  const interceptor = ameexHttp.interceptors.request.use(config => {
    config.headers.set('X-Ameex-Only', 'local-test');
    return config;
  });
  try {
    await Promise.all([
      ameexHttp.get('https://ameex.invalid', {adapter: async config => {
        assert.equal(config.headers.get('X-Ameex-Only'), 'local-test');
        return ok(config);
      }}),
      nearyaHttp.get('https://nearya.invalid', {adapter: async config => {
        assert.equal(config.headers.get('X-Ameex-Only'), undefined);
        return ok(config);
      }}),
    ]);
  } finally { ameexHttp.interceptors.request.eject(interceptor); }
});

for (const failing of ['ameex', 'nearya'] as const) {
  test(`${failing} failing does not block the other carrier or leak tenant credentials`, async () => {
    const failingClient = failing === 'ameex' ? ameexHttp : nearyaHttp;
    const healthyClient = failing === 'ameex' ? nearyaHttp : ameexHttp;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const failure = failingClient.post('https://failed.invalid', {}, {
      headers: {'X-Test-Credential': 'account-a'},
      adapter: async config => { await blocked; throw new AxiosError('simulated timeout', 'ECONNABORTED', config); },
    }).then(() => 'unexpected success', error => error.code);
    try {
      const healthy = await healthyClient.post('https://healthy.invalid', {}, {
        headers: {'X-Test-Credential': 'account-b'},
        adapter: async config => {
          assert.equal(config.headers.get('X-Test-Credential'), 'account-b');
          return ok(config);
        },
      });
      assert.equal(healthy.status, 200);
      await healthyClient.get('https://healthy.invalid', {adapter: async config => {
        assert.equal(config.headers.get('X-Test-Credential'), undefined);
        return ok(config);
      }});
    } finally { release(); }
    assert.equal(await failure, 'ECONNABORTED');
  });
}
