import test from 'node:test';
import assert from 'node:assert/strict';
import { readWaselexTrackingBatches } from '../server/services/carriers/waselex-tracking-batches';
import { canOfferShippingRetry } from '../shared/shipping-retry';

const codes = Array.from({length: 1001}, (_, i) => `parcel-${i}`);

for (const [status, error] of [[401,'WASELEX_401'],[403,'WASELEX_FORBIDDEN'],[429,'WASELEX_RATE_LIMITED'],[503,'WASELEX_HTTP_503']] as const) {
  test(`Waselex HTTP ${status} stops the remaining 10 batches without a retry`, async () => {
    let requests = 0;
    const result = await readWaselexTrackingBatches(codes, async batch => {
      requests++;
      assert.deepEqual(batch, codes.slice(0,100));
      return {status, data:null};
    });
    assert.equal(requests, 1);
    assert.equal(result.error, error);
    assert.deepEqual(result.orders, []);
  });
}

test('a later blocked tracking batch retains verified earlier results and does not invent unread statuses', async () => {
  const batches: string[][] = [];
  const result = await readWaselexTrackingBatches(codes, async batch => {
    batches.push(batch);
    return batches.length === 1
      ? {status:200,data:{orders:[{tracking_code:'parcel-0',status:'LIVRE'}]}}
      : {status:403,data:null};
  });
  assert.deepEqual(batches, [codes.slice(0,100),codes.slice(100,200)]);
  assert.deepEqual(result.orders, [{tracking_code:'parcel-0',status:'LIVRE'}]);
  assert.equal(result.error, 'WASELEX_FORBIDDEN');
});

test('healthy Waselex tracking keeps the original batch size, order and full result set', async () => {
  const input = codes.slice(0,205);
  const batches: string[][] = [];
  const result = await readWaselexTrackingBatches(input, async batch => {
    batches.push(batch);
    return {status:200,data:{orders:batch.map(tracking_code=>({tracking_code,status:'EN_COURS'}))}};
  });
  assert.deepEqual(batches.map(b=>b.length), [100,100,5]);
  assert.deepEqual(result.orders.map(o=>o.tracking_code),input);
  assert.equal(result.error, undefined);
});

test('an empty queue does not call Waselex and a network failure does not walk the rest of the queue', async () => {
  let calls = 0;
  const read = async () => { calls++; throw Error('connection timeout'); };
  assert.deepEqual(await readWaselexTrackingBatches([], read), {orders:[]});
  assert.equal(calls, 0);
  assert.deepEqual(await readWaselexTrackingBatches(codes, read), {orders:[],error:'WASELEX_UNAVAILABLE'});
  assert.equal(calls, 1);
});

test('bulk retry eligibility respects backend permanent errors and legacy explicit connection refusals', () => {
  for (const httpStatus of [401,403,422,429]) assert.equal(canOfferShippingRetry({httpStatus}),false);
  assert.equal(canOfferShippingRetry({httpStatus:503,permanent:true}),false);
  for (const error of [
    'Ameex: Access denied by Imunify360 bot-protection.',
    '[HTTP 403] Access denied',
    'NEARYA_COOLDOWN: Réessayez dans 60 secondes',
    'Nearya: timeout. Vérifiez si ce colis existe sur le portail NearYa avant de réexpédier pour éviter un doublon.',
  ]) assert.equal(canOfferShippingRetry({error}),false,error);
  assert.equal(canOfferShippingRetry({httpStatus:503,error:'Service temporarily unavailable'}),true);
  assert.equal(canOfferShippingRetry({error:'Temporary server failure'}),true);
});
