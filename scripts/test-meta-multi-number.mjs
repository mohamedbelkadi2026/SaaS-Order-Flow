import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
import vm from 'node:vm';
import {createHash} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {currentMetaSender,withMetaSender,withoutMetaSender} from '../server/meta-sender-context.ts';
import {migrateMetaFixture,META_MULTI_NUMBER_SCHEMA_SQL} from './meta-multi-number-fixture.mjs';
const read=p=>readFile(new URL('../'+p,import.meta.url),'utf8');
const clean=s=>stripTypeScriptTypes(s.replace(/^import\s[\s\S]*?from\s+['"][^'"]+['"];?\n/gm,''),{mode:'transform'}).replace(/^export /gm,'');
const core=vm.runInNewContext(clean(await read('server/meta-whatsapp-core.ts'))+';({metaPhone,MetaApiError,metaConnectionHealth,metaAiAllowed})',{process:{env:{}}});
const schema=vm.runInNewContext(clean(await read('server/meta-whatsapp-schema.ts'))+';META_WHATSAPP_SCHEMA_SQL');
async function fixture(){
 const pg=new PGlite();await pg.exec(`CREATE TABLE stores(id integer PRIMARY KEY,owner_id int,name text);
 INSERT INTO stores VALUES(1,10,'Main'),(2,20,'Other'),(3,10,'Second shop');
 CREATE TABLE orders(id int PRIMARY KEY,store_id int,magasin_id int,order_number text,source text,created_at timestamptz DEFAULT now());
 INSERT INTO orders VALUES(11,1,3,'SITE-11','shopify'),(22,2,2,'SECRET','shopify');
 CREATE TABLE ai_conversations(id serial PRIMARY KEY,store_id int,order_id int,customer_phone text,customer_name text,status text DEFAULT 'active',is_manual int DEFAULT 0,last_message_at timestamptz DEFAULT now(), created_at timestamptz DEFAULT now(), created_order_id int, last_message text);
 CREATE TABLE ai_logs(id serial PRIMARY KEY,store_id int,order_id int,customer_phone text,role text,message text);`);
 await pg.exec(schema);await pg.exec(`INSERT INTO meta_whatsapp_connections(store_id,waba_id,phone_number_id,token_cipher,display_phone) VALUES(1,'999991','111111','old-token','+212611111111'),(2,'999992','333333','other-token','+212633333333');
 INSERT INTO meta_whatsapp_windows VALUES(1,'212600000001',now());
 INSERT INTO meta_whatsapp_inbox(message_id,store_id,phone,body) VALUES('old-message',1,'212600000001','Old history');
 INSERT INTO ai_conversations(store_id,order_id,customer_phone,customer_name) VALUES(1,11,'212600000001','Buyer');`);
 await migrateMetaFixture(pg);await pg.exec(META_MULTI_NUMBER_SCHEMA_SQL);await pg.exec(schema);
 const pool={query:async(sql,args)=>{if(sql.startsWith('SELECT pg_advisory_xact_lock'))return {rows:[],rowCount:0};const r=await pg.query(sql,args);return {...r,rowCount:r.affectedRows||r.rows.length};}};pool.connect=async()=>({...pool,release(){}});
 const sent=[];const context={...core,pool,currentMetaSender,withMetaSender,createHash,Date,Buffer,URL,console,process:{env:{ENCRYPTION_KEY:'test'}},encrypt:x=>x,decrypt:x=>x,broadcastToStore(){},
  metaGraph:async(token,endpoint,options)=>{if(endpoint.includes('/phone_numbers'))return {data:[{id:'111111',display_phone_number:'+212611111111'},{id:'222222',display_phone_number:'+212622222222'},{id:'333333'}]};if(endpoint.endsWith('/subscribed_apps'))return {success:true};if(endpoint.includes('/message_templates'))return {data:[]};sent.push({token,endpoint,options});return {messages:[{id:'sent-'+sent.length}]};}};
 const service=vm.runInNewContext(clean(await read('server/meta-whatsapp-service.ts'))+';({getMetaConnection,saveMetaConnection,sendMetaMessage,metaWindowOpen,metaInboxPaused,queueMetaContent,flushMetaContent,metaTemplateSetup})',context);
 const inbox=vm.runInNewContext(clean(await read('server/meta-whatsapp-inbox.ts'))+';({META_INBOX_CHATS_SQL,META_INBOX_MESSAGES_SQL,recordMetaInboxMessage,recordMetaManualEcho,registerMetaInboxRoutes})',{...context,...service});
 return {pg,pool,context,service,inbox,sent};
}
test('migration preserves existing numbers, histories and AI channels, and is repeatable',async()=>{
 const f=await fixture();try{
 assert.equal((await f.service.getMetaConnection(1)).phone_number_id,'111111');
 assert.equal((await f.pool.query('SELECT phone_number_id FROM meta_whatsapp_inbox')).rows[0].phone_number_id,'111111');
 assert.equal((await f.pool.query('SELECT meta_phone_number_id FROM ai_conversations')).rows[0].meta_phone_number_id,'111111');
 assert.equal((await f.pool.query('SELECT body FROM meta_whatsapp_inbox')).rows[0].body,'Old history');
 await f.service.saveMetaConnection(1,'999991','222222','second-token');
 await f.pg.exec(META_MULTI_NUMBER_SCHEMA_SQL);
 assert.equal((await f.pool.query('SELECT count(*)::int n FROM meta_whatsapp_connections WHERE store_id=1')).rows[0].n,2);
 assert.equal((await f.service.getMetaConnection(1)).phone_number_id,'111111');
 assert.equal(await f.service.metaWindowOpen(1,'212600000001'),true);
 assert.equal(await withMetaSender(1,'222222',()=>f.service.metaWindowOpen(1,'212600000001')),false);
 assert.equal((await f.pool.query('SELECT body FROM meta_whatsapp_inbox')).rows[0].body,'Old history');
 await assert.rejects(f.service.saveMetaConnection(2,'999991','222222','steal-token'));
 await assert.rejects(f.service.getMetaConnection(2,'111111'));
 await assert.rejects(withMetaSender(1,'222222',()=>f.service.getMetaConnection(2)));
 }finally{await f.pg.close();}
});
test('same customer has independent inbox, reply windows, manual pauses, consent and send dedupe on each sender',async()=>{
 const f=await fixture();try{
 await f.service.saveMetaConnection(1,'999991','222222','second-token');
 const phone='212600000001';
 const second=await f.service.getMetaConnection(1,'222222');
 await f.inbox.recordMetaInboxMessage(second,{id:'second-message',from:phone,type:'text'},'Second channel',null,[]);
 const firstHistory=(await f.pool.query(f.inbox.META_INBOX_MESSAGES_SQL,[1,phone,null,'','111111'])).rows;
 const secondHistory=(await f.pool.query(f.inbox.META_INBOX_MESSAGES_SQL,[1,phone,null,'','222222'])).rows;
 assert.deepEqual(firstHistory.map(m=>m.text),['Old history']);assert.deepEqual(secondHistory.map(m=>m.text),['Second channel']);
 assert.equal((await f.pool.query(f.inbox.META_INBOX_CHATS_SQL,[1,'','%%','222222'])).rows[0].orderId,null);
 const outcome={};assert.equal(await withMetaSender(1,'222222',()=>f.service.sendMetaMessage(1,phone,{type:'text',text:{body:'No window'}},outcome)),false);assert.equal(f.sent.length,0);
 await f.pool.query('INSERT INTO meta_whatsapp_windows(store_id,phone,phone_number_id,last_customer_message_at) VALUES($1,$2,$3,now())',[1,phone,'222222']);
 assert.equal((await f.pool.query("SELECT state FROM meta_whatsapp_inbox WHERE message_id='second-message'")).rows[0].state,'done');
 assert.equal(await withMetaSender(1,'222222',()=>f.service.sendMetaMessage(1,phone,{type:'text',text:{body:'No grant'}})),false);
 assert.equal(await withMetaSender(1,'222222',()=>f.service.sendMetaMessage(1,phone,{type:'text',text:{body:'Manual reply'}},{manual:true})),true);
 await f.pool.query("UPDATE meta_whatsapp_connections SET ai_enabled=true WHERE phone_number_id='222222'");
 for(const senderId of ['111111','222222'])await withMetaSender(1,senderId,async()=>{
  const out={requestKey:'same-key'};assert.equal(await f.service.sendMetaMessage(1,phone,{type:'text',text:{body:'Reply '+senderId}},out),true);
  assert.equal(await f.service.sendMetaMessage(1,phone,{type:'text',text:{body:'Reply '+senderId}},{requestKey:'same-key'}),true);
 });
 assert.deepEqual(f.sent.slice(1).map(s=>s.endpoint),['111111/messages','222222/messages']);assert.deepEqual(f.sent.slice(1).map(s=>s.token),['old-token','second-token']);
 await f.pool.query("INSERT INTO meta_whatsapp_threads(store_id,phone,phone_number_id,manual_until) VALUES(1,$1,'111111',now()+interval '10 minutes')",[phone]);
 assert.equal(await withMetaSender(1,'111111',()=>f.service.metaInboxPaused(1,phone)),true);
 assert.equal(await withMetaSender(1,'222222',()=>f.service.metaInboxPaused(1,phone)),false);
 await f.pool.query("INSERT INTO meta_whatsapp_consents(store_id,phone,phone_number_id,source) VALUES(1,$1,'111111','test')",[phone]);
 assert.equal(await withMetaSender(1,'222222',()=>f.service.sendMetaMessage(1,phone,{type:'template'},{requestKey:'consent'})),false);
 await f.pool.query("UPDATE meta_whatsapp_connections SET active=false WHERE phone_number_id='222222'");
 const before=f.sent.length;assert.equal(await withMetaSender(1,'222222',()=>f.service.sendMetaMessage(1,phone,{type:'text',text:{body:'Disconnected'}})),false);assert.equal(f.sent.length,before);
 }finally{await f.pg.close();}
});
test('default and magasin choices apply to new orders while an existing conversation retains its sender',async()=>{
 const f=await fixture();try{
 await f.service.saveMetaConnection(1,'999991','222222','second-token');
 const routing=vm.runInNewContext(clean(await read('server/meta-sender-routing.ts'))+';({senderForOrder})',{pool:f.pool,currentMetaSender,withMetaSender});
 await f.pool.query("INSERT INTO meta_whatsapp_magasin_senders VALUES(1,3,'222222')");
 assert.equal(await routing.senderForOrder(1,11),'111111');
 await f.pool.query("INSERT INTO orders VALUES(12,1,3,'NEW','shopify'),(13,1,NULL,'DEFAULT','shopify')");
 assert.equal(await routing.senderForOrder(1,12),'222222');assert.equal(await routing.senderForOrder(1,13),'111111');
 await f.pool.query('UPDATE meta_whatsapp_connections SET is_default=false WHERE store_id=1');await f.pool.query("UPDATE meta_whatsapp_connections SET is_default=true WHERE phone_number_id='222222'");
 assert.equal(await routing.senderForOrder(1,11),'111111');assert.equal(await routing.senderForOrder(1,13),'222222');
 assert.equal(await routing.senderForOrder(2,11),undefined);
 await assert.rejects(f.pool.query("INSERT INTO meta_whatsapp_magasin_senders VALUES(2,2,'111111')"));
 }finally{await f.pg.close();}
});
test('concurrent asynchronous sender contexts and queued captures never bleed into one another',async()=>{
 const seen=await Promise.all(['111111','222222'].map(id=>withMetaSender(1,id,async()=>{await new Promise(setImmediate);return currentMetaSender(1);})));
 assert.deepEqual(seen,['111111','222222']);assert.equal(currentMetaSender(1),undefined);
 await withMetaSender(1,'111111',async()=>{await withoutMetaSender(async()=>{assert.equal(currentMetaSender(1),undefined);});assert.equal(currentMetaSender(1),'111111');});
 assert.throws(()=>withMetaSender(1,'../other',()=>{}));assert.throws(()=>withMetaSender(0,'111111',()=>{}));
});
test('number-management endpoints enforce tenant ownership and keep credentials private',async()=>{
 const f=await fixture();try{
 await f.service.saveMetaConnection(1,'999991','222222','second-token');
 const endpoints=new Map(),auth=()=>{},admin=()=>{},origin=()=>{};
 const app={get:(path,...handlers)=>endpoints.set('GET '+path,handlers),post:(path,...handlers)=>endpoints.set('POST '+path,handlers),use(){}};
 const api=vm.runInNewContext(clean(await read('server/meta-number-routes.ts'))+';({registerMetaNumberRoutes})',{...f.context,...f.service,requireAuth:auth,requireAdmin:admin});api.registerMetaNumberRoutes(app,origin);
 const call=async(method,path,body={})=>{let status=200,data;const res={set(){return this;},status(n){status=n;return this;},json(v){data=v;return this;}};await endpoints.get(method+' /api/automation/meta/numbers'+path).at(-1)({user:{storeId:1},body},res);return {status,data};};
 for(const [key,h] of endpoints){assert.equal(h[0],auth);if(key.startsWith('POST')){assert.equal(h[1],admin);assert.equal(h[2],origin);}}
 const listing=await call('GET','');assert.equal(listing.data.numbers.length,2);assert.doesNotMatch(JSON.stringify(listing.data),/token_cipher|old-token|second-token|other-token/);assert.deepEqual(listing.data.magasins.map(m=>m.id),[1,3]);
 assert.deepEqual(listing.data.numbers.map(n=>n.aiEnabled),[true,false]);
 assert.equal((await call('POST','/ai',{phoneNumberId:'333333',enabled:true})).status,404);
 assert.equal((await call('POST','/ai',{phoneNumberId:'222222',enabled:true})).status,200);
 assert.equal((await call('GET','')).data.numbers.find(n=>n.phoneNumberId==='222222').aiEnabled,true);
 assert.equal((await call('POST','/default',{phoneNumberId:'333333'})).status,400);
 assert.equal((await f.service.getMetaConnection(1)).phone_number_id,'111111');
 assert.equal((await call('POST','/default',{phoneNumberId:'222222'})).status,200);assert.equal((await f.service.getMetaConnection(1)).phone_number_id,'222222');
 const afterDefault=(await call('GET','')).data.numbers;
 assert.equal(afterDefault.find(n=>n.phoneNumberId==='111111').aiEnabled,false);
 assert.equal(afterDefault.find(n=>n.phoneNumberId==='222222').aiEnabled,true);
 assert.equal((await call('POST','/magasin',{magasinId:2,phoneNumberId:'222222'})).status,404);
 assert.equal((await call('POST','/magasin',{magasinId:3,phoneNumberId:'333333'})).status,400);
 assert.equal((await call('POST','/magasin',{magasinId:3,phoneNumberId:'111111'})).status,200);
 assert.equal((await call('POST','/magasin',{magasinId:3,phoneNumberId:null})).status,200);
 assert.equal((await f.pool.query('SELECT * FROM meta_whatsapp_magasin_senders')).rowCount,0);
 }finally{await f.pg.close();}
});
test('actual outbound queue captures each sender and audio mode across asynchronous work',async()=>{
 const agent=await read('server/ai-agent.ts'),source=agent.slice(agent.indexOf('const VOICE_DARIJA_STYLE ='),agent.indexOf('/* ── Data helpers'));
 const deliveries=[];let release;const hold=new Promise(r=>release=r);
 const api=vm.runInNewContext(clean(source)+';({queueWhatsApp})',{currentMetaSender,withMetaSender,withoutMetaSender,getMetaConnection:async()=>({phone_number_id:'333333'}),storeCanAutoConfirm:async()=>true,
  sendMetaVoiceReply:async(store,phone,text)=>{deliveries.push([currentMetaSender(store),phone,'voice',text]);await hold;return true;},
  sendWhatsAppMessage:async(phone,text,store)=>{deliveries.push([currentMetaSender(store),phone,'text',text]);return true;},
  setTimeout:fn=>setTimeout(fn,0),console});
 await withMetaSender(1,'111111',()=>api.queueWhatsApp(1,'212600000001','First',true));await new Promise(setImmediate);
 await withMetaSender(1,'222222',()=>api.queueWhatsApp(1,'212600000001','Second'));
 release();for(let n=0;n<20&&deliveries.length<2;n++)await new Promise(r=>setTimeout(r,5));
 assert.deepEqual(deliveries,[['111111','212600000001','voice','First'],['222222','212600000001','text','Second']]);
});

test('Meta qualification blocks private chats, preserves linked customer orders and pauses on native manual replies',async()=>{
 const f=await fixture();try {
  const phone='212600000001',job={store_id:1,phone_number_id:'111111',phone,body:'سلام خويا، شخبارك'};
  const route=await read('server/meta-whatsapp-routes.ts');
  const from=route.indexOf('async function metaJobHasSalesContext(');
  const to=route.indexOf('export async function processMetaJobs',from);
  const sales=vm.runInNewContext(clean(await read('server/whatsapp-sales-entry.ts'))+';({salesOrderFollowUp})');
  const qualified=vm.runInNewContext(clean(route.slice(from,to))+';metaJobHasSalesContext',{pool:f.pool,...sales});
  assert.equal(await qualified({...job,phone:'212600000099'}),false);
  assert.equal(await qualified({...job,phone:'212600000099',body:'كاميرا الفحص'}),false);
  assert.equal(await qualified({...job,phone:'212600000099',referral_text:'عرض كاميرا الفحص'}),true);
  assert.equal(await qualified(job),true);
  assert.equal(await qualified({...job,phone_number_id:'222222'}),false);
  await f.pool.query("UPDATE orders SET source='whatsapp' WHERE id=11");
  assert.equal(await qualified(job),false);
  await f.pool.query("UPDATE meta_whatsapp_inbox SET referral_text='عرض من الإعلان' WHERE message_id='old-message'");
  assert.equal(await qualified(job),true);
  await f.inbox.recordMetaManualEcho(await f.service.getMetaConnection(1),{to:phone,type:'text',timestamp:String(Math.floor(Date.now()/1000))});
  const {rows}=await f.pool.query("SELECT manual_until>now()+interval '23 hours' AS paused FROM meta_whatsapp_threads WHERE store_id=1 AND phone_number_id='111111' AND phone=$1",[phone]);
  assert.equal(rows[0].paused,true);
  assert.equal(await f.service.sendMetaMessage(1,phone,{type:'text',text:{body:'AI'}},{requestKey:'automation-with-dedupe'}),false);
  assert.equal(await f.service.sendMetaMessage(1,phone,{type:'text',text:{body:'Manual'}},{manual:true}),true);
 }finally{await f.pg.close();}
});
