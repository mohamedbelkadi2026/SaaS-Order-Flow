import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';

const read = file => readFile(new URL('../' + file, import.meta.url), 'utf8');
const source = await read('server/meta-delivery-diagnostics.ts');
const { metaDeliveryDiagnostics } = await import('data:text/javascript;base64,' +
  Buffer.from(stripTypeScriptTypes(source)).toString('base64'));

test('preserves the actionable Meta payment explanation without copying the payload', () => {
  const error = { code: 131042, title: 'Business eligibility payment issue',
    message: 'Business eligibility payment issue',
    error_data: { details: 'Message failed because payment has been restricted.', recipient: '212632595440' },
    recipient: '212632595440', access_token: 'do-not-log' };
  assert.deepEqual(metaDeliveryDiagnostics([error]), [{ code: 131042,
    title: error.title, message: error.message, details: error.error_data.details }]);
  assert.deepEqual(metaDeliveryDiagnostics(null), []);
  assert.deepEqual(metaDeliveryDiagnostics([null]), [{ code: null, title: undefined, message: undefined, details: undefined }]);
});

test('bounds diagnostics and redacts credentials, numbers, URLs and control characters', () => {
  const error = { code: 131042, title: 'Payment\nissue',
    message: 'Bearer abc-secret access_token=another-secret token="third-secret" EAAsecret123',
    error_data: { details: 'Contact +212632595440 https://example.com/?token=secret ' + 'x'.repeat(2000) } };
  const result = metaDeliveryDiagnostics(Array(8).fill(error));
  const text = JSON.stringify(result);
  assert.equal(result.length, 3);
  assert.ok(result[0].details.length <= 1000);
  assert.equal(result[0].title, 'Payment issue');
  for (const secret of ['abc-secret', 'another-secret', 'third-secret', 'EAAsecret123', '212632595440', 'example.com']) {
    assert.ok(!text.includes(secret), secret);
  }
});

test('verified webhook logs each new failed event once and leaves delivery processing intact', async () => {
  const routes = await read('server/meta-whatsapp-routes.ts');
  assert.ok(routes.indexOf('validMetaSignature(raw') < routes.indexOf("console.warn('[META-DELIVERY-FAILED]'"));
  const start = routes.indexOf('for(const status of value.statuses || [])');
  const end = routes.indexOf('\n   }', start);
  const loop = routes.slice(start, end);
  let recorded = true;
  const warnings = [], queries = [];
  const context = { value: { statuses: [{ id: 'wamid.private', status: 'failed',
    recipient_id: '212632595440', errors: [{ code: 131042, error_data: { details: 'Payment restricted' } }] }] },
    c: { store_id: 134 }, metaDeliveryDiagnostics, console: { warn: (...args) => warnings.push(args) },
    pool: { query: async (...args) => { queries.push(args); return { rowCount: recorded ? 1 : 0, rows: recorded ? [{ id: 42 }] : [] }; } } };
  const run = () => vm.runInNewContext('(async()=>{' + loop + '})()', context);
  await run();
  assert.equal(warnings.length, 1);
  assert.deepEqual(JSON.parse(warnings[0][1]), { storeId: 134, eventId: 42,
    errors: [{ code: 131042, details: 'Payment restricted' }] });
  assert.equal(queries[0][1][3], 131042);
  recorded = false;
  await run();
  context.value.statuses[0].status = 'delivered';
  recorded = true;
  await run();
  assert.equal(warnings.length, 1);
  assert.ok(!JSON.stringify(warnings).includes('wamid.private'));
  assert.ok(!JSON.stringify(warnings).includes('212632595440'));
});
