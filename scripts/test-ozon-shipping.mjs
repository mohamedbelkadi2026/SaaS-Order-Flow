import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';

const read = path => readFile(new URL('../' + path, import.meta.url), 'utf8');
const helper = await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(
  await read('shared/ozon-shipping.ts'), { mode: 'transform' })).toString('base64'));
const source = await read('server/services/carrier-service.ts');
const start = source.indexOf("  if (providerKey === 'ozonexpress') {");
const end = source.indexOf("\n  if (providerKey === 'ameex')", start);
assert(start > 0 && end > start);
const parsing = source.slice(source.indexOf('function extractOzonTracking('), source.indexOf('// Main entry point'));
const branch = stripTypeScriptTypes('(async () => {' + parsing + source.slice(start, end)
  .replace("const FormDataLib = (await import('form-data')).default;", '') + '})()', { mode: 'transform' });
const input = { customerName: 'Test Buyer', phone: '+212600000001', city: 'Meknès',
  cityId: '211', address: 'Test address', totalPrice: 14900, orderNumber: 'YC-502-test', orderId: 1 };
const info = () => ({ 'PARCEL-INFO': { RESULT: 'SUCCESS', INFOS: {
  'TRACKING-NUMBER': 'TG-YC-502-test', RECEIVER: input.customerName,
  PHONE: '0600000001', ADDRESS: input.address, PRICE: 149,
} } });
const rejected = message => ({ status: 200, data: { 'ADD-PARCEL': {
  CUSTOMER: { RESULT: 'SUCCESS' }, RESULT: 'ERROR', MESSAGE: message,
} } });
const accepted = { status: 200, data: { 'ADD-PARCEL': { RESULT: 'SUCCESS', 'TRACKING-NUMBER': 'TG-YC-502-test' } } };

async function run({ order = input, settings = {}, post, cities } = {}) {
  const calls = [];
  class FormData {
    fields = {};
    append(key, value) { this.fields[key] = value; }
    getHeaders() { return { 'content-type': 'multipart/form-data; boundary=test' }; }
  }
  const axios = {
    async post(url, body) {
      calls.push({ url, fields: { ...body.fields } });
      return post ? post(url, body.fields, calls.length) : accepted;
    },
    async get(url) {
      calls.push({ url });
      return { status: 200, data: cities };
    },
  };
  const ship = async (_provider, _creds, next) => vm.runInNewContext(
    branch, {
      ...helper, input: next, providerKey: 'ozonexpress', provider: 'ozonexpress',
      creds: {}, apiKey: 'test-key', FormDataLib: FormData, axios,
      sanitizePhone: value => value.replace('+212', '0'), SSL_AGENT: {},
      shipOrderToCarrier: ship, console: { log() {}, error() {}, warn() {} },
      db: { select() { throw Error('No stock read expected in pickup mode'); } },
    });
  const result = await ship('ozonexpress', {}, { ...order,
    ozonSettings: { ozonExpressCustomerId: '123', ...settings } });
  return { result, calls };
}

test('pickup success preserves recipient, amount, city, tracking and one creation', async () => {
  const { result, calls } = await run();
  assert.equal(result.success, true);
  assert.equal(result.trackingNumber, 'TG-YC-502-test');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].fields['parcel-price'], '149');
  assert.equal(calls[0].fields['parcel-city'], '211');
  assert.equal(calls[0].fields['parcel-stock'], '0');
  assert.equal(calls[0].fields['tracking-number'], 'TG-YC-502-test');
});

test('duplicate links only an independently verified existing parcel, never another add-parcel', async () => {
  const { result, calls } = await run({ post: url => url.endsWith('/parcel-info')
    ? { status: 200, data: info() } : rejected('Tracking Number Used Before') });
  assert.equal(result.success, true);
  assert.equal(result.trackingNumber, 'TG-YC-502-test');
  assert.equal(calls.length, 2);
  assert(calls[1].url.endsWith('/parcel-info'));
  assert.equal(calls[1].fields['tracking-number'], calls[0].fields['tracking-number']);
});

test('duplicate lookup fails closed for missing details, wrong recipient, wrong amount, errors or network failures', async () => {
  const fixtures = [ {}, { 'PARCEL-INFO': { RESULT: 'ERROR', INFOS: info()['PARCEL-INFO'].INFOS } },
    { ...info(), CHECK_API: { RESULT: 'ERROR' } } ];
  for (const [key, value] of Object.entries({ PHONE: '0600000002', RECEIVER: 'Other buyer',
    ADDRESS: 'Other address', PRICE: '150', 'TRACKING-NUMBER': 'OTHER' })) {
    const data = info(); data['PARCEL-INFO'].INFOS[key] = value; fixtures.push(data);
  }
  const missingPhone = info(); delete missingPhone['PARCEL-INFO'].INFOS.PHONE; fixtures.push(missingPhone);
  fixtures.push(null);
  for (const data of fixtures) {
    const { result, calls } = await run({ post: url => {
      if (url.endsWith('/add-parcel')) return rejected('Tracking Number Used Before');
      if (data === null) throw Error('timeout');
      return { status: 200, data };
    } });
    assert.equal(result.success, false);
    assert.equal(result.permanent, true);
    assert.match(result.error, /Vérifiez ce colis/);
    assert.equal(calls.filter(call => call.url.endsWith('/add-parcel')).length, 1);
  }
});

test('retired Jorf ID refreshes to the exact official renamed city after a definitive refusal', async () => {
  const { result, calls } = await run({ order: { ...input, city: 'Jorf El Melha-OUZZANE', cityId: '1571' },
    cities: { CITIES: { 2400: { ID: 2400, NAME: 'Jorf El Melha' },
      2401: { ID: 2401, NAME: 'sidi abdelaziz-Jorf el melha' } } },
    post: (_url, fields) => fields['parcel-city'] === '1571' ? rejected('City Not Active') : accepted });
  assert.equal(result.success, true);
  assert.deepEqual(calls.filter(call => call.fields).map(call => call.fields['parcel-city']), ['1571', '2400']);
  assert.equal(calls[0].fields['tracking-number'], calls[2].fields['tracking-number']);
});

test('city repair is bounded and never changes to a nearby, ambiguous or account-disabled city', async () => {
  for (const cities of [ {}, { CITIES: { 1571: { NAME: 'Jorf El Melha' } } },
    { CITIES: { 2401: { NAME: 'sidi abdelaziz-Jorf el melha' } } },
    { CITIES: { 2400: { NAME: 'Jorf El Melha' }, 2409: { NAME: 'Jorf El Melha' } } },
    { CITIES: { 2400: { NAME: 'Jorf El Melha' } } } ]) {
    const { result, calls } = await run({ order: { ...input, city: 'Jorf El Melha-OUZZANE', cityId: '1571' },
      cities, post: () => rejected('City Not Active') });
    assert.equal(result.success, false);
    assert.equal(result.permanent, true);
    assert.match(result.error, /Synchronisez les villes/);
    assert(calls.filter(call => call.url.endsWith('/add-parcel')).length <= 2);
    assert.equal(calls.filter(call => call.url.endsWith('/cities')).length, 1);
  }
});

test('no city retry after network errors, unknown refusal, HTTP errors or malformed success', async () => {
  for (const response of [rejected('Invalid Phone'), { status: 503, data: {} },
    { status: 200, data: { CHECK_API: { MESSAGE: 'Valide API Key' } } },
    { status: 200, data: { 'ADD-PARCEL': { RESULT: 'SUCCESS' } } }, null]) {
    const { result, calls } = await run({ post: () => {
      if (response === null) throw Error('timeout'); return response;
    } });
    assert.equal(result.success, false);
    assert.equal(calls.length, 1);
  }
});

test('both retry buttons exclude raw Ozon duplicate and inactive-city errors', async () => {
  const client = await read('client/src/pages/orders.tsx');
  const checks = [
    ['duplicates', 'Tracking Number Used Before', 'duplicate'],
    ['addressBad', 'City Not Active', 'city'],
  ];
  for (const [variable, error] of checks) {
    const expression = client.match(new RegExp(`const ${variable}\\s*= failures.filter\\(([^;]+)\\);`))[1];
    const fn = vm.runInNewContext(`(${expression})`, { ...helper, shipProgress: { provider: 'ozonexpress' } });
    assert.equal(fn({ error }), true);
  }
  const retry = client.slice(client.indexOf('const retryable = (shipProgress?.results'));
  const expression = retry.slice(retry.indexOf('.filter(') + 8, retry.indexOf('\n            );'));
  const fn = vm.runInNewContext(`(${expression})`, { ...helper, shipProgress: { provider: 'ozonexpress' } });
  assert.equal(fn({ status: 'failed', error: 'Ozon Express: Tracking Number Used Before' }), false);
  assert.equal(fn({ status: 'failed', error: 'Ozon Express: City Not Active' }), false);
  assert.equal(fn({ status: 'failed', error: 'Network timeout' }), true);
});
