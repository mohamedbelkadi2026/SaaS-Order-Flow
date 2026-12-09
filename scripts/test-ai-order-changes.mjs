import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
import vm from 'node:vm';
import {drizzle} from 'drizzle-orm/pglite';
import {pgTable,serial,integer,text,jsonb,timestamp} from 'drizzle-orm/pg-core';
import {eq,and,sql} from 'drizzle-orm';
import {PGlite} from '@electric-sql/pglite';
const read=p=>readFile(new URL('../'+p,import.meta.url),'utf8');
const strip=s=>stripTypeScriptTypes(s,{mode:'transform'}).replace(/^import .*;\n/gm,'').replaceAll('export ','');
const guards=vm.runInNewContext(strip(await read('server/ai-order-guards.ts'))+';({deliveryReviewAcknowledgment,deliveryReviewButtonId,explicitConfirmation,mediaRequest,requestsVoiceReply,unverifiedAdditionClaim})');
const products=pgTable('products',{id:integer('id'),storeId:integer('store_id'),stock:integer('stock'),archivedAt:timestamp('archived_at'),description:text('description'),descriptionDarija:text('description_darija'),whatsappDescription:text('whatsapp_description'),sellingPrice:integer('selling_price'),whatsappPrice:integer('whatsapp_price')});
const productVariants=pgTable('product_variants',{id:integer('id'),productId:integer('product_id'),storeId:integer('store_id'),name:text('name'),sku:text('sku'),stock:integer('stock')});
const orders=pgTable('orders',{id:integer('id'),storeId:integer('store_id'),customerName:text('customer_name'),customerPhone:text('customer_phone'),customerCity:text('customer_city'),customerAddress:text('customer_address'),status:text('status'),trackNumber:text('track_number'),source:text('source'),totalPrice:integer('total_price'),rawQuantity:integer('raw_quantity'),updatedAt:timestamp('updated_at'),waselexCityId:integer('waselex_city_id'),nearyaRegionId:text('nearya_region_id')});
const orderItems=pgTable('order_items',{id:serial('id').primaryKey(),orderId:integer('order_id'),productId:integer('product_id'),sku:text('sku'),variantInfo:text('variant_info'),rawProductName:text('raw_product_name'),quantity:integer('quantity'),price:integer('price')});
const aiConversations=pgTable('ai_conversations',{id:integer('id'),storeId:integer('store_id'),orderId:integer('order_id'),isManual:integer('is_manual'),orderChangeState:jsonb('order_change_state'),customerName:text('customer_name'),collectedName:text('collected_name'),collectedPhone:text('collected_phone'),collectedCity:text('collected_city'),collectedAddress:text('collected_address'),status:text('status'),confirmedAt:timestamp('confirmed_at'),confirmButtonsSent:integer('confirm_buttons_sent'),needsAttention:integer('needs_attention')});
const stockMovements=pgTable('stock_movements',{id:integer('id'),storeId:integer('store_id'),orderId:integer('order_id'),type:text('type')});
const api=vm.runInNewContext(strip(await read('server/ai-order-changes.ts'))+';({deliveryDetails,requestedCity,requestedQuantity,quantityOffers,handleOrderChange,orderOfferContext})',{...guards,randomUUID,and,eq,sql,products,productVariants,orders,orderItems,aiConversations,stockMovements});
const cities=['Casablanca','Agadir','أكادير','Taroudant','تارودانت','Rabat','الرباط'];
test('natural city edits select the intended city and reject coverage/media questions',()=>{
 for(const message of ['صيفطها لتارودانت ماشي أكادير','sftoha lih taroudant machi agadir','بدل المدينة: Taroudant'])assert.equal(api.requestedCity(message,'Agadir',cities)?.toLowerCase().includes('taroudant') || api.requestedCity(message,'Agadir',cities)==='تارودانت',true,message);
 for(const message of ['واش كتوصلو لتارودانت؟','wach katwslou l ville Rabat','صيفط صورة لتارودانت','Agadir'])assert.equal(api.requestedCity(message,'Agadir',cities),null,message);
});
test('quantity requests in Darija/French are distinct from media, phone, price and uncertainty',()=>{
 for(const [message,q] of [['بغيت جوج',2],['خليها ثلاثة',3],['bghit 3',3],['je veux 2 pièces',2],['الكمية: 3',3]])assert.equal(api.requestedQuantity(message),q,message);
 for(const message of ['sft liya 2 photos','واش 3؟','الهاتف 0612345678','شحال جوج ب 199 درهم','2 ولا 3'])assert.equal(api.requestedQuantity(message),null,message);
});
test('only exact merchant numeric offers are priced; conflicts and product dimensions are ignored',()=>{
 const offers=api.quantityOffers('عرض جوج ب 299 درهم. 3 pièces à 499 DH. 2 pour 299 DH');
 assert.equal(offers.length,2);assert.equal(offers[0].total,29900);assert.equal(offers[1].total,49900);
 assert.equal(api.quantityOffers('2 pour 299 DH; 2 pour 399 DH').length,0);
 assert.equal(api.quantityOffers('الطول 3 متر. ضمان 2 سنوات. اختراع تخفيض 50%').length,0);
});
async function fixture(){const pg=new PGlite();await pg.exec(`
CREATE TABLE stores(id int PRIMARY KEY);INSERT INTO stores VALUES(37),(99);
CREATE TABLE products(id int PRIMARY KEY,store_id int,stock int,archived_at timestamp,description text,description_darija text,whatsapp_description text,selling_price int,whatsapp_price int);
CREATE TABLE product_variants(id int PRIMARY KEY,product_id int,store_id int,name text,sku text,stock int);
CREATE TABLE orders(id int PRIMARY KEY,store_id int,customer_city text,customer_address text,status text,track_number text,source text,total_price int,raw_quantity int,updated_at timestamp,waselex_city_id int,nearya_region_id text);
CREATE TABLE order_items(id serial PRIMARY KEY,order_id int,product_id int,sku text,variant_info text,raw_product_name text,quantity int,price int);
CREATE TABLE ai_conversations(id int PRIMARY KEY,store_id int,order_id int,is_manual int,order_change_state jsonb,collected_city text,collected_address text,status text,confirmed_at timestamp,confirm_buttons_sent int,needs_attention int);
CREATE TABLE stock_movements(id int PRIMARY KEY,store_id int,order_id int,type text);
INSERT INTO products VALUES(2271,37,100,NULL,'جوج ب 299 درهم. 3 pour 499 DH',NULL,NULL,19900,NULL);
INSERT INTO orders VALUES(56152,37,'Agadir','Hay Salam','nouveau',NULL,'shopify',21900,1,now(),123,'old-region');
INSERT INTO order_items(order_id,product_id,sku,variant_info,raw_product_name,quantity,price) VALUES(56152,2271,'P1',NULL,'wall machine',1,19900);
INSERT INTO ai_conversations VALUES(1,37,56152,0,NULL,'Agadir','Hay Salam','active',NULL,1,0);
ALTER TABLE orders ADD COLUMN customer_name text DEFAULT 'khalid';
ALTER TABLE orders ADD COLUMN customer_phone text DEFAULT '+212601687137';
ALTER TABLE ai_conversations ADD COLUMN customer_name text DEFAULT 'khalid';
ALTER TABLE ai_conversations ADD COLUMN collected_name text;
ALTER TABLE ai_conversations ADD COLUMN collected_phone text;
`);await pg.exec(await read('migrations/2026_11_04_ai_order_changes.sql'));return{pg,db:drizzle(pg),lastReply:'',async say(m,last){const result=await api.handleOrderChange(this.db,37,1,m,cities,last ?? this.lastReply,this.resolveCity);if(result)this.lastReply=result.reply;return result;}};}
test('city proposal requires consent; persists city, clears stale address/carrier IDs and audits atomically',async()=>{const f=await fixture();try{
 const proposal=await f.say('صيفطها لتارودانت ماشي أكادير');assert.match(proposal.reply,/Agadir/);
 assert.equal((await f.pg.query('SELECT customer_city FROM orders')).rows[0].customer_city,'Agadir');
 const applied=await f.say('نعم');assert.equal(applied.changed,true);
 let row=(await f.pg.query('SELECT * FROM orders')).rows[0];assert.equal(row.customer_city,'تارودانت');assert.equal(row.customer_address,null);assert.equal(row.waselex_city_id,null);assert.equal(row.nearya_region_id,null);
 assert.match((await f.say('تأكيد الطلب')).reply,/العنوان/);assert.equal((await f.pg.query('SELECT status FROM orders')).rows[0].status,'nouveau');
 await f.say('العنوان: حي السلام زنقة 2 دار 5');
 assert.match((await f.say('تأكيد الطلب')).resumeConfirmation ? 'ready' : 'blocked',/ready/);
 row=(await f.pg.query('SELECT * FROM orders')).rows[0];assert.equal(row.customer_address,'حي السلام زنقة 2 دار 5');
 assert.equal(await f.say('تأكيد الطلب'),null);assert.equal((await f.pg.query('SELECT count(*) AS n FROM ai_order_change_audit')).rows[0].n,2);
 }finally{await f.pg.close();}});
test('approved quantity applies exact bundle price plus existing shipping, splits centimes and survives retry',async()=>{const f=await fixture();try{
 const proposal=await f.say('بغيت ثلاثة');assert.match(proposal.reply,/519.00/);assert.equal((await f.pg.query('SELECT raw_quantity FROM orders')).rows[0].raw_quantity,1);
 await f.say('oui');let row=(await f.pg.query('SELECT * FROM orders')).rows[0];assert.equal(row.raw_quantity,3);assert.equal(row.total_price,51900);
 const items=(await f.pg.query('SELECT * FROM order_items')).rows;assert.equal(items.reduce((n,i)=>n+i.quantity,0),3);assert.equal(items.reduce((n,i)=>n+i.quantity*i.price,0),49900);
 assert.equal(await f.say('oui'),null);assert.equal((await f.pg.query('SELECT count(*) AS n FROM ai_order_change_audit')).rows[0].n,1);
 assert.equal((await f.pg.query('SELECT stock FROM products')).rows[0].stock,100);
 // Returning to one uses the saved unit price, never the bundle average.
 assert.match((await f.say('بغيت واحد')).reply,/219.00/);await f.say('نعم');assert.equal((await f.pg.query('SELECT total_price FROM orders')).rows[0].total_price,21900);
 }finally{await f.pg.close();}});
for(const [name,mutation] of [['price changed',"UPDATE products SET description='2 pour 100 DH'"],['order shipped',"UPDATE orders SET track_number='TRACK',status='Attente De Ramassage'"],['order edited',"UPDATE orders SET total_price=25000"]])test(`stale proposal cannot apply after ${name}`,async()=>{const f=await fixture();try{
 await f.say('بغيت جوج');await f.pg.exec(mutation);await f.say('نعم');assert.equal((await f.pg.query('SELECT quantity FROM order_items')).rows[0].quantity,1);assert.equal((await f.pg.query('SELECT count(*) AS n FROM ai_order_change_audit')).rows[0].n,0);
 }finally{await f.pg.close();}});
test('decline cancels only the proposal; media/coverage cannot mutate fields; tenant mismatch cannot edit',async()=>{const f=await fixture();try{
 await f.say('بغيت جوج');await f.say('لا');assert.match((await f.say('نعم')).reply,/كتقصد/);
 assert.equal(await f.say('sft liya image'),null);assert.equal(await f.say('واش كتوصلو لتارودانت؟'),null);
 assert.equal(await api.handleOrderChange(f.db,99,1,'بغيت جوج',cities),null);
 assert.equal((await f.pg.query('SELECT status FROM orders')).rows[0].status,'nouveau');
 assert.equal((await f.pg.query('SELECT total_price FROM orders')).rows[0].total_price,21900);
 }finally{await f.pg.close();}});
test('insufficient stock and multiple distinct items require review without changing price or quantity',async()=>{const f=await fixture();try{
 await f.say('بغيت ثلاثة');await f.pg.exec('UPDATE products SET stock=1');await f.say('نعم');assert.equal((await f.pg.query('SELECT needs_attention FROM ai_conversations')).rows[0].needs_attention,1);
 await f.pg.exec("INSERT INTO order_items(order_id,product_id,sku,quantity,price) VALUES(56152,2271,'OTHER',1,10000)");
 const result=await f.say('بغيت جوج');assert.match(result.reply,/أكثر من منتج/);
 assert.equal((await f.pg.query('SELECT raw_quantity FROM orders')).rows[0].raw_quantity,1);
 }finally{await f.pg.close();}});

test('real inbound handler proposes first, persists consent before sending, and does not confirm stale order terms',async()=>{const f=await fixture();try{
 const source=await read('server/ai-agent.ts');const a=source.indexOf('export async function handleIncomingMessage('),b=source.indexOf('/* ═',a);
 const logs=[],sent=[];
 const context={sendProductWelcomeMedia:async()=>false,handleAiUpsell:async()=>null,recordDeliveryUpdateConsent:async()=>{},getAiCityContext:async()=>null,resolveAiCityValues:async(_store,_id,city)=>({customerCity:city}),...guards,handleOrderChange:api.handleOrderChange,db:f.db,orders,orderItems,eq,and,
  MOROCCAN_CITIES:cities,WASELEX_CITIES_SEED:[],FRIEND_ORDER_KEYWORDS:[],aiSourceMatches:()=>true,aiProductsMatch:()=>true,
  storage:{getActiveAiConversationByPhone:async()=>({...((await f.pg.query('SELECT * FROM ai_conversations WHERE id=1')).rows[0]),id:1,storeId:37,orderId:56152,isManual:0}),getAiSettings:async()=>({enabled:1}),getAiLogs:async()=>logs,createAiLog:async l=>logs.push(l),updateAiConversationLastMessage:async()=>{},updateOrderStatus(){throw Error('must not confirm old terms');}},
  storeCanAutoConfirm:async()=>true,broadcastToStore(){},console:{log(){},warn(){},error(...args){throw Error(args.join(' '));}},
  queueWhatsApp:async(_store,_phone,text)=>{sent.push(text);if(/تحفظ التعديل/.test(text))assert.equal((await f.pg.query('SELECT customer_city FROM orders')).rows[0].customer_city,'تارودانت');}
 };
 const handler=vm.runInNewContext(stripTypeScriptTypes(source.slice(a,b).replace('export ','')+';handleIncomingMessage',{mode:'transform'}),context);
 await handler(37,'212612345678','صيفطها لتارودانت ماشي أكادير');assert.equal(sent.length,1);assert.match(sent[0],/بنعم/);
 await handler(37,'212612345678','نعم');assert.equal(sent.length,2);assert.match(sent[1],/تحفظ التعديل/);
 assert.equal((await f.pg.query('SELECT status FROM orders')).rows[0].status,'nouveau');
 }finally{await f.pg.close();}});
test('audit failure rolls back all edited order lines and total; expired approval cannot mutate the order',async()=>{const f=await fixture();try{
 await f.say('بغيت ثلاثة');await f.pg.exec("CREATE FUNCTION reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit unavailable'; END $$; CREATE TRIGGER reject_audit BEFORE INSERT ON ai_order_change_audit FOR EACH ROW EXECUTE FUNCTION reject_audit();");
 await assert.rejects(f.say('نعم'));assert.equal((await f.pg.query('SELECT total_price FROM orders')).rows[0].total_price,21900);assert.equal((await f.pg.query('SELECT quantity FROM order_items')).rows[0].quantity,1);
 await f.pg.exec("UPDATE ai_conversations SET order_change_state=jsonb_set(order_change_state,'{pending,createdAt}','0')");
 assert.match((await f.say('نعم')).reply,/فات وقت/);assert.equal((await f.pg.query('SELECT raw_quantity FROM orders')).rows[0].raw_quantity,1);
 }finally{await f.pg.close();}});
test('combined city and quantity are one approved, audited change; offers use only this product and store',async()=>{const f=await fixture();try{
 const offers=await api.orderOfferContext(f.db,37,56152);assert.match(offers,/319.00/);assert.match(offers,/519.00/);
 assert.equal(await api.orderOfferContext(f.db,99,56152),'');
 await f.say('بدل المدينة لتارودانت وبغيت جوج');await f.say('نعم');
 const order=(await f.pg.query('SELECT * FROM orders')).rows[0];assert.equal(order.customer_city,'تارودانت');assert.equal(order.raw_quantity,2);assert.equal(order.total_price,31900);
 }finally{await f.pg.close();}});

test('customer price suggestions never authorize discounts; address numbers and media plurals are not quantities',async()=>{const f=await fixture();try{
 for(const message of ['بغيت جوج صور','بغيت العنوان زنقة 3','بغيت 3 متر','بغيت نعرف ثمن جوج'])assert.equal(api.requestedQuantity(message),null,message);
 const proposal=await f.say('بغيت جوج ب 1 درهم');assert.match(proposal.reply,/319.00/);await f.say('نعم');assert.equal((await f.pg.query('SELECT total_price FROM orders')).rows[0].total_price,31900);
 }finally{await f.pg.close();}});
test('existing manual discounts are not silently stacked with quantity offers',async()=>{const f=await fixture();try{
 await f.pg.exec('UPDATE orders SET total_price=15000');const reply=await f.say('بغيت جوج');assert.match(reply.reply,/تخفيض خاص/);
 assert.equal((await f.pg.query('SELECT total_price FROM orders')).rows[0].total_price,15000);
 assert.equal((await f.pg.query('SELECT order_change_state FROM ai_conversations')).rows[0].order_change_state?.pending,undefined);
 }finally{await f.pg.close();}});

test('consent after a different question only repeats the proposal; unknown cities cancel older proposals',async()=>{const f=await fixture();try{
 const proposal=await f.say('بغيت جوج');const repeat=await f.say('نعم','واش عندك شي سؤال على الضمان؟');assert.equal(repeat.reply,proposal.reply);
 assert.equal((await f.pg.query('SELECT raw_quantity FROM orders')).rows[0].raw_quantity,1);
 await f.say('بدل المدينة: مدينة ما معروفةش');
 assert.equal((await f.pg.query('SELECT order_change_state FROM ai_conversations')).rows[0].order_change_state.pending,undefined);
 }finally{await f.pg.close();}});

test('a bare yes to a product question cannot confirm the order; the explicit order button stays available',async()=>{const f=await fixture();try{
 const answer=await f.say('نعم','واش بغيتي نوريك الفيديو؟');assert.match(answer.reply,/كتقصد نأكدو/);
 assert.equal((await f.pg.query('SELECT status FROM orders')).rows[0].status,'nouveau');
 assert.equal(await f.say('تأكيد الطلب','واش بغيتي الفيديو؟'),null);
 assert.equal(await f.say('oui','واش نأكدو ليك الطلب؟'),null);
 }finally{await f.pg.close();}});

test('switching the conversation to a new order cannot reuse an older price or pending consent',async()=>{const f=await fixture();try{
 await f.say('بغيت ثلاثة');await f.say('نعم');
 await f.pg.exec("INSERT INTO orders(id,store_id,customer_city,customer_address,status,total_price,raw_quantity) VALUES(56153,37,'Rabat','Hay Riad','nouveau',31900,1); INSERT INTO order_items(order_id,product_id,sku,quantity,price) VALUES(56153,2271,'P1',1,29900); UPDATE ai_conversations SET order_id=56153;");
 const proposal=await f.say('بغيت واحد');assert.match(proposal.reply,/319.00/);
 assert.equal((await f.pg.query('SELECT total_price FROM orders WHERE id=56152')).rows[0].total_price,51900);
 }finally{await f.pg.close();}});

test('generic edit verbs with quantity labels do not get mistaken for unknown city edits',async()=>{const f=await fixture();try{
 for(const message of ['بدل الكمية ل3','modifier la quantité à 3','changer la quantite: 3']){
  const proposal=await f.say(message);assert.match(proposal.reply,/519.00/,message);assert.match(proposal.reply,/الكمية/);
 }
 await f.say('نعم');assert.equal((await f.pg.query('SELECT raw_quantity FROM orders')).rows[0].raw_quantity,3);
 }finally{await f.pg.close();}});

test('address and phone edits retain their existing workflow instead of an unknown-city handoff',async()=>{const f=await fixture();try{
 for(const message of ['modifier adresse: Hay Riad','بدل العنوان: حي السلام','modifier numero: 0612345678'])assert.match((await f.say(message)).reply,/الملخص/,message);
 assert.equal((await f.pg.query('SELECT needs_attention FROM ai_conversations')).rows[0].needs_attention,0);
 }finally{await f.pg.close();}});


test('Casablanca change collects mixed literal fields, reviews them, and resumes confirmation only after approval',async()=>{const f=await fixture();try{
 let r=await f.say('انا كين فكازا');assert.match(r.reply,/Casablanca/);assert.match(r.reply,/الحي/);assert.doesNotMatch(r.reply,/خاصنا الاسم|خاصنا رقم الهاتف/);
 assert.equal((await f.pg.query('SELECT customer_city FROM orders')).rows[0].customer_city,'Agadir');
 r=await f.say('بغيت هاد الكوموند توصلنا لمدينة كازا');assert.match(r.reply,/Casablanca/);
 r=await f.say('عبدالعزيز 0601687137 الحي المحمدي');assert.match(r.reply,/الاسم: عبدالعزيز/);assert.match(r.reply,/الهاتف: 212601687137/);assert.match(r.reply,/العنوان: الحي المحمدي/);
 assert.equal((await f.pg.query('SELECT customer_name FROM orders')).rows[0].customer_name,'khalid');
 r=await f.say('صافي غير أكد طلبية');assert.equal(r.resumeConfirmation,true);
 const order=(await f.pg.query('SELECT * FROM orders')).rows[0];assert.equal(order.customer_city,'Casablanca');assert.equal(order.customer_name,'عبدالعزيز');assert.equal(order.customer_phone,'212601687137');assert.equal(order.customer_address,'الحي المحمدي');assert.equal(order.waselex_city_id,null);
 assert.equal((await f.pg.query('SELECT count(*) AS n FROM ai_order_change_audit')).rows[0].n,1);
 assert.equal(await f.say('تأكيد الطلب'),null,'approved draft is not applied twice');
 }finally{await f.pg.close();}});

test('delivery draft cannot confirm a missing address, stale order, or a shipped parcel',async()=>{
 for(const mutation of ['',"UPDATE orders SET total_price=29900","UPDATE orders SET track_number='SHIPPED'", "INSERT INTO stock_movements VALUES(1,37,56152,'shipped')"]){const f=await fixture();try{
  await f.say('انا فكازا');
  if(!mutation){assert.match((await f.say('تأكيد الطلب')).reply,/الحي/);}
  else {await f.say('الحي المحمدي زنقة 2');await f.pg.exec(mutation);const result=await f.say('تأكيد الطلب');assert.notEqual(result?.resumeConfirmation,true);}
  assert.equal((await f.pg.query('SELECT customer_city FROM orders')).rows[0].customer_city,'Agadir');
  assert.equal((await f.pg.query('SELECT count(*) AS n FROM ai_order_change_audit')).rows[0].n,0);
 }finally{await f.pg.close();}}
});

test('delivery review audit failure rolls back order and conversation details',async()=>{const f=await fixture();try{
 await f.say('انا فكازا');await f.say('عبدالعزيز 0601687137 الحي المحمدي');
 await f.pg.exec("CREATE FUNCTION reject_delivery_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit unavailable'; END $$; CREATE TRIGGER reject_delivery_audit BEFORE INSERT ON ai_order_change_audit FOR EACH ROW EXECUTE FUNCTION reject_delivery_audit();");
 await assert.rejects(f.say('تأكيد الطلب'));assert.equal((await f.pg.query('SELECT customer_city FROM orders')).rows[0].customer_city,'Agadir');
 assert.ok((await f.pg.query('SELECT order_change_state FROM ai_conversations')).rows[0].order_change_state.deliveryReview);
 }finally{await f.pg.close();}});

test('real inbound handler confirms the reviewed Casablanca fields before acknowledging success',async()=>{const f=await fixture();try{
 const source=await read('server/ai-agent.ts');const a=source.indexOf('export async function handleIncomingMessage('),b=source.indexOf('/* ═',a);
 const ia=source.indexOf('function detectIntent('),ib=source.indexOf('function detectAttentionNeeded',ia);
 const logs=[],sent=[],buttons=[];let rejectConfirmation=false,expectedCity='Casablanca';
 const context={sendProductWelcomeMedia:async()=>false,handleAiUpsell:async()=>null,recordDeliveryUpdateConsent:async()=>{},getAiCityContext:async()=>null,resolveAiCityValues:async()=>null,...guards,handleOrderChange:api.handleOrderChange,db:f.db,orders,orderItems,eq,and,
  MOROCCAN_CITIES:cities,WASELEX_CITIES_SEED:[],FRIEND_ORDER_KEYWORDS:[],aiSourceMatches:()=>true,aiProductsMatch:()=>true,
  CATALOG_KEYWORDS:[],VIDEO_KEYWORDS:[],AUDIO_KEYWORDS:[],IMAGE_KEYWORDS:[],CANCEL_KEYWORDS:[],
  storage:{getActiveAiConversationByPhone:async()=>(await f.db.select().from(aiConversations))[0],
   getAiConversation:async()=>(await f.db.select().from(aiConversations))[0],getAiSettings:async()=>({enabled:1}),getAiLogs:async()=>logs,
   createAiLog:async l=>logs.push(l),updateAiConversationLastMessage:async()=>{},
   updateOrderStatus:async(id,status)=>{if(rejectConfirmation)throw Error('confirmation unavailable');await f.pg.query('UPDATE orders SET status=$1 WHERE id=$2',[status,id]);return {id,status};},
   updateAiConversationStatus:async(id,status)=>f.pg.query('UPDATE ai_conversations SET status=$1 WHERE id=$2',[status,id]),
   updateConversationConfirmedAt:async()=>{},updateConversationNeedsAttention:async()=>{},
  },
  storeCanAutoConfirm:async()=>true,getOrderContext:async()=>{const o=(await f.db.select().from(orders))[0];return {...o,orderSource:o.source};},
  detectGender:()=>null,getGenderAddress:()=>({formal:'',friendly:''}),broadcastToStore(){},
  console:{log(){},warn(){},error(){}},enrichAiError:e=>e,
  queueWhatsApp:async(_store,_phone,text)=>{if(/الطلب ديالك تأكّد/.test(text)){const o=(await f.pg.query('SELECT * FROM orders')).rows[0];assert.equal(o.status,'confirme');assert.equal(o.customer_city,expectedCity);assert.equal(o.customer_address,'الحي المحمدي');assert.equal(o.customer_name,'عبدالعزيز');}sent.push(text);},
  sendWhatsAppButtons:async(_phone,body,actions)=>{buttons.push({body,actions});return true;},
  setTimeout:fn=>{fn();return 0;},Date,
 };
 const handler=vm.runInNewContext(stripTypeScriptTypes(source.slice(ia,ib)+source.slice(a,b).replace('export ','')+';handleIncomingMessage',{mode:'transform'}),context);
 for(const message of ['انا كين فكازا','بغيت هاد الكوموند توصلنا لمدينة كازا','عبدالعزيز 0601687137 الحي المحمدي'])await handler(37,'212601687137',message);
 assert.match(buttons.at(-1).body,/ها الملخص/);
 assert.equal(buttons.at(-1).actions[0].text,'تأكيد الطلب');
 await handler(37,'212601687137',buttons.at(-1).actions[0].id);
 await handler(37,'212601687137',buttons.at(-1).actions[0].id);
 assert.equal(sent.filter(text=>/الطلب ديالك تأكّد/.test(text)).length,1);
 assert.equal((await f.pg.query('SELECT status FROM orders')).rows[0].status,'confirme');assert.match(sent.at(-1),/الطلب ديالك تأكّد/);
 assert.match(sent.at(-1),/24 و48 ساعة/);
 // A WooCommerce order keeps the city stored at checkout, even with a stale conversation city.
 expectedCity='الدارالبيضاء';
 await f.pg.exec("UPDATE orders SET status='nouveau',source='woocommerce',customer_city='الدارالبيضاء',waselex_city_id=182;UPDATE ai_conversations SET status='active',collected_city='Agadir'");
 const previousReceipts=sent.filter(text=>/الطلب ديالك تأكّد/.test(text)).length;
 await handler(37,'212601687137','Marhba c confirmer');
 await handler(37,'212601687137','Marhba c confirmer');
 assert.equal(sent.filter(text=>/الطلب ديالك تأكّد/.test(text)).length,previousReceipts+1);
 assert.match(sent.at(-1),/24 و48 ساعة/);
 assert.deepEqual((await f.pg.query('SELECT customer_city,waselex_city_id,status FROM orders')).rows[0],
  {customer_city:'الدارالبيضاء',waselex_city_id:182,status:'confirme'});
 // A failed status update must never emit success, even after field review.
 await f.pg.exec("UPDATE orders SET status='nouveau';UPDATE ai_conversations SET status='active'");
 await handler(37,'212601687137','العنوان: حي السلام زنقة 3');rejectConfirmation=true;
 const start=sent.length;await handler(37,'212601687137','تأكيد الطلب');
 assert.ok(!sent.slice(start).some(s=>/الطلب ديالك تأكّد/.test(s)));
 }finally{await f.pg.close();}});


test('carrier resolver canonicalizes a consented city with its ID, while unavailable mapping cannot partially mutate quantity',async()=>{
 const f=await fixture();try{
 const proposal=await f.say('صيفطها لتارودانت ماشي أكادير');
 const accepted=await api.handleOrderChange(f.db,37,1,'نعم',cities,proposal.reply,async city=>({customerCity:'Taroudant',waselexCityId:987,nearyaRegionId:null}));
 assert.equal(accepted.changed,true);
 const row=(await f.pg.query('SELECT * FROM orders')).rows[0];
 assert.equal(row.customer_city,'Taroudant');assert.equal(row.waselex_city_id,987);assert.equal(row.customer_address,null);assert.equal(row.status,'nouveau');
 assert.equal((await f.pg.query('SELECT collected_city FROM ai_conversations')).rows[0].collected_city,'Taroudant');
 assert.equal((await f.pg.query('SELECT stock FROM products')).rows[0].stock,100);
 }finally{await f.pg.close();}
 const blocked=await fixture();try{
 const proposal=await blocked.say('صيفطها لتارودانت ماشي أكادير وبغيت جوج');
 const result=await api.handleOrderChange(blocked.db,37,1,'نعم',cities,proposal.reply,async()=>null);
 assert.equal(result.attention,true);assert.equal(result.changed,undefined);
 const row=(await blocked.pg.query('SELECT * FROM orders')).rows[0];assert.equal(row.customer_city,'Agadir');assert.equal(row.total_price,21900);assert.equal(row.raw_quantity,1);
 assert.equal((await blocked.pg.query('SELECT quantity FROM order_items')).rows[0].quantity,1);
 assert.equal((await blocked.pg.query('SELECT count(*)::int AS n FROM ai_order_change_audit')).rows[0].n,0);
 }finally{await blocked.pg.close();}
});

test('WhatsApp delivery collection accepts a bare city after mixed name/phone and does not swallow product questions',async()=>{const f=await fixture();try{
 await f.pg.exec("UPDATE orders SET customer_name='Client WhatsApp',customer_city='',customer_address='',source='whatsapp';UPDATE ai_conversations SET customer_name='Client WhatsApp',collected_city=NULL,collected_address=NULL");
 let r=await f.say('خالد 0677889933 agadir');assert.match(r.reply,/العنوان/);
 let draft=(await f.pg.query('SELECT order_change_state FROM ai_conversations')).rows[0].order_change_state.deliveryReview;
 assert.equal(draft.fields.name,'خالد');assert.equal(draft.fields.phone,'212677889933');assert.equal(draft.fields.city,'Agadir');
 assert.equal(await f.say('واش كاينة عندكم؟'),null,'answer the question through the model without losing the draft');
 r=await f.say('حي المسيرة');assert.match(r.reply,/الملخص/);assert.match(r.reply,/Agadir/);
 assert.equal((await f.pg.query('SELECT status FROM orders')).rows[0].status,'nouveau');
 }finally{await f.pg.close();}});

test('pending delivery review accepts Agadir in Latin and Arabic without looping or changing carrier settings',async()=>{for(const city of ['agadir','اكادير','أكادير','راه قلت ليك اصحبي اكادير']){const f=await fixture();try{
 f.resolveCity=async raw=>({customerCity:'Agadir'});
 await f.pg.exec("UPDATE orders SET customer_city='',customer_address='',source='whatsapp';UPDATE ai_conversations SET collected_city=NULL,collected_address=NULL");
 await f.say('خالد 0677889933');
 const r=await f.say(city);assert.match(r.reply,/Agadir/,city);assert.doesNotMatch(r.reply,/عطيني مدينة/,city);
 const draft=(await f.pg.query('SELECT order_change_state FROM ai_conversations')).rows[0].order_change_state.deliveryReview;
 assert.equal(draft.fields.city,'Agadir');assert.equal((await f.pg.query('SELECT customer_city FROM orders')).rows[0].customer_city,'');
 }finally{await f.pg.close();}}});

test('new details resume an unchanged expired draft with a fresh review, but expired approval cannot confirm',async()=>{const f=await fixture();try{
 await f.say('انا فكازا');await f.pg.exec("UPDATE ai_conversations SET order_change_state=jsonb_set(order_change_state,'{deliveryReview,createdAt}','0')");
 let r=await f.say('حي المسيرة');assert.match(r.reply,/الملخص/);assert.equal((await f.pg.query('SELECT customer_city FROM orders')).rows[0].customer_city,'Agadir');
 await f.pg.exec("UPDATE ai_conversations SET order_change_state=jsonb_set(order_change_state,'{deliveryReview,createdAt}','0')");
 r=await f.say('تأكيد الطلب');assert.equal(r.attention,true);assert.equal((await f.pg.query('SELECT status FROM orders')).rows[0].status,'nouveau');
 }finally{await f.pg.close();}});

test('a name collected by the conversational handler is reused by the pending delivery draft',async()=>{const f=await fixture();try{
 await f.pg.exec("UPDATE orders SET customer_name='Client WhatsApp',customer_city='',customer_address='',source='whatsapp';UPDATE ai_conversations SET customer_name='Client WhatsApp',collected_city=NULL,collected_address=NULL");
 await f.say('الهاتف: 0677889933');assert.equal(await f.say('خالد'),null);
 await f.pg.exec("UPDATE ai_conversations SET collected_name='خالد'");
 const r=await f.say('agadir');assert.match(r.reply,/العنوان/);assert.doesNotMatch(r.reply,/الاسم/);
 const draft=(await f.pg.query('SELECT order_change_state FROM ai_conversations')).rows[0].order_change_state.deliveryReview;
 assert.equal(draft.fields.name,'خالد');
 }finally{await f.pg.close();}});


test('a Darija blessing confirms only the latest complete review',async()=>{const f=await fixture();try{
 assert.equal(guards.explicitConfirmation('Lah iskhr'),false);
 assert.equal(guards.deliveryReviewAcknowledgment('Lah iskhr'),true);
 assert.equal(guards.deliveryReviewAcknowledgment('الله يسخّر'),true);
 assert.equal(guards.deliveryReviewAcknowledgment('Lah iskhr, rah machi Agadir'),false);
 assert.equal(await f.say('Lah iskhr'),null);
 await f.say('انا فكازا');
 const summary=await f.say('عبدالعزيز 0601687137 الحي المحمدي');
 assert.match(summary.reply,/الملخص/);
 const oldId=summary.confirmButtonId;
 const revised=await f.say('العنوان: حي السلام زنقة 3');
 assert.notEqual(revised.confirmButtonId,oldId);
 const core=vm.runInNewContext(strip(await read('server/meta-whatsapp-core.ts'))+';({metaIncomingText})',guards);
 assert.equal(core.metaIncomingText({type:'interactive',interactive:{button_reply:{id:oldId,title:'تأكيد الطلب'}}}),oldId);
 assert.equal((await f.say(oldId)).ignore,true);
 assert.equal((await f.say('Lah iskhr','واش بغيتي تصويرة؟')),null);
 assert.equal((await f.say('Lah iskhr',revised.reply)).resumeConfirmation,true);
 assert.equal((await f.pg.query('SELECT customer_address FROM orders')).rows[0].customer_address,'حي السلام زنقة 3');
 }finally{await f.pg.close();}});
