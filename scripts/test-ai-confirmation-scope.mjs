import {currentMetaSender,withMetaSender} from '../server/meta-sender-context.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';
import { drizzle } from 'drizzle-orm/pglite';
import { pgTable, serial, integer, text, jsonb, boolean } from 'drizzle-orm/pg-core';
import { eq, and, asc, sql, inArray } from 'drizzle-orm';
import { PGlite } from '@electric-sql/pglite';
import { z } from 'zod';
const read = p => readFile(new URL('../' + p, import.meta.url), 'utf8');
const strip = s => stripTypeScriptTypes(s, { mode: 'transform' });
const asModule = s => import('data:text/javascript;base64,' + Buffer.from(strip(s)).toString('base64'));
const {requestsVoiceReply}=await asModule(await read('server/ai-order-guards.ts'));
const { aiSourceMatches, aiProductsMatch } = await asModule(await read('shared/ai-order-scope.ts'));
const orders = pgTable('orders', { id: serial('id').primaryKey(), storeId: integer('store_id'), status: text('status'), source: text('source'), customerPhone: text('customer_phone'), customerName: text('customer_name'), magasinId:integer('magasin_id') });
const products = pgTable('products', { id: serial('id').primaryKey(), storeId: integer('store_id') });
const orderItems = pgTable('order_items', { id: serial('id').primaryKey(), orderId: integer('order_id'), productId: integer('product_id') });
const aiSettings = pgTable('ai_settings', { storeId: integer('store_id').primaryKey(), scopeMode: text('scope_mode'), enabled: integer('enabled'), enabledProductIds: jsonb('enabled_product_ids'), systemPrompt: text('system_prompt'), greenApiInstanceId:text('green_api_instance_id'), greenApiApiToken:text('green_api_api_token'), openrouterApiKey:text('openrouter_api_key'), openaiApiKey:text('openai_api_key') });
const whatsappAutoSettings = pgTable('whatsapp_auto_settings', {
  storeId: integer('store_id').primaryKey(), aiConfirmation: boolean('ai_confirmation'),
  recoveryMessages: boolean('recovery_messages'), marketingAuto: boolean('marketing_auto'),
});
const aiConversations = pgTable('ai_conversations', { metaPhoneNumberId:text('meta_phone_number_id'), id: serial('id').primaryKey(), storeId: integer('store_id'), orderId: integer('order_id'), customerPhone: text('customer_phone'), customerName: text('customer_name'), status: text('status'), lastMessage: text('last_message'), isNewLead: integer('is_new_lead'), isManual: integer('is_manual'), conversationStep: integer('conversation_step') });
const source = await read('server/ai-agent.ts');
const triggerSource = source.slice(source.indexOf('async function reserveAiOutreach('), source.indexOf('/* ═════════', source.indexOf('export async function triggerAIForNewOrder(')));
const jobSource = (await read('server/ai-confirmation-job.ts')).split('\n').filter(l => !l.startsWith('import ')).join('\n');
async function setup() {
  const pg = new PGlite();
  await pg.exec(`CREATE TABLE orders(id serial PRIMARY KEY,store_id int,status text,source text,customer_phone text,customer_name text,magasin_id int);
    CREATE TABLE products(id serial PRIMARY KEY,store_id int);
    CREATE TABLE order_items(id serial PRIMARY KEY,order_id int,product_id int);
    CREATE TABLE meta_whatsapp_connections(store_id int,active boolean,is_default boolean,phone_number_id text,ai_enabled boolean);CREATE TABLE meta_whatsapp_magasin_senders(store_id int,magasin_id int,phone_number_id text);
 CREATE TABLE ai_settings(store_id int PRIMARY KEY,scope_mode text,enabled int,enabled_product_ids jsonb,system_prompt text,green_api_instance_id text,green_api_api_token text,openrouter_api_key text,openai_api_key text);
    CREATE TABLE ai_conversations(id serial PRIMARY KEY,store_id int,order_id int,customer_phone text,customer_name text,status text,is_new_lead int DEFAULT 0,is_manual int,conversation_step int,meta_phone_number_id text,last_message text);
    CREATE TABLE ai_logs(id serial PRIMARY KEY,store_id int,order_id int,meta_phone_number_id text,message text);`);
  await pg.exec('CREATE TABLE stores(id int PRIMARY KEY); INSERT INTO stores VALUES (91), (92)');
  await pg.exec(await read('migrations/2026_12_06_whatsapp_auto_settings.sql'));
  await pg.exec(await read('migrations/2026_10_28_ai_confirmation_candidates.sql'));
  await pg.exec("INSERT INTO meta_whatsapp_connections VALUES (91,true,true,'111111',NULL)");
  const db = drizzle(pg), sent = [], logs = [], lockSql = [];
  const autoSettingsSource = (await read('server/whatsapp-auto-settings.ts')).replace(/^import .*;$/gm, '').replaceAll('export ', '');
  const autoSettings = vm.runInNewContext(strip(autoSettingsSource + '\n({getWaAutoSettings,saveWaAutoSettings})'),
    { db, eq, aiSettings, whatsappAutoSettings });
  const storage = {
    getAiSettings: async storeId => (await db.select().from(aiSettings).where(eq(aiSettings.storeId, storeId)))[0],
    createAiLog: async v => logs.push(v), updateAiConversationLastMessage: async (id,lastMessage) => db.update(aiConversations).set({lastMessage}).where(eq(aiConversations.id,id)),
    getPhoneOrderCount: async () => 1,
  };
  // PGlite serializes transactions but has no advisory-lock extension. Keep
  // every actual reservation query; intercept only the PostgreSQL lock call.
  const triggerDb = new Proxy(db, { get(target, prop) {
    if (prop === 'transaction') return fn => db.transaction(tx => fn(new Proxy(tx, { get(t, k) {
      if (k === 'execute') return async q => { lockSql.push(q); return []; };
      return typeof t[k] === 'function' ? t[k].bind(t) : t[k];
    } })));
    return typeof target[prop] === 'function' ? target[prop].bind(target) : target[prop];
  } });
  const ctx = { ...autoSettings, currentMetaSender,withOrderMetaSender:async(store,order,run)=>run(),db: triggerDb, storage, orders, orderItems, aiConversations, eq, and, sql,
    aiSourceMatches, aiProductsMatch, console: { log(){}, warn(){}, error(e){ throw new Error(e); } },
    getMetaConnection:async()=>null, storeCanAutoConfirm: async () => true, getOrderContext: async () => ({ productName:'Test' }),
    getStoreName: async () => 'Test store', broadcastToStore(){}, queueWhatsApp: async (...args) => sent.push(args), sendWhatsAppButtons: async () => false, sendWhatsAppMessage: async (...args) => { sent.push(args); return true; }, Date };
  const trigger = vm.runInNewContext(strip(triggerSource.replace('export ', '') + '\ntriggerAIForNewOrder'), ctx);
  const batch = vm.runInNewContext(strip(jobSource.replaceAll('export ', '') + '\nrunAiConfirmationBatch'), { db, orders, orderItems, aiSettings, aiConversations, whatsappAutoSettings, eq, and, asc, sql, triggerAIForNewOrder: trigger });
  let next = 0;
  return { pg, db, storage, sent, logs, trigger, batch, ctx, lockSql, triggerDb, autoSettings,
    setting: data => db.insert(aiSettings).values({ storeId:91, enabled:1, scopeMode:'all_sources', enabledProductIds:[], greenApiInstanceId:'71070000001',greenApiApiToken:'test-green',openrouterApiKey:'test-ai', ...data }).onConflictDoUpdate({ target:aiSettings.storeId, set:Object.keys(data).length ? data : {enabled:1} }),
    add: async (data = {}, ids = [10]) => {
      const [row] = await db.insert(orders).values({ storeId:91, status:'nouveau', source:'wordpress', customerPhone:`+21260000${String(++next).padStart(4,'0')}`, customerName:'Client', ...data }).returning();
      for (const id of ids) await db.insert(orderItems).values({ orderId:row.id, productId:id });
      return row;
    },
  };
}

test('source and product policies intersect, including unknown product IDs', () => {
  assert.equal(aiSourceMatches('whatsapp_only',' WhatsApp '), true);
  assert.equal(aiSourceMatches('whatsapp_only','shopify'), false);
  assert.equal(aiSourceMatches('non_whatsapp','whatsapp'), false);
  for (const source of ['wordpress','shopify','gsheets','manual','import']) assert.equal(aiSourceMatches('non_whatsapp',source), true);
  assert.equal(aiSourceMatches('invalid','wordpress'), false);
  assert.equal(aiProductsMatch([10],[null]), false);
  assert.equal(aiProductsMatch([10],[11,10]), true);
  assert.equal(aiProductsMatch([], [null]), true);
});

test('settings PUT and GET persist each source; partial saves retain product selection and reject invalid/foreign IDs', async () => {
  const t = await setup();
  try {
    await t.db.insert(products).values([{id:10,storeId:91},{id:11,storeId:92}]);
    // Use the production storage upsert too, with its dynamic schema import
    // substituted by the same actual table binding used by the test DB.
    const storageSource = await read('server/storage.ts');
    const a = storageSource.indexOf('  async upsertAiSettings('), b = storageSource.indexOf('  // ── Recovery Settings', a);
    const upsert = storageSource.slice(a,b).replace('    const { aiSettings } = await import("@shared/schema");','');
    t.storage.upsertAiSettings = vm.runInNewContext(strip('({' + upsert + '})'), { db:t.triggerDb, aiSettings, eq, sql, Date }).upsertAiSettings;
    const routes = new Map(), app = { get:(p,auth,h)=>routes.set('GET '+p,h), put:(p,auth,h)=>routes.set('PUT '+p,h) };
    const r = await read('server/routes.ts');
    const handlers = r.slice(r.indexOf('  app.get("/api/automation/ai-settings"'),r.indexOf('  /* ── Nouveau orders for AI'));
    vm.runInNewContext(strip(handlers), { app, requireAuth(){},getMetaConnection:async()=>null, storage:t.storage, db:t.db, products, and, eq, inArray });
    const call = async (method, body={}) => { let status=200, value; const res={status(n){status=n;return this},json(v){value=JSON.parse(JSON.stringify(v));return this}}; await routes.get(method+' /api/automation/ai-settings')({user:{storeId:91},body},res); return {status,value}; };
    for (const scopeMode of ['whatsapp_only','all_sources','non_whatsapp']) {
      assert.equal((await call('PUT',{scopeMode,enabledProductIds:[10]})).status,200);
      assert.equal((await call('GET')).value.scopeMode,scopeMode);
    }
    await call('PUT',{scopeMode:'all_sources'});
    assert.deepEqual((await call('GET')).value.enabledProductIds,[10]);
    for (const body of [{scopeMode:'invalid'},{enabledProductIds:['10']},{enabledProductIds:[11]},{enabledProductIds:[null]},{enabledProductIds:[-1]}]) assert.equal((await call('PUT',body)).status,400);
    assert.equal((await call('GET')).value.scopeMode,'all_sources');
  } finally { await t.pg.close(); }
});

test('outreach uses persisted source, status and all items; caller product hints cannot bypass selection', async () => {
  const t = await setup(); try {
    await t.setting({scopeMode:'non_whatsapp',enabledProductIds:[10]});
    const allowed = await t.add({},[11,10]);
    const excluded = [await t.add({},[11]),await t.add({},[null]),await t.add({source:'whatsapp'}),await t.add({status:'confirme'}),await t.add({storeId:92})];
    for (const row of excluded) await t.trigger(91,row.id,row.customerPhone,row.customerName,10);
    assert.equal(t.sent.length,0);
    await t.trigger(91,allowed.id,'wrong-phone','Wrong name',11);
    assert.equal(t.sent.length,1);assert.equal(t.sent[0][0],allowed.customerPhone);
  } finally { await t.pg.close(); }
});

test('concurrent triggers reserve one conversation; completed/closed orders are never restarted', async () => {
  const t = await setup(); try {
    await t.setting({});const row = await t.add();
    await Promise.all(Array.from({length:4},()=>t.trigger(91,row.id,row.customerPhone,row.customerName)));
    assert.equal(t.sent.length,1);assert.ok(t.lockSql.length);
    assert.equal((await t.db.select().from(aiConversations)).length,1);
    await t.db.update(aiConversations).set({status:'closed'});
    await t.trigger(91,row.id,row.customerPhone,row.customerName);
    await t.batch();assert.equal(t.sent.length,1);
  } finally { await t.pg.close(); }
});

test('worker starts existing and incoming Nouveaux automatically, bounded to five per store and respecting source/product intersection', async () => {
  const t = await setup(); try {
    await t.setting({scopeMode:'whatsapp_only',enabledProductIds:[10]});
    for(let i=0;i<7;i++) await t.add({source:'whatsapp'});
    await t.add({source:'whatsapp'},[11]);await t.add({source:'whatsapp'},[null]);await t.add({source:'shopify'});
    await t.add({source:'whatsapp',storeId:92});
    await t.batch();assert.equal(t.sent.length,5);
    await t.batch();assert.equal(t.sent.length,7);
    await t.batch();assert.equal(t.sent.length,7);
    await t.add({source:'whatsapp'});await t.batch();assert.equal(t.sent.length,8);
    await t.setting({enabled:0});await t.add({source:'whatsapp'});await t.batch();assert.equal(t.sent.length,8);
  } finally { await t.pg.close(); }
});

test('worker retries only the historical local block, once, under the original sender', async () => {
  const t = await setup();
  try {
    await t.setting({});
    t.storage.updateAiConversationStatus = async (id,status) => t.db.update(aiConversations).set({status}).where(eq(aiConversations.id,id));
    t.ctx.getMetaConnection = async () => ({phone_number_id:'111111'});
    t.ctx.getStoreName = async (_store, order) => order ? 'souk199' : 'Promomarkett';
    t.ctx.getOrderContext = async () => ({ productName:'Test', productId:10, descriptionDarija:'كابل مرن', productVideoUrls:['product.mp4'] });
    const queued = [];
    t.ctx.queueMetaContent = async (...args) => { queued.push(args); };
    t.ctx.metaWindowOpen = async () => false;
    t.ctx.sendMetaOrderTemplate = async (store,phone,parameters,_outcome,orderId) => {
      t.sent.push({store,phone,parameters,orderId});
      return true;
    };
    t.ctx.sendWhatsAppMessage = async () => { throw new Error('A closed window must use the approved order template'); };
    const oldError = 'Enregistrez l’accord du destinataire avant le premier message WhatsApp.';
    const seed = async (data,message,sender='111111') => {
      const order = await t.add(data);
      await t.db.insert(aiConversations).values({storeId:91,orderId:order.id,customerPhone:order.customerPhone,status:'send_failed',metaPhoneNumberId:sender});
      await t.pg.query('INSERT INTO ai_logs(store_id,order_id,meta_phone_number_id,message) VALUES (91,$1,$2,$3)',[order.id,sender,message]);
      return order;
    };
    const target = await t.add({source:'woocommerce'});
    await t.db.insert(aiConversations).values([
      {storeId:91,orderId:target.id,customerPhone:target.customerPhone,status:'closed',metaPhoneNumberId:'111111'},
      {storeId:91,orderId:target.id,customerPhone:target.customerPhone,status:'send_failed',metaPhoneNumberId:'111111'},
    ]);
    await t.pg.query("INSERT INTO ai_logs(store_id,order_id,meta_phone_number_id,message) VALUES (91,$1,'111111',$2)",[target.id,oldError]);
    await seed({source:'woocommerce'},'Message possibly accepted');
    await seed({source:'woocommerce',status:'confirmed'},oldError);
    await seed({source:'woocommerce'},oldError,'222222');
    await t.autoSettings.saveWaAutoSettings(91,{aiConfirmation:false});
    await withMetaSender(91,'111111',()=>t.batch());
    assert.equal(t.sent.length,0);
    await t.autoSettings.saveWaAutoSettings(91,{aiConfirmation:true});
    await withMetaSender(91,'111111',()=>Promise.all([t.batch(),t.batch()]));
    assert.deepEqual(t.sent.map(x=>[x.store,x.phone,x.parameters[0],x.orderId]),[[91,target.customerPhone,'souk199',target.id]]);
    assert.equal(t.sent[0].parameters[5], 'Test · كابل مرن');
    assert.ok(!t.sent[0].parameters.some(value => /tajergrow\.com|product-preview/.test(value)));
    assert.ok(queued.some(args => args[3] === 'video' && args[4] === 'product.mp4'));
    await withMetaSender(91,'111111',()=>t.batch());
    assert.equal(t.sent.length,1);
    const preflight = await seed({source:'woocommerce'},oldError);
    let attempts=0;
    t.ctx.sendMetaOrderTemplate=async()=>{attempts++;return false;};
    await withMetaSender(91,'111111',()=>t.batch());
    await withMetaSender(91,'111111',()=>t.batch());
    assert.equal(attempts,1);
    assert.equal((await t.db.select().from(aiConversations).where(eq(aiConversations.orderId,preflight.id)))[0].status,'send_failed');
  } finally { await t.pg.close(); }
});

test('durable auto settings preserve independent switches and both new-order entry points honor them', async () => {
  const t = await setup();
  try {
    await t.setting({scopeMode:'all_sources',enabledProductIds:[10]});
    assert.equal((await t.autoSettings.getWaAutoSettings(91)).aiConfirmation,true);
    const source = await read('server/routes.ts');
    const routes = new Map();
    const app = {
      get:(url,_auth,handler)=>routes.set('GET '+url,handler),
      post:(url,_auth,handler)=>routes.set('POST '+url,handler),
    };
    vm.runInNewContext(strip(source.slice(source.indexOf('  const waAutoSettingsInput'),source.indexOf("  app.post('/api/debug/ameex-test'"))),
      {app,z,requireAuth(){},console,...t.autoSettings});
    const request = async (method,storeId,body={}) => {
      let code=200, value;
      const response={status(n){code=n;return this},json(data){value=data;return this}};
      await routes.get(method+' /api/whatsapp/auto-settings')({body,user:{storeId}},response);
      return {code,value};
    };
    await Promise.all([
      request('POST',91,{aiConfirmation:false}),
      request('POST',91,{recoveryMessages:true}),
      request('POST',91,{marketingAuto:true}),
    ]);
    assert.equal((await request('POST',91,{aiConfirmation:'true'})).code,400);
    assert.deepEqual({...((await request('GET',91)).value)}, {aiConfirmation:false,recoveryMessages:true,marketingAuto:true});
    assert.equal((await request('GET',92)).value.recoveryMessages,false);

    const website = await t.add({source:'woocommerce'});
    const whatsApp = await t.add({source:'whatsapp'});
    await t.trigger(91,website.id,website.customerPhone,website.customerName);
    await t.batch();
    assert.equal(t.sent.length,0);
    await request('POST',91,{aiConfirmation:true});
    await t.trigger(91,website.id,website.customerPhone,website.customerName);
    await t.batch();
    assert.deepEqual(t.sent.map(message=>message[0]),[website.customerPhone,whatsApp.customerPhone]);
    assert.equal((await request('GET',91)).value.marketingAuto,true);
  } finally { await t.pg.close(); }
});

test('active conversations are preserved across local/international phone formats; other eligible orders still progress', async () => {
  const t=await setup();try {
    await t.setting({});const first=await t.add({customerPhone:'0661112233'});
    await t.trigger(91,first.id,first.customerPhone,first.customerName);
    const next=await t.add({customerPhone:'+212661112233'});await t.add();
    await t.batch();assert.equal(t.sent.length,2);
    assert.equal((await t.db.select().from(aiConversations).where(eq(aiConversations.orderId,next.id))).length,0);
  }finally{await t.pg.close();}
});

test('orphaned and completed order chats cannot block a new eligible order in either intake path', async () => {
 for (const path of ['trigger', 'worker']) {
  const t = await setup(); try {
   await t.setting({});
   const phone = '+212632595440';
   const completed = await t.add({customerPhone: phone, status: 'confirme'});
   const cancelled = await t.add({customerPhone: phone, status: 'annulé'});
   const foreign = await t.add({customerPhone: phone, storeId: 92});
   for (const orderId of [null, 999999, completed.id, cancelled.id, foreign.id]) {
    await t.db.insert(aiConversations).values({storeId: 91, orderId, customerPhone: '0632595440', status: 'active'});
   }
   const next = await t.add({customerPhone: phone});
   if (path === 'trigger') await t.trigger(91, next.id, phone, next.customerName);
   else await t.batch();
   assert.equal(t.sent.length, 1, path);
   await t.batch();
   assert.equal(t.sent.length, 1, 'no duplicate after reservation');
   const conversations = await t.db.select().from(aiConversations);
   assert.equal(conversations.length, 6, 'history retained');
   assert.equal(conversations.at(-1).orderId, next.id);
  } finally { await t.pg.close(); }
 }
});

test('genuine active leads and existing Nouveau orders still reserve the phone', async () => {
 for (const kind of ['lead', 'order']) {
  const t = await setup(); try {
   await t.setting({});
   const phone = '+212632595440';
   const old = kind === 'order' ? await t.add({customerPhone: phone}) : null;
   await t.db.insert(aiConversations).values({storeId: 91, orderId: old?.id ?? null,
    customerPhone: '0632595440', status: 'active', isNewLead: kind === 'lead' ? 1 : 0});
   const next = await t.add({customerPhone: phone});
   await t.trigger(91, next.id, phone, next.customerName);
   await t.batch();
   assert.equal(t.sent.length, 0, kind);
   assert.equal((await t.db.select().from(aiConversations)).length, 1);
  } finally { await t.pg.close(); }
 }
});

test('excluded incoming replies stay visible in Live Chat and cannot confirm through an old active conversation', async () => {
  const t=await setup();try {
    const start=source.indexOf('export async function handleIncomingMessage(');
    const end=source.indexOf('\nexport ',start+1);
    const incomingSource=source.slice(start,end<0?undefined:end);
    const row=await t.add();const conv={id:50,storeId:91,orderId:row.id,isManual:0};
    t.storage.getActiveAiConversationByPhone=async()=>conv;
    let keyChecks=0;
    const handler=vm.runInNewContext(strip(incomingSource.replace('export ','')+'\nhandleIncomingMessage'), {...t.ctx, requestsVoiceReply, storeCanAutoConfirm:async()=>{keyChecks++;return false}});
    for(const setting of [{enabled:0},{enabled:1,scopeMode:'whatsapp_only'},{scopeMode:'all_sources',enabledProductIds:[11]}]) {
      await t.setting(setting);await handler(91,row.customerPhone,'واخا');
    }
    assert.equal(t.logs.filter(v=>v.role==='user').length,3);
    assert.equal(keyChecks,0);assert.equal(t.sent.length,0);
    assert.equal((await t.db.select().from(orders))[0].status,'nouveau');
  }finally{await t.pg.close();}
});

test('failed outreach is not logged as sent; explicit retry sends the order summary and configured media',async()=>{
 const t=await setup();try{
  await t.setting({});const row=await t.add();
  t.storage.updateAiConversationStatus=async(id,status)=>t.db.update(aiConversations).set({status}).where(eq(aiConversations.id,id));
  t.ctx.sendWhatsAppMessage=async()=>false;
  await t.trigger(91,row.id,row.customerPhone,row.customerName);
  assert.equal(t.logs.filter(x=>x.role==='assistant').length,0);
  assert.equal((await t.db.select().from(aiConversations))[0].status,'send_failed');
  const media=[];
  t.ctx.getOrderContext=async()=>({productName:'Test product',descriptionDarija:'Configured description',productImageUrls:['image'],productVideoUrls:['video'],productAudioUrls:['audio']});
  t.ctx.sendWhatsAppMessage=async(phone,message)=>{media.push(message);return true};
  t.ctx.sendWhatsAppImage=async(phone,url)=>{media.push(url);return true};
  t.ctx.sendWhatsAppFile=async(phone,url)=>{media.push(url);return true};
  await t.trigger(91,row.id,row.customerPhone,row.customerName,undefined,true);
  assert.match(media[0],/السلام عليكم،/);assert.match(media[0],/الهاتف:/);
  assert.doesNotMatch(media[0],/سيدي|لالة|تبارك/);
  assert.deepEqual(media.slice(1),['Configured description','image','video','audio']);
  assert.equal((await t.db.select().from(aiConversations)).length,1);
 }finally{await t.pg.close();}
});


test('new orders include all three reply buttons without sending a duplicate text',async()=>{
 const t=await setup();try{
  await t.setting({});const row=await t.add();const buttons=[];
  t.ctx.sendWhatsAppButtons=async(phone,body,options,store)=>{buttons.push({phone,body,options,store});return true};
  await t.trigger(91,row.id,row.customerPhone,row.customerName);
  assert.equal(buttons.length,1);assert.equal(buttons[0].store,91);
  assert.deepEqual(JSON.parse(JSON.stringify(buttons[0].options.map(b=>b.text))),['تأكيد الطلب','تعديل المعلومات','إلغاء الطلب']);
  assert.equal(t.sent.length,0);
 }finally{await t.pg.close();}
});

test('uncertain button delivery never falls back to a duplicate text',async()=>{
 const t=await setup();try{
  await t.setting({});const row=await t.add();
  t.storage.updateAiConversationStatus=async(id,status)=>t.db.update(aiConversations).set({status}).where(eq(aiConversations.id,id));
  t.ctx.sendWhatsAppButtons=async(_phone,_body,_options,_store,_header,_footer,outcome)=>{
   outcome.uncertain=true;outcome.error='Résultat incertain';return false;
  };
  await t.trigger(91,row.id,row.customerPhone,row.customerName);
  assert.equal(t.sent.length,0);
  assert.equal(t.logs.filter(l=>l.role==='assistant').length,0);
  assert.equal(t.logs.at(-1).message,'Résultat incertain');
 }finally{await t.pg.close();}
});
test('outreach reserves the same customer independently per business number and rejects a cross-number retry',async()=>{
 const {withMetaSender}=await import('../server/meta-sender-context.ts');const t=await setup();try{
 await t.setting({});const a=await t.add({customerPhone:'+212600000001'}),b=await t.add({customerPhone:'+212600000001'});
 await withMetaSender(91,'111111',()=>t.trigger(91,a.id,a.customerPhone,'Client'));
 await withMetaSender(91,'222222',()=>t.trigger(91,b.id,b.customerPhone,'Client'));
 const rows=await t.db.select().from(aiConversations);assert.equal(rows.length,2);assert.deepEqual(rows.map(c=>c.metaPhoneNumberId),['111111','222222']);assert.equal(t.sent.length,2);
 await withMetaSender(91,'222222',()=>t.trigger(91,a.id,a.customerPhone,'Client',undefined,true));assert.equal(t.sent.length,2);
 }finally{await t.pg.close();}
});
