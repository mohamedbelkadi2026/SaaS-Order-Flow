import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
import vm from 'node:vm';
import ts from 'typescript';
const read=p=>readFile(new URL('../'+p,import.meta.url),'utf8');
const carrier=await read('server/services/carrier-service.ts');
const parsed=ts.createSourceFile('carrier.ts',carrier,ts.ScriptTarget.Latest,true);
const wanted=['sanitizePhone','cleanText','buildAmeexPayload'];
const source=parsed.statements.filter(s=>ts.isFunctionDeclaration(s)&&wanted.includes(s.name?.text)).map(s=>s.getText(parsed)).join('\n');
const {buildAmeexPayload}=vm.runInNewContext(stripTypeScriptTypes(source,{mode:'transform'})+';({buildAmeexPayload})',{console:{log(){}}});
const input={customerName:'Client',phone:'+212601234567',city:'Agadir',cityId:'1',address:'Address',totalPrice:29900,orderNumber:'ORDER-1',canOpen:false,productName:'Article',quantity:2,apiId:'business-1'};
test('legacy Ameex accounts retain YES; an explicit Non changes only the try field',()=>{
 for(const mode of ['simple','stock'])for(const open of [false,true]){
  const order={...input,canOpen:open,ameexFulfillmentMode:mode,ameexItems:[{key:'sku-1',qty:2},{key:'sku-2',qty:3}]};
  const legacy=buildAmeexPayload(order),yes=buildAmeexPayload({...order,ameexAllowTry:true}),no=buildAmeexPayload({...order,ameexAllowTry:false});
  assert.deepEqual(yes,legacy);assert.equal(yes.try,'YES');assert.equal(no.try,'NO');assert.deepEqual({...yes,try:'NO'},{...no});
  assert.equal(no.open,open?'YES':'NO');assert.equal(no.replace,'false');assert.equal(no.type,mode.toUpperCase());assert.equal(no.business,'business-1');assert.equal(no.cod,'299');
  assert.equal(no['products[0][id]'],'sku-1');assert.equal(no['products[1][qty]'],'3');
 }
});
const routes=await read('server/routes.ts');
function fixture(){
 let handler;const rows=new Map([[1,{id:1,storeId:91,carrierName:'ameex',apiKey:'unchanged-key',apiSecret:'unchanged-id',settings:{ameexFulfillmentMode:'stock',ameexProductKey:'ref',unrelated:'keep'}}],[2,{id:2,storeId:92,carrierName:'ameex',settings:{ameexAllowTry:true}}],[3,{id:3,storeId:91,carrierName:'nearya',settings:{nearyaBusinessId:'keep'}}]]);
 const storage={getCarrierAccount:async id=>rows.get(id),updateCarrierAccount:async(id,data)=>{const updated={...rows.get(id),...data};rows.set(id,updated);return updated;}};
 const start=routes.indexOf('  app.patch("/api/carrier-accounts/:id",'),end=routes.indexOf('  app.delete("/api/carrier-accounts/:id",',start);
 vm.runInNewContext(stripTypeScriptTypes(routes.slice(start,end),{mode:'transform'}),{app:{patch:(p,...h)=>handler=h.at(-1)},requireAuth(){},storage,console:{log(){},error(){}}});
 return {rows,call:async(id,body)=>{let status=200,data;await handler({user:{storeId:91},params:{id:String(id)},body},{status(v){status=v;return this;},json(v){data=v;return this;}});return {status,data};}};
}
test('account setting persists Oui/Non, survives unrelated edits and preserves keys, stock mode and other accounts',async()=>{
 const f=fixture();const before=structuredClone([...f.rows]);
 for(const allowed of [false,true,false])assert.equal((await f.call(1,{settings:{ameexAllowTry:allowed}})).data.settings.ameexAllowTry,allowed);
 await f.call(1,{connectionName:'Renamed'});const own=f.rows.get(1);assert.equal(own.settings.ameexAllowTry,false);assert.equal(own.settings.ameexFulfillmentMode,'stock');assert.equal(own.settings.ameexProductKey,'ref');assert.equal(own.settings.unrelated,'keep');assert.equal(own.apiKey,'unchanged-key');assert.equal(own.apiSecret,'unchanged-id');
 assert.deepEqual(f.rows.get(2),before[1][1]);assert.deepEqual(f.rows.get(3),before[2][1]);
});
test('invalid boolean and foreign-account updates are rejected before persistence',async()=>{
 const f=fixture();for(const value of ['NO','false',0,1,null,{}])assert.equal((await f.call(1,{settings:{ameexAllowTry:value}})).status,400);
 assert.equal((await f.call(2,{settings:{ameexAllowTry:false}})).status,404);assert.equal(f.rows.get(1).settings.ameexAllowTry,undefined);assert.equal(f.rows.get(2).settings.ameexAllowTry,true);
});
