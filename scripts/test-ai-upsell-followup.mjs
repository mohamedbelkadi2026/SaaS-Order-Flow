import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
import vm from 'node:vm';
import {randomUUID} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
const read=p=>readFile(new URL('../'+p,import.meta.url),'utf8');
const clean=s=>stripTypeScriptTypes(s.replace(/^import .*;\n/gm,''),{mode:'transform'}).replace(/^export /gm,'');
const guards=vm.runInNewContext(clean(await read('server/ai-order-guards.ts'))+';({explicitConfirmation,mediaRequest,requestsVoiceReply,unverifiedAdditionClaim})');
const scope=await import('data:text/javascript;base64,'+Buffer.from(stripTypeScriptTypes(await read('shared/ai-order-scope.ts'),{mode:'transform'})).toString('base64'));
const change=await read('server/ai-order-changes.ts');
const quantity=vm.runInNewContext(clean(change.slice(change.indexOf('const normalize'),change.indexOf('const cityKey')))+';requestedQuantity',guards);
const upsellSource=await read('server/ai-upsell.ts'),followSource=await read('server/ai-delivery-followup.ts');
async function fixture(){
 const pg=new PGlite();await pg.exec(`CREATE TABLE stores(id integer PRIMARY KEY);INSERT INTO stores VALUES(37),(99);
 CREATE TABLE products(id int PRIMARY KEY,store_id int,name text,stock int,selling_price int,whatsapp_price int,archived_at timestamp,whatsapp_description text);
 CREATE TABLE product_variants(id int PRIMARY KEY,store_id int,product_id int,name text,sku text,stock int,selling_price int);
 CREATE TABLE orders(id serial PRIMARY KEY,store_id int,order_number text,status text,customer_name text,customer_phone text,customer_city text,customer_address text,total_price int,track_number text,raw_product_name text,raw_quantity int,up_sell int,updated_at timestamp,pickup_date timestamp,created_at timestamp,driver_phone text);
 CREATE TABLE order_items(id serial PRIMARY KEY,order_id int,product_id int,raw_product_name text,sku text,variant_info text,quantity int,price int);
 CREATE TABLE ai_conversations(id serial PRIMARY KEY,store_id int,order_id int,meta_phone_number_id text,is_manual int,customer_phone text,last_message text,last_message_at timestamp);
 CREATE TABLE stock_movements(id serial,store_id int,order_id int,type text);
 CREATE TABLE ai_order_change_audit(id serial,store_id int,order_id int,conversation_id int,before_state jsonb,after_state jsonb);
 CREATE TABLE ai_settings(store_id int,enabled int,enabled_product_ids jsonb);
 CREATE TABLE meta_whatsapp_connections(store_id int,phone_number_id text,active boolean,is_default boolean DEFAULT true,ai_enabled boolean);
 CREATE TABLE meta_whatsapp_messages(store_id int,phone_number_id text,request_key text);
 CREATE TABLE ai_logs(id serial,store_id int,order_id int,customer_phone text,role text,message text,meta_phone_number_id text,conv_id int);
 INSERT INTO products VALUES(1,37,'الماكينة',100,72900,NULL,NULL,'machine'),(2,37,'الشاحن',20,19900,NULL,NULL,'charger'),(3,99,'Foreign',99,1,NULL,NULL,NULL),(4,37,'القميص',5,25000,NULL,NULL,'shirt');
 INSERT INTO product_variants VALUES(40,37,4,'XL noir','SKU40',4,25000),(41,37,4,'XXL gris','SKU41',2,27000);
 INSERT INTO orders VALUES(100,37,'WA-100','confirme','محمد','212600000001','Agadir','Hay Salam',74900,NULL,'الماكينة',1,0,now(),NULL,now(),NULL);
 INSERT INTO order_items(order_id,product_id,raw_product_name,sku,quantity,price) VALUES(100,1,'الماكينة','M',1,72900);
 INSERT INTO ai_conversations(id,store_id,order_id,meta_phone_number_id,is_manual,customer_phone) VALUES(10,37,100,'11111',0,'212600000001');
 INSERT INTO ai_settings VALUES(37,1,NULL);INSERT INTO meta_whatsapp_connections VALUES(37,'11111',true);`);
 await pg.exec(await read('migrations/2026_12_06_ai_upsell_followup.sql'));
 await pg.exec(await read('migrations/2026_12_06_ai_upsell_receipts.sql'));
 await pg.exec("ALTER TABLE orders ADD COLUMN source text DEFAULT 'whatsapp';ALTER TABLE ai_settings ADD COLUMN scope_mode text;ALTER TABLE ai_conversations ADD COLUMN customer_name text,ADD COLUMN status text DEFAULT 'confirmed',ADD COLUMN conversation_step int,ADD COLUMN collected_name text,ADD COLUMN collected_phone text,ADD COLUMN collected_city text,ADD COLUMN collected_address text,ADD COLUMN confirmed_at timestamp");
 const sent=[],calls=[],log=[];let failSend=false,uncertain=false,window=true,paused=false;
 const query=async(sql,args=[])=>{const r=await pg.query(sql,args);return{rows:r.rows,rowCount:r.affectedRows || r.rows.length};};
 const pool={query,connect:async()=>({query,release(){}})};
 const ctx={...guards,...scope,randomUUID,requestedQuantity:quantity,currentMetaSender:()=> '11111',pool,Date,console};
 const upsell=vm.runInNewContext(clean(upsellSource)+';({handleAiUpsell,asksToAddProduct})',ctx);
 const follow=vm.runInNewContext(clean(followSource)+';({deliveryStage,followupMessage,driverContact,runDeliveryFollowups,observe,deliver,prepareDeliveryFollowupTemplates})',{
 ...guards,pool,Date,console,withMetaSender:async(_store,_sender,fn)=>fn(),getMetaConnection:async()=>({store_id:37,phone_number_id:'11111',waba_id:'22222',token_cipher:'PRIVATE',active:true}),
 metaPhone:s=>s.replace(/\D/g,''),metaWindowOpen:async()=>window,metaInboxPaused:async()=>paused,
 sendMetaMessage:async(store,phone,payload,outcome)=>{sent.push({store,phone,payload,key:outcome.requestKey});if(uncertain)outcome.uncertain=true;outcome.messageId='MSG-1';return !failSend;},
 decrypt:()=> 'TOKEN',metaGraph:async(_token,path,options)=>{calls.push({path,options});if(options)return {status:'PENDING'};return {data:[]};},broadcastToStore:(...v)=>log.push(v),
 });
 let question='';const settings={enabled:1,enabledProductIds:[1,2,4]};
 return{pg,pool,upsell,follow,sent,calls,settings,async say(message){const r=await upsell.handleAiUpsell(37,10,message,question,settings,async()=>null);if(r?.reply)question=r.reply;return r;},setQuestion:v=>question=v,setWindow:v=>window=v,setPaused:v=>paused=v,setFailure:(f,u=false)=>{failSend=f;uncertain=u;}};
}
test('product enquiry is read-only, addition requires review, preserves first line and existing fees, and replay does not duplicate',async()=>{const f=await fixture();try{
 let r=await f.say('واش عندكم الشاحن؟');assert.equal(r.product.id,2);assert.equal((await f.pg.query('SELECT count(*) AS n FROM order_items')).rows[0].n,1);
 r=await f.say('زيدها');assert.match(r.reply,/948.00/);assert.equal((await f.pg.query('SELECT total_price FROM orders')).rows[0].total_price,74900);
 r=await f.say('نعم');assert.equal(r.applied,true);const o=(await f.pg.query('SELECT * FROM orders')).rows[0];assert.equal(o.total_price,94800);assert.equal(o.status,'confirme');assert.equal(o.customer_city,'Agadir');assert.equal(o.up_sell,1);
 let lines=(await f.pg.query('SELECT * FROM order_items ORDER BY id')).rows;assert.equal(lines.length,2);assert.equal(lines[0].product_id,1);assert.equal(lines[0].quantity,1);assert.equal(lines[1].product_id,2);
 await f.say('نعم');assert.equal((await f.pg.query('SELECT count(*) AS n FROM order_items')).rows[0].n,2);assert.equal((await f.pg.query('SELECT stock FROM products WHERE id=2')).rows[0].stock,20);
 }finally{await f.pg.close();}});
test('variants are explicitly selected and priced before an atomic same-order addition',async()=>{const f=await fixture();try{
 assert.match((await f.say('بغيت القميص')).reply,/XL noir/);assert.equal((await f.pg.query('SELECT count(*) AS n FROM order_items')).rows[0].n,1);
 assert.match((await f.say('XXL gris')).reply,/1019.00/);await f.say('نعم');const line=(await f.pg.query('SELECT * FROM order_items WHERE product_id=4')).rows[0];assert.equal(line.sku,'SKU41');assert.equal(line.price,27000);
 }finally{await f.pg.close();}});
for(const [label,sql] of [['shipped',"UPDATE orders SET track_number='TRK',status='expédié'"],['price',"UPDATE products SET selling_price=29900 WHERE id=2"],['stock',"UPDATE products SET stock=0 WHERE id=2"],['order total',"UPDATE orders SET total_price=1"],['manual',"UPDATE ai_conversations SET is_manual=1"]])test(`pending addition cannot commit after ${label} changes`,async()=>{const f=await fixture();try{
 await f.say('زيد الشاحن');await f.pg.exec(sql);await f.say('نعم');assert.equal((await f.pg.query('SELECT count(*) AS n FROM order_items')).rows[0].n,1);
 }finally{await f.pg.close();}});
test('decline, enquiry, foreign tenant and unrelated approval never add a product; audit failure rolls back',async()=>{const f=await fixture();try{
 assert.equal(await f.upsell.handleAiUpsell(99,10,'زيد الشاحن','',f.settings,async()=>null),null);
 assert.equal(await f.say('Foreign'),null);assert.equal(f.upsell.asksToAddProduct('بغيت نعرف ثمن الشاحن'),false);
 await f.say('زيد الشاحن');f.setQuestion('واش بغيتي صورة؟');assert.equal((await f.say('نعم')).applied,undefined);
 await f.say('لا');assert.equal((await f.pg.query('SELECT count(*) AS n FROM order_items')).rows[0].n,1);
 await f.say('زيد الشاحن');await f.pg.exec("CREATE FUNCTION reject_upsell_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no audit'; END $$;CREATE TRIGGER reject_upsell_audit BEFORE INSERT ON ai_order_change_audit FOR EACH ROW EXECUTE FUNCTION reject_upsell_audit();");
 await assert.rejects(f.say('نعم'));assert.equal((await f.pg.query('SELECT total_price FROM orders')).rows[0].total_price,74900);assert.equal((await f.pg.query('SELECT count(*) AS n FROM order_items')).rows[0].n,1);
 }finally{await f.pg.close();}});
test('delivery wording follows real stages and never invents local arrival or driver contact',async()=>{const f=await fixture();try{
 for(const status of ['livré','delivered','retourné','refused','annulé'])assert.equal(f.follow.deliveryStage({status,track_number:'T'}),'');
 assert.equal(f.follow.deliveryStage({status:'Attente De Ramassage',track_number:'T'}),'registered');
 assert.equal(f.follow.deliveryStage({status:'en_cours',track_number:'T',driver_phone:'0612345678'}),'driver');
 assert.equal(f.follow.deliveryStage({status:'Mis en distribution',track_number:'T',driver_phone:'0612345678'}),'arrived');
 assert.equal(f.follow.driverContact('123'),null);const m=f.follow.followupMessage({id:1,track_number:'T',customer_city:'Agadir',driver_phone:'0612345678'},'driver');assert.match(m.body,/\+212612345678/);assert.doesNotMatch(m.body,/وصل|اليوم/);
 }finally{await f.pg.close();}});
test('follow-up baselines historical parcels and observes each new stage once without calling a carrier',async()=>{const f=await fixture();try{
 await f.pg.exec("INSERT INTO meta_delivery_followup_settings(store_id,phone_number_id,enabled) VALUES(37,'11111',true)");const setting=(await f.pg.query('SELECT * FROM meta_delivery_followup_settings')).rows[0];
 let o=(await f.pg.query('SELECT * FROM orders')).rows[0];await f.follow.observe(o,setting);
 await f.pg.exec("UPDATE orders SET status='Attente De Ramassage',track_number='T',pickup_date=now()");o=(await f.pg.query('SELECT * FROM orders')).rows[0];await f.follow.observe(o,setting);await f.follow.observe(o,setting);
 assert.equal((await f.pg.query('SELECT count(*) AS n FROM ai_delivery_followup_events')).rows[0].n,1);
 let event=(await f.pg.query('SELECT * FROM ai_delivery_followup_events')).rows[0];await f.follow.deliver(event);await f.follow.deliver(event);assert.equal((await f.pg.query('SELECT state FROM ai_delivery_followup_events')).rows[0].state,'accepted');
 // sendMetaMessage's stable idempotency key is the same on both attempts.
 assert.equal(f.sent.length,1);assert.match(f.sent[0].key,/^delivery-followup:/);assert.equal((await f.pg.query('SELECT count(*) AS n FROM ai_logs')).rows[0].n,1);assert.equal(f.calls.length,0);
 await f.pg.exec("DELETE FROM ai_delivery_followup_state;DELETE FROM ai_delivery_followup_events;UPDATE orders SET pickup_date=now()-interval '7 days'");o=(await f.pg.query('SELECT * FROM orders')).rows[0];await f.follow.observe(o,setting);assert.equal((await f.pg.query('SELECT count(*) AS n FROM ai_delivery_followup_events')).rows[0].n,0);
 }finally{await f.pg.close();}});
test('closed windows wait for approved utility templates; manual pause and terminal delivery suppress sends',async()=>{const f=await fixture();try{
 await f.pg.exec("INSERT INTO meta_delivery_followup_settings(store_id,phone_number_id,enabled) VALUES(37,'11111',true);UPDATE orders SET status='en_cours',track_number='T',pickup_date=now();INSERT INTO ai_delivery_followup_events(store_id,order_id,phone_number_id,tracking,kind) VALUES(37,100,'11111','T','shipped')");
 const event=(await f.pg.query('SELECT * FROM ai_delivery_followup_events')).rows[0];f.setWindow(false);await f.follow.deliver(event);assert.equal(f.sent.length,0);assert.equal(f.calls.filter(c=>c.options).length,4);assert.ok(f.calls.filter(c=>c.options).every(c=>c.options.body.category==='UTILITY'));
 await f.pg.exec(`UPDATE meta_delivery_followup_settings SET templates='{"shipped":"APPROVED"}',checked_at=now()`);await f.follow.deliver(event);assert.equal(f.sent.length,1);assert.equal(f.sent[0].payload.type,'template');assert.equal(f.sent[0].payload.template.name,'tajergrow_delivery_shipped_v1');
 f.setPaused(true);await f.follow.deliver(event);assert.equal(f.sent.length,1);f.setPaused(false);await f.pg.exec("UPDATE orders SET status='delivered'");await f.follow.deliver(event);assert.equal(f.sent.length,1);
 }finally{await f.pg.close();}});

test('the real inbound handler answers the second-product question in voice and then adds it only after consent',async()=>{const f=await fixture();try{
 const source=await read('server/ai-agent.ts'),a=source.indexOf('export async function handleIncomingMessage('),b=source.indexOf('/* ═',a);
 const logs=[],sent=[],orders={},orderItems={};
 const api=vm.runInNewContext(clean(source.slice(a,b))+';handleIncomingMessage',{
 ...guards,...scope,sendProductWelcomeMedia:async()=>false,handleAiUpsell:f.upsell.handleAiUpsell,FRIEND_ORDER_KEYWORDS:[],
 storage:{getActiveAiConversationByPhone:async()=>({id:10,storeId:37,orderId:100,isManual:0}),getAiSettings:async()=>f.settings,getAiLogs:async()=>logs,createAiLog:async l=>logs.push(l),updateAiConversationLastMessage:async()=>{},updateConversationNeedsAttention:async()=>{}},
 db:{select:()=>({from:table=>({where:async()=>table===orders?[{source:'whatsapp'}]:[{productId:1}]})})},orders,orderItems,eq(){},and(){},
 storeCanAutoConfirm:async()=>true,detectProductMentionAI:async()=>null,answerAdditionalProductQuestion:async(_store,p)=>`آه، ${p.name} كاين بـ ${p.unitPrice/100} درهم.`,
 queueWhatsApp:async(...args)=>sent.push(args),broadcastToStore(){},Date,console:{log(){},warn(){},error(...e){throw Error(e.join(' '));}},
 });
 await api(37,'212600000001','واش عندكم الشاحن؟',true);assert.equal(sent.length,1);assert.match(sent[0][2],/الشاحن.*199/);assert.equal(sent[0][3],true);
 assert.equal((await f.pg.query('SELECT total_price FROM orders')).rows[0].total_price,74900);
 await api(37,'212600000001','زيدها',true);assert.match(sent.at(-1)[2],/948.00/);await api(37,'212600000001','نعم',true);
 assert.equal((await f.pg.query('SELECT count(*) AS n FROM order_items')).rows[0].n,2);assert.equal((await f.pg.query('SELECT total_price FROM orders')).rows[0].total_price,94800);
 }finally{await f.pg.close();}});

test('delivery poller observes new events without replaying historical parcels or crossing senders',async()=>{const f=await fixture();try{
 await f.pg.exec("INSERT INTO meta_delivery_followup_settings(store_id,phone_number_id,enabled) VALUES(37,'11111',true)");
 await f.follow.runDeliveryFollowups();assert.equal(f.sent.length,0);
 await f.pg.exec("UPDATE orders SET track_number='NEW',status='Attente De Ramassage',pickup_date=now()");
 await f.follow.runDeliveryFollowups();assert.equal(f.sent.length,1);assert.equal(f.sent[0].store,37);
 await f.follow.runDeliveryFollowups();assert.equal(f.sent.length,1);
 await f.pg.exec("UPDATE ai_conversations SET meta_phone_number_id='99999';UPDATE orders SET status='en_cours',driver_phone='0612345678'");
 await f.follow.runDeliveryFollowups();assert.equal(f.sent.length,1);
 }finally{await f.pg.close();}});

test('expired upsell proposals and a merchant disabling AI cannot add any line',async()=>{for(const mutation of ["UPDATE ai_upsell_state SET pending=jsonb_set(pending,'{createdAt}','0')","UPDATE ai_settings SET enabled=0"]){const f=await fixture();try{
 await f.say('زيد الشاحن');await f.pg.exec(mutation);await f.say('نعم');assert.equal((await f.pg.query('SELECT count(*) AS n FROM order_items')).rows[0].n,1);
 }finally{await f.pg.close();}}});
test('returning to the first product does not answer from the upsell product or add it',async()=>{const f=await fixture();try{
 await f.say('واش عندكم الشاحن؟');assert.equal(await f.say('واش الماكينة متوفرة؟'),null);assert.equal((await f.pg.query('SELECT count(*) AS n FROM ai_upsell_state')).rows[0].n,0);
 }finally{await f.pg.close();}});
test('uncertain follow-up sends are visible and not automatically repeated',async()=>{const f=await fixture();try{
 await f.pg.exec("INSERT INTO meta_delivery_followup_settings(store_id,phone_number_id,enabled) VALUES(37,'11111',true);UPDATE orders SET status='expédié',track_number='T',pickup_date=now();INSERT INTO ai_delivery_followup_events(store_id,order_id,phone_number_id,tracking,kind) VALUES(37,100,'11111','T','shipped')");
 const event=(await f.pg.query('SELECT * FROM ai_delivery_followup_events')).rows[0];f.setFailure(true,true);await f.follow.deliver(event);await f.follow.deliver(event);assert.equal(f.sent.length,1);assert.equal((await f.pg.query('SELECT state FROM ai_delivery_followup_events')).rows[0].state,'uncertain');
 }finally{await f.pg.close();}});

test('the real Arabizi camera request resolves the allowed product and proposes its WhatsApp price',async()=>{const f=await fixture();try{
 await f.pg.exec("INSERT INTO products VALUES(5,37,'كاميرا الفحص والتنظير الاحترافية',10,0,34900,NULL,'camera')");f.settings.enabledProductIds.push(5);let called=0;
 const r=await f.upsell.handleAiUpsell(37,10,'brit nzid chi camera 3ndkom','',f.settings,async(message,names)=>{called++;assert.match(message,/camera/);assert.ok(names.includes('كاميرا الفحص والتنظير الاحترافية'));return 'كاميرا الفحص والتنظير الاحترافية';});
 assert.equal(called,1);assert.match(r.reply,/1098.00/);assert.equal((await f.pg.query('SELECT count(*) AS n FROM order_items')).rows[0].n,1);
 }finally{await f.pg.close();}});
test('agreeing to a gentle upsell offer produces a priced review before a second approval can commit it',async()=>{const f=await fixture();try{
 await f.say('واش عندكم الشاحن؟');f.setQuestion('واش نزيده ليك فنفس الطلب؟');let r=await f.say('نعم');assert.match(r.reply,/948.00/);assert.equal((await f.pg.query('SELECT count(*) AS n FROM order_items')).rows[0].n,1);
 r=await f.say('نعم');assert.equal(r.applied,true);assert.equal((await f.pg.query('SELECT count(*) AS n FROM order_items')).rows[0].n,2);
 }finally{await f.pg.close();}});

test('asking to add a second product alongside the named first product preserves the first product',async()=>{const f=await fixture();try{
 const r=await f.say('زيد الشاحن مع الماكينة');assert.match(r.reply,/948.00/);await f.say('نعم');const lines=(await f.pg.query('SELECT * FROM order_items ORDER BY id')).rows;assert.equal(lines.length,2);assert.equal(lines[0].product_id,1);assert.equal(lines[1].product_id,2);
 }finally{await f.pg.close();}});

test('template approval checks refresh in the background even when no delivery event exists',async()=>{const f=await fixture();try{
 await f.pg.exec(`INSERT INTO meta_delivery_followup_settings(store_id,phone_number_id,enabled,templates,checked_at) VALUES(37,'11111',true,'{"registered":"PENDING"}',now()-interval '6 minutes')`);
 await f.follow.runDeliveryFollowups();assert.equal(f.sent.length,0);assert.equal(f.calls.filter(c=>c.options).length,4);
 const settings=(await f.pg.query('SELECT templates,checked_at FROM meta_delivery_followup_settings')).rows[0];assert.equal(settings.templates.shipped,'PENDING');assert.ok(Date.now()-new Date(settings.checked_at).getTime()<60000);
 }finally{await f.pg.close();}});

test('additional-product photos follow the selected product across Darija, Arabizi and French requests without adding an order line',async()=>{const f=await fixture();try{
 await f.say('واش عندكم الشاحن؟');
 for(const message of ['امكن تصفت ليا شي تصويرة ديالها','بغيت صورة ديالها','sft liya tswira dyalha','une photo svp','صورتها','وريني التصاور']){
  const r=await f.say(message);assert.equal(r.product.id,2,message);assert.equal(r.media,'image',message);assert.equal(r.reply,undefined,message);
 }
 assert.equal((await f.say('جاوبني أوديو ما كنعرفش نقرا')).media,null);
 assert.equal((await f.pg.query('SELECT count(*) AS n FROM order_items')).rows[0].n,1);
 assert.equal((await f.pg.query('SELECT total_price FROM orders')).rows[0].total_price,74900);
 }finally{await f.pg.close();}});

for(const scenario of ['available','missing','failed'])test(`real inbound product-image request: ${scenario} media`,async()=>{const f=await fixture();try{
 await f.pg.exec('ALTER TABLE products ADD COLUMN whatsapp_image_urls jsonb');
 if(scenario!=='missing')await f.pg.query('UPDATE products SET whatsapp_image_urls=$1::jsonb WHERE id=2',[JSON.stringify(['https://shop.example/charger-1.jpg','https://shop.example/charger-2.jpg','https://shop.example/charger-1.jpg'])]);
 await f.say('واش عندكم الشاحن؟');
 const source=await read('server/ai-agent.ts'),a=source.indexOf('export async function handleIncomingMessage('),b=source.indexOf('/* ═',a);
 const logs=[],images=[],replies=[],broadcasts=[],last=[],attention=[],orders={},orderItems={};let modelCalls=0;
 const api=vm.runInNewContext(clean(source.slice(a,b))+';handleIncomingMessage',{
 ...guards,...scope,sendProductWelcomeMedia:async()=>false,handleAiUpsell:f.upsell.handleAiUpsell,FRIEND_ORDER_KEYWORDS:[],
 storage:{getActiveAiConversationByPhone:async()=>({id:10,storeId:37,orderId:100,isManual:0}),getAiSettings:async()=>f.settings,getAiLogs:async()=>logs,createAiLog:async l=>logs.push(l),updateAiConversationLastMessage:async(_id,m)=>last.push(m),updateConversationNeedsAttention:async()=>attention.push(true)},
 db:{select:()=>({from:table=>({where:async()=>table===orders?[{source:'whatsapp'}]:[{productId:1}]})})},orders,orderItems,eq(){},and(){},
 storeCanAutoConfirm:async()=>true,detectProductMentionAI:async()=>null,answerAdditionalProductQuestion:async()=>{modelCalls++;throw Error('Media must bypass the text model');},
 sendWhatsAppImage:async(...args)=>{images.push(args);return scenario==='available';},queueWhatsApp:async(...args)=>replies.push(args),broadcastToStore:(...args)=>broadcasts.push(args),Date,console:{log(){},warn(){},error(...e){throw Error(e.join(' '));}},
 });
 await api(37,'212600000001','امكن تصفت ليا شي تصويرة ديالها');
 assert.equal(modelCalls,0);assert.equal(images.length,scenario==='missing'?0:2);
 if(scenario==='available'){
  assert.equal(replies.length,0);assert.equal(logs.filter(l=>l.role==='assistant'&&l.message.startsWith('[IMAGE]')).length,2);
  assert.ok(last.at(-1).includes('charger-2.jpg'));assert.equal(broadcasts.filter(b=>b[1]==='message'&&b[2].role==='assistant').length,2);
  assert.ok(images.every(args=>args[0]==='212600000001'&&args[2]==='الشاحن'&&args[3]===37));
 }else{
  assert.equal(replies.length,1);assert.doesNotMatch(replies[0][2],/ما عنديش خاصية|صيفطت/);
  assert.match(replies[0][2],scenario==='missing'?/ما عنديش تصويرة مسجلة/:/مشكل فالإرسال/);
  assert.equal(attention.length,scenario==='failed'?1:0);
 }
 assert.equal((await f.pg.query('SELECT total_price FROM orders')).rows[0].total_price,74900);
 }finally{await f.pg.close();}});

test('product focus survives the actual six-hour pause, but a priced proposal and fresh approval are required',async()=>{const f=await fixture();try{
 await f.say('واش عندكم الشاحن؟');await f.pg.exec("UPDATE ai_upsell_state SET updated_at=now()-interval '6 hours'");
 f.setQuestion('مرحبا، بغيتي نزيدو هاد الشاحن للطلبية ديالك اللي مأكدة باش يوصلوك مجموعين؟');
 let r=await f.say('اه');assert.match(r.reply,/948.00/);assert.equal(r.applied,undefined);assert.equal((await f.pg.query('SELECT count(*) AS n FROM order_items')).rows[0].n,1);
 r=await f.say('اه');assert.equal(r.applied,true);assert.match(r.reply,/الماكينة \+ الشاحن/);assert.equal((await f.pg.query('SELECT raw_product_name FROM orders WHERE id=100')).rows[0].raw_product_name,'الماكينة + الشاحن');
 }finally{await f.pg.close();}});

test('a shipped original gets a separate, consented order and sender-scoped conversation; original parcel is untouched',async()=>{const f=await fixture();try{
 await f.pg.exec("UPDATE orders SET status='expédié',track_number='TRK-OLD',pickup_date=now()");const original=(await f.pg.query('SELECT * FROM orders WHERE id=100')).rows[0];
 let r=await f.say('زيد الشاحن');assert.match(r.reply,/طلب جديد منفصل/);assert.match(r.reply,/199.00/);assert.doesNotMatch(r.reply,/948.00/);assert.equal((await f.pg.query('SELECT count(*) AS n FROM orders')).rows[0].n,1);
 r=await f.say('نعم');assert.equal(r.applied,true);assert.notEqual(r.appliedOrderId,100);assert.notEqual(r.appliedConversationId,10);
 const created=(await f.pg.query('SELECT * FROM orders WHERE id=$1',[r.appliedOrderId])).rows[0];assert.equal(created.total_price,19900);assert.equal(created.status,'confirme');assert.equal(created.source,'whatsapp');assert.equal(created.customer_city,'Agadir');assert.equal(created.track_number,null);
 assert.deepEqual((await f.pg.query('SELECT * FROM orders WHERE id=100')).rows[0],original);
 const items=(await f.pg.query('SELECT * FROM order_items WHERE order_id=$1',[created.id])).rows;assert.equal(items.length,1);assert.equal(items[0].product_id,2);
 const conv=(await f.pg.query('SELECT * FROM ai_conversations WHERE id=$1',[r.appliedConversationId])).rows[0];assert.equal(conv.order_id,created.id);assert.equal(conv.meta_phone_number_id,'11111');assert.equal(conv.customer_phone,'212600000001');assert.equal(conv.status,'confirmed');
 await f.say('نعم');assert.equal((await f.pg.query('SELECT count(*) AS n FROM orders')).rows[0].n,2);
 }finally{await f.pg.close();}});

for(const [label,mutation] of [['disabled WhatsApp scope',"UPDATE ai_settings SET scope_mode='non_whatsapp'"],['missing delivery data',"UPDATE orders SET customer_address=''"],['changed price',"UPDATE products SET selling_price=1 WHERE id=2"]])test(`a separate order cannot commit after ${label}`,async()=>{const f=await fixture();try{
 await f.pg.exec("UPDATE orders SET status='expédié',track_number='TRK'");await f.say('زيد الشاحن');await f.pg.exec(mutation);await f.say('نعم');assert.equal((await f.pg.query('SELECT count(*) AS n FROM orders')).rows[0].n,1);
 }finally{await f.pg.close();}});

test('separate order, line and conversation all roll back together if the audit cannot be saved',async()=>{const f=await fixture();try{
 await f.pg.exec("UPDATE orders SET status='expédié',track_number='TRK'");await f.say('زيد الشاحن');
 await f.pg.exec("CREATE FUNCTION reject_new_order_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit unavailable'; END $$;CREATE TRIGGER reject_new_order_audit BEFORE INSERT ON ai_order_change_audit FOR EACH ROW EXECUTE FUNCTION reject_new_order_audit();");
 await assert.rejects(f.say('نعم'));assert.equal((await f.pg.query('SELECT count(*) AS n FROM orders')).rows[0].n,1);assert.equal((await f.pg.query('SELECT count(*) AS n FROM ai_conversations')).rows[0].n,1);assert.equal((await f.pg.query('SELECT count(*) AS n FROM order_items')).rows[0].n,1);
 }finally{await f.pg.close();}});

test('uncommitted generated addition acknowledgements are rejected while enquiries stay natural',()=>{
 for(const reply of ['واخا، تم إضافة كاميرا الفحص والتنظير الاحترافية للطلبية ديالك.','تزاد الشاحن مع الطلبية','زدناها ليك','Camera added to your order','Produit ajouté'])assert.equal(guards.unverifiedAdditionClaim(reply),true,reply);
 for(const reply of ['واش بغيتي نزيدو الكاميرا؟','ما زدنا حتى منتج','ما تسجلات حتى إضافة دابا.'])assert.equal(guards.unverifiedAdditionClaim(reply),false,reply);
});

test('agreeing to the separate-order offer produces its own priced review',async()=>{const f=await fixture();try{
 await f.pg.exec("UPDATE orders SET status='expédié',track_number='TRK'");await f.say('واش عندكم الشاحن؟');f.setQuestion('واش نديرو ليك طلب جديد منفصل ديال الشاحن؟');
 const r=await f.say('اه');assert.match(r.reply,/طلب جديد منفصل/);assert.match(r.reply,/199.00/);assert.equal(r.applied,undefined);
 }finally{await f.pg.close();}});

test('additional-product model prose cannot falsely acknowledge an addition',async()=>{
 const source=await read('server/ai-agent.ts'),a=source.indexOf('async function answerAdditionalProductQuestion('),b=source.indexOf('async function answerProductEnquiry(',a);
 const answer=vm.runInNewContext(clean(source.slice(a,b))+';answerAdditionalProductQuestion',{
 ...guards,VOICE_DARIJA_STYLE:'Darija',resolveAIClient:async()=>({model:'TEST',client:{chat:{completions:{create:async()=>({choices:[{message:{content:'واخا، تم إضافة كاميرا الفحص والتنظير الاحترافية للطلبية ديالك.'}}]})}}}}),
 });
 assert.match(await answer(37,{name:'الكاميرا',unitPrice:34900,stock:300,variants:[]},'اه',false,[]),/ما تسجلات حتى إضافة/);
});

test('real inbound shipped upsell logs and broadcasts the committed new order and conversation',async()=>{const f=await fixture();try{
 await f.pg.exec("UPDATE orders SET status='expédié',track_number='TRK'");const source=await read('server/ai-agent.ts'),a=source.indexOf('export async function handleIncomingMessage('),b=source.indexOf('/* ═',a);
 const logs=[],sent=[],events=[],orders={},orderItems={};
 const api=vm.runInNewContext(clean(source.slice(a,b))+';handleIncomingMessage',{
 ...guards,...scope,sendProductWelcomeMedia:async()=>false,handleAiUpsell:f.upsell.handleAiUpsell,FRIEND_ORDER_KEYWORDS:[],
 storage:{getActiveAiConversationByPhone:async()=>({id:10,storeId:37,orderId:100,isManual:0}),getAiSettings:async()=>f.settings,getAiLogs:async()=>logs,createAiLog:async l=>logs.push(l),updateAiConversationLastMessage:async()=>{},updateConversationNeedsAttention:async()=>{}},
 db:{select:()=>({from:table=>({where:async()=>table===orders?[{source:'whatsapp'}]:[{productId:1}]})})},orders,orderItems,eq(){},and(){},storeCanAutoConfirm:async()=>true,detectProductMentionAI:async()=>null,
 queueWhatsApp:async(...args)=>sent.push(args),broadcastToStore:(...args)=>events.push(args),Date,console:{log(){},warn(){},error(...e){throw Error(e.join(' '));}},
 });
 await api(37,'212600000001','زيد الشاحن');assert.match(sent.at(-1)[2],/طلب جديد منفصل/);await api(37,'212600000001','نعم');
 const created=(await f.pg.query('SELECT * FROM orders WHERE id<>100')).rows[0];assert.ok(created);assert.equal(created.total_price,19900);
 assert.equal(logs.at(-1).orderId,created.id);assert.match(logs.at(-1).message,/تسجل طلب جديد/);
 assert.ok(events.some(e=>e[1]==='ORDER_STATUS_UPDATED'&&e[2].orderId===created.id));assert.ok(events.some(e=>e[1]==='ORDER_STATUS_UPDATED'&&e[2].orderId===100));
 }finally{await f.pg.close();}});

test('an ad referral identifies the second product even when a returning customer only sends salam',async()=>{const f=await fixture();try{
 const r=await f.upsell.handleAiUpsell(37,10,'سلام','',f.settings,async()=>null,'عرض الشاحن');assert.equal(r.product.id,2);assert.equal(r.applied,undefined);assert.equal((await f.pg.query('SELECT count(*) AS n FROM order_items')).rows[0].n,1);
 }finally{await f.pg.close();}});
