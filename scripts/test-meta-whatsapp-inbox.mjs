import {migrateMetaFixture} from './meta-multi-number-fixture.mjs';
import {currentMetaSender,withMetaSender,withoutMetaSender} from '../server/meta-sender-context.ts';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
import vm from 'node:vm';
import {PGlite} from '@electric-sql/pglite';
const read=p=>readFile(new URL('../'+p,import.meta.url),'utf8');
const clean=s=>stripTypeScriptTypes(s.replace(/^import\s[\s\S]*?from\s+['"][^'"]+['"];?\n/gm,''),{mode:'transform'}).replace(/^export /gm,'');
const core=vm.runInNewContext(clean(await read('server/meta-whatsapp-core.ts'))+';({metaPhone,MetaApiError,metaAiAllowed})',{process:{env:{}}});
const schema=vm.runInNewContext(clean(await read('server/meta-whatsapp-schema.ts'))+';META_WHATSAPP_SCHEMA_SQL');
async function fixture(){
 const pg=new PGlite();await pg.exec(`CREATE TABLE stores(id int PRIMARY KEY);INSERT INTO stores VALUES(91),(92);
 CREATE TABLE orders(id int PRIMARY KEY,store_id int,order_number text,source text);
 CREATE TABLE ai_conversations(id int PRIMARY KEY,store_id int,order_id int,customer_phone text,customer_name text,created_order_id int,status text,last_message text,last_message_at timestamptz DEFAULT now(),created_at timestamptz DEFAULT now());
 INSERT INTO orders VALUES(1,91,'SITE-123','shopify'),(2,92,'SECRET-456','shopify');
 INSERT INTO ai_conversations(id,store_id,order_id,customer_phone,customer_name) VALUES(1,91,1,'0612345678','Site buyer'),(2,92,2,'0612345678','Foreign buyer');`);
 await pg.exec(schema);await pg.exec(schema);
 const pool={query:async(sql,args)=>{const r=await pg.query(sql,args);return {...r,rowCount:r.affectedRows || r.rows.length};}};
 await pool.query(`INSERT INTO meta_whatsapp_connections(store_id,waba_id,phone_number_id,token_cipher,active) VALUES(91,'999991','111111','token91',true),(92,'999992','222222','token92',true)`);await migrateMetaFixture(pg);
 const sent=[],events=[];let uncertain=false;
 const context={currentMetaSender,withMetaSender,...core,pool,decrypt:t=>t,broadcastToStore:(...args)=>events.push(args),metaGraph:async(token,endpoint,options)=>{
  sent.push({token,endpoint,options});if(uncertain)throw new core.MetaApiError(0,true);return {messages:[{id:'sent-'+sent.length}]};
 },Date,console,Buffer,URL,AbortSignal,process:{env:{}}};
 const service=vm.runInNewContext(clean(await read('server/meta-whatsapp-service.ts'))+';({sendMetaMessage,getMetaConnection,metaWindowOpen,metaInboxPaused})',context);
 const mounted=new Map(),middleware=new Map();const app={get:(url,...handlers)=>{mounted.set('GET '+url,handlers.at(-1));middleware.set('GET '+url,handlers);},post:(url,...handlers)=>{mounted.set('POST '+url,handlers.at(-1));middleware.set('POST '+url,handlers);}};
 const auth=()=>{},origin=()=>{};
 const api=vm.runInNewContext(clean(await read('server/meta-whatsapp-inbox.ts'))+';({recordMetaInboxMessage,registerMetaInboxRoutes})',{...context,...service,requireAuth:auth});
 api.registerMetaInboxRoutes(app,origin);
 const call=async(method,url,{store=91,query={},body={},params={}}={})=>{
  let status=200,data;const res={set(){return this;},status(n){status=n;return this;},json(v){data=JSON.parse(JSON.stringify(v));return this;},end(){},send(v){data=v;return this;}};
  await withMetaSender(store,store===91?'111111':'222222',()=>mounted.get(method+' '+url)({user:{storeId:store},query,body,params},res));return {status,data};
 };
 let seq=0;const record=async(phone='212601687137',store=91,extra={})=>api.recordMetaInboxMessage({store_id:store,phone_number_id:store===91?'111111':'222222'},{id:'msg-'+(++seq),from:phone,type:'text',...extra},extra.type&&extra.type!=='text'?null:'Salam',null,[{wa_id:phone,profile:{name:store===91?'Own contact':'Foreign contact'}}]);
 return {pg,pool,service,api,call,record,sent,events,middleware,auth,origin,setUncertain:v=>uncertain=v};
}
test('raw inbound inbox works without AI, isolates tenants, deduplicates and distinguishes website context',async()=>{
 const f=await fixture();try{
 await f.record();await f.record('212612345678');await f.record('212601687137',92);
 const message={id:'dedupe',from:'212601687137',type:'image',image:{id:'444444',mime_type:'image/jpeg',caption:'Product'}};
 await f.api.recordMetaInboxMessage({store_id:91,phone_number_id:'111111'},message,null,null,[]);await f.api.recordMetaInboxMessage({store_id:91,phone_number_id:'111111'},message,null,null,[]);
 await f.pool.query("INSERT INTO orders VALUES(3,91,'WA-3',' WhatsApp '),(4,91,'FAILED-4','woocommerce')");
 await f.pool.query("INSERT INTO ai_conversations(id,store_id,order_id,created_order_id,customer_phone,customer_name,meta_phone_number_id,status,last_message) VALUES(3,91,NULL,3,'212601687137','Direct buyer','111111','confirmed',NULL),(4,91,4,NULL,'0612345680','Site buyer','111111','send_failed','Modèle indisponible')");
 const chats=await f.call('GET','/api/automation/meta/inbox/chats');assert.equal(chats.status,200);assert.equal(chats.data.chats.length,3);
 const failed=chats.data.chats.find(c=>c.id==='212612345680');
 assert.equal(failed.confirmationError,'Modèle indisponible');assert.equal(failed.orderNumber,'FAILED-4');assert.equal(failed.unreadCount,0);
 assert.equal((await f.call('GET','/api/automation/meta/inbox/messages',{query:{phone:failed.id}})).status,200);
 const direct=chats.data.chats.find(c=>c.id==='212601687137'),site=chats.data.chats.find(c=>c.id==='212612345678');
 assert.equal(direct.origin,'direct');assert.equal(direct.orderNumber,'WA-3');assert.equal(direct.unreadCount,2);assert.equal(direct.name,'Own contact');assert.equal(site.origin,'order');assert.equal(site.orderNumber,'SITE-123');
 const foreign=await f.call('GET','/api/automation/meta/inbox/chats',{query:{search:'Foreign'}});assert.equal(foreign.data.chats.length,0);
 const scoped=await f.call('GET','/api/automation/meta/inbox/chats',{store:92});assert.equal(scoped.data.chats.length,1);assert.equal(scoped.data.chats[0].name,'Foreign contact');
 assert.equal((await f.pool.query('SELECT count(*)::int n FROM orders')).rows[0].n,4);
 assert.equal((await f.pool.query("SELECT state FROM meta_whatsapp_inbox WHERE message_id='dedupe'")).rows[0].state,'done');
 assert.equal(f.events.filter(e=>e[0]===91).length,3);
 await f.record('212600000003',91,{referral:{source_type:'ad',headline:'ماكينة تنعيم الجدران',body:'عرض اليوم'}});
 await f.record('212600000004',91,{referral:{source_type:'post',headline:'Untrusted non-ad hint'}});
 assert.equal((await f.pool.query("SELECT referral_text FROM meta_whatsapp_inbox WHERE phone='212600000003'")).rows[0].referral_text,'ماكينة تنعيم الجدران\nعرض اليوم');
 assert.equal((await f.pool.query("SELECT referral_text FROM meta_whatsapp_inbox WHERE phone='212600000004'")).rows[0].referral_text,null);
 for(const [method,handlers]of f.middleware){assert.equal(handlers[0],f.auth);if(method.startsWith('POST'))assert.equal(handlers[1],f.origin);}
 }finally{await f.pg.close();}
});
test('history, unread read-through, stable same-timestamp pagination and media ownership',async()=>{
 const f=await fixture();try{
 await f.record();await f.record('212600000002',92,{type:'image',image:{id:'999999',mime_type:'image/jpeg'}});
 const first=await f.call('GET','/api/automation/meta/inbox/messages',{query:{phone:'212601687137'}});assert.equal(first.status,200);assert.equal(first.data.messages.length,1);

 await f.call('POST','/api/automation/meta/inbox/read',{body:{phone:'212601687137',through:first.data.readThrough}});
 assert.equal((await f.call('GET','/api/automation/meta/inbox/chats')).data.chats[0].unreadCount,0);
 await f.record();assert.equal((await f.call('GET','/api/automation/meta/inbox/chats')).data.chats[0].unreadCount,1);
 await f.call('POST','/api/automation/meta/inbox/read',{body:{phone:'212601687137',through:'2000-01-01'}});
 assert.equal((await f.call('GET','/api/automation/meta/inbox/chats')).data.chats[0].unreadCount,1);
 assert.equal((await f.call('GET','/api/automation/meta/inbox/messages',{query:{phone:'212600000002'}})).status,404);
 assert.equal((await f.call('GET','/api/automation/meta/inbox/media/:id',{params:{id:'999999'}})).status,404);
 await f.pool.query(`INSERT INTO meta_whatsapp_inbox(message_id,store_id,phone,body,created_at,phone_number_id) SELECT 'bulk-'||n,91,'212601687137','History','2026-01-01T12:00:00.123456Z'::timestamptz,'111111' FROM generate_series(1,105) n`);
 const a=(await f.call('GET','/api/automation/meta/inbox/messages',{query:{phone:'212601687137'}})).data;
 const b=(await f.call('GET','/api/automation/meta/inbox/messages',{query:{phone:'212601687137',before:a.before,beforeId:a.beforeId}})).data;
 assert.equal(a.messages.length,100);assert.equal(b.messages.length,7);assert.equal(new Set([...a.messages,...b.messages].map(m=>m.id)).size,107);
 assert.equal(a.hasMore,true);assert.equal(b.hasMore,false);
 }finally{await f.pg.close();}
});
test('manual sends enforce window and ownership, persist body, dedupe and pause only their thread',async()=>{
 const f=await fixture();try{
 await f.record();const body={phone:'212601687137',message:'Wa3likom salam',requestId:'11111111-1111-4111-8111-111111111111'};
 assert.equal((await f.call('POST','/api/automation/meta/inbox/messages',{body})).status,409);assert.equal(f.sent.length,0);
 await f.pool.query("INSERT INTO meta_whatsapp_windows(store_id,phone,last_customer_message_at,phone_number_id) VALUES(91,'212601687137',now(),'111111'),(91,'212612345678',now(),'111111'),(92,'212601687137',now(),'222222')");
 assert.equal((await f.call('POST','/api/automation/meta/inbox/messages',{store:92,body})).status,404);
 assert.equal((await f.call('POST','/api/automation/meta/inbox/messages',{body:{...body,message:''}})).status,400);
 assert.equal((await f.call('POST','/api/automation/meta/inbox/messages',{body})).status,200);
 assert.equal((await f.call('POST','/api/automation/meta/inbox/messages',{body})).status,200);assert.equal(f.sent.length,1);
 assert.equal(f.sent[0].token,'token91');assert.equal(f.sent[0].endpoint,'111111/messages');
 const history=(await f.call('GET','/api/automation/meta/inbox/messages',{query:{phone:body.phone}})).data.messages;
 assert.equal(history.at(-1).text,'Wa3likom salam');assert.equal(history.at(-1).role,'agent');
 assert.equal(await f.service.sendMetaMessage(91,body.phone,{type:'text',text:{body:'Auto'}}),false);
 assert.equal(await f.service.sendMetaMessage(91,'212612345678',{type:'text',text:{body:'Other'}}),true);
 assert.equal(await f.service.sendMetaMessage(92,body.phone,{type:'text',text:{body:'Tenant92'}}),true);
 await f.pool.query("UPDATE meta_whatsapp_threads SET manual_until=now()-interval '1 minute'");
 assert.equal(await f.service.sendMetaMessage(91,body.phone,{type:'text',text:{body:'Resumed'}}),true);
 f.setUncertain(true);const uncertain={...body,requestId:'22222222-2222-4222-8222-222222222222'};
 assert.equal((await f.call('POST','/api/automation/meta/inbox/messages',{body:uncertain})).status,409);const count=f.sent.length;
 assert.equal((await f.call('POST','/api/automation/meta/inbox/messages',{body:uncertain})).status,409);assert.equal(f.sent.length,count);
 }finally{await f.pg.close();}
});
