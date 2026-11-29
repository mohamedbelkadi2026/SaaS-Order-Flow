import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
import vm from 'node:vm';
import {PGlite} from '@electric-sql/pglite';
import {drizzle} from 'drizzle-orm/pglite';
import {pgTable,integer,text,jsonb} from 'drizzle-orm/pg-core';
import * as orm from 'drizzle-orm';
const read=p=>readFile(new URL('../'+p,import.meta.url),'utf8');
const strip=s=>stripTypeScriptTypes(s,{mode:'transform'});
const module=async p=>import('data:text/javascript;base64,'+Buffer.from(strip(await read(p))).toString('base64'));
const entry=await module('server/whatsapp-sales-entry.ts'),scope=await module('shared/ai-order-scope.ts');
const source=await read('server/ai-agent.ts');
test('entry matching normalizes real product names and leaves greetings, ambiguity and unknown products alone',async()=>{
 const catalog=[{id:10,name:'ماكينة تنعيم الجدران'},{id:11,name:'الشاحن العجيب 5 في 1'}];let calls=0;
 const classify=async()=>{calls++;return null;};
 for(const msg of ['سلام','salam','سلام 👋','السلام عليكم','hi','بغيت هاداك','خويا واش نتا فالدار'])assert.equal(await entry.matchSalesEntryProduct(msg,catalog,classify),null,msg);
 assert.equal((await entry.matchSalesEntryProduct('بغيت مَاكينة تنعيم الجدران',catalog,classify)).id,10);
 assert.equal((await entry.matchSalesEntryProduct('بغيت ماكينة تنعيم الجدران؟',catalog,classify)).id,10);
 assert.equal(await entry.matchSalesEntryProduct('بغيت ماكينة تنعيم الجدران والشاحن العجيب 5 في 1',catalog,classify),null);
 assert.equal(await entry.matchSalesEntryProduct('بغيت آلة أخرى',catalog,async()=> 'Invented product'),null);
 assert.equal((await entry.matchSalesEntryProduct('واش عندكم آلة كتنعّم الحيطان',catalog,async()=>catalog[0].name)).id,10);
});
test('a null context cannot crash the stock prompt or claim verified stock',()=>{
 const a=source.indexOf('function buildStepPrompt('),b=source.indexOf('/* ── Recovery system prompt',a);
 const prompt=vm.runInNewContext(strip(source.slice(a,b)+';buildStepPrompt'),{detectGender:()=>null,getGenderAddress:()=>({formal:''}),JSON_OUTPUT_RULE:''});
 assert.doesNotThrow(()=>prompt(1,null,'Store',{}));
 assert.doesNotMatch(prompt(1,null,'Store',{}),/Stock is ZERO|Verified available quantity/);
 assert.match(prompt(1,{stockQty:0},'Store',{}),/Stock is ZERO/);
 assert.match(prompt(1,{stockQty:3},'Store',{}),/Verified available quantity/);
});
async function fixture(){
 const pg=new PGlite();await pg.exec(`CREATE TABLE ai_conversations(id int PRIMARY KEY,store_id int,order_id int,is_manual int,status text);INSERT INTO ai_conversations VALUES(99,91,NULL,0,'active');
 CREATE TABLE orders(id serial PRIMARY KEY,store_id int,customer_phone text,status text,source text);
 CREATE TABLE products(id int PRIMARY KEY,store_id int,name text,selling_price int,whatsapp_price int,whatsapp_description text,whatsapp_image_urls jsonb,whatsapp_audio_urls jsonb,whatsapp_video_urls jsonb);
 INSERT INTO products VALUES(10,91,'ماكينة تنعيم الجدران',72900,NULL,'الماكينة بـ729 درهم','[]','[]','[]'),(11,91,'آلة الحلاقة',9900,NULL,NULL,'[]','[]','[]'),(12,92,'Foreign product',1,NULL,NULL,'[]','[]','[]');`);
 const orders=pgTable('orders',{id:integer('id'),storeId:integer('store_id'),customerPhone:text('customer_phone'),status:text('status'),source:text('source')});
 const products=pgTable('products',{id:integer('id'),storeId:integer('store_id'),name:text('name'),sellingPrice:integer('selling_price'),whatsappPrice:integer('whatsapp_price'),whatsappDescription:text('whatsapp_description'),whatsappImageUrls:jsonb('whatsapp_image_urls'),whatsappAudioUrls:jsonb('whatsapp_audio_urls'),whatsappVideoUrls:jsonb('whatsapp_video_urls')});
 const aiConversations=pgTable('ai_conversations',{id:integer('id'),storeId:integer('store_id'),orderId:integer('order_id'),isManual:integer('is_manual'),status:text('status')});
 const db=drizzle(pg),sent=[],created=[],logs=[];let orphan=true,settings={enabled:1,scopeMode:'all_sources',enabledProductIds:[10]},classifications=[];
 const storage={getActiveAiConversationByPhone:async()=>orphan?{id:99,storeId:91,orderId:null,isManual:0}:undefined,getAiSettings:async()=>settings,
 createOrder:async(order,items)=>{created.push({order,items});return {id:500};},createAiLog:async v=>logs.push(v),updateAiConversationLastMessage:async()=>{}};
 const a=source.indexOf('export async function handleIncomingMessage('),b=source.indexOf('/* ═',a);
 const handlerSource=source.slice(a,b).replace('export ','').replace('const { orders: ordersTable } = await import("@shared/schema");','const ordersTable=orders;').replace('const { and: drAnd, eq: drEq, inArray: drIn, desc: drDesc } = await import("drizzle-orm");','const {and:drAnd,eq:drEq,inArray:drIn,desc:drDesc}=orm;');
 const context={...entry,...scope,db,storage,orders,products,aiConversations,orm,...orm,storeCanAutoConfirm:async()=>true,
 detectProductMentionAI:async(message,names)=>{classifications.push({message,names});return null;},
 reserveAiOutreach:async(store,order,phone)=>({id:100,storeId:store,orderId:order,customerPhone:phone}),
 queueWhatsApp:async(...args)=>{sent.push(args);return true;},sendWhatsAppImage:async()=>true,sendWhatsAppFile:async()=>true,
 broadcastToStore(){},console:{log(){},warn(){},error(...e){throw Error(e.join(' '));}},Date};
 const handler=vm.runInNewContext(strip(handlerSource+';handleIncomingMessage'),context);
 return {pg,handler,sent,created,logs,classifications,setSettings:v=>settings={...settings,...v},setOrphan:v=>orphan=v};
}
test('real handler ignores private messages and disabled products without replies, orders or orphan prompts',async()=>{
 const f=await fixture();try{
 for(const msg of ['سلام','salam','خويا واش نتا فالدار','بغيت آلة الحلاقة','Foreign product'])await f.handler(91,'212601687137',msg);
 assert.equal(f.sent.length,0);assert.equal(f.created.length,0);assert.equal(f.logs.length,0);
 assert.ok(f.classifications.every(c=>c.names.length===1&&c.names[0]==='ماكينة تنعيم الجدران'));
 f.setSettings({scopeMode:'non_whatsapp'});await f.handler(91,'212601687137','بغيت ماكينة تنعيم الجدران');assert.equal(f.sent.length,0);
 }finally{await f.pg.close();}
});
test('real handler replaces an orphan chat with a qualified product order and preserves voice reply mode',async()=>{
 const f=await fixture();try{
 await f.pg.query("INSERT INTO orders(store_id,customer_phone,status,source) VALUES(91,'212601687137','nouveau','shopify')");
 await f.handler(91,'212601687137','بغيت ماكينة تنعيم الجدران',true);
 assert.equal((await f.pg.query('SELECT status FROM orders')).rows[0].status,'nouveau');
 assert.equal(f.created.length,1);assert.equal(f.created[0].order.storeId,91);assert.equal(f.created[0].order.source,'whatsapp');
 assert.equal(f.created[0].items[0].productId,10);assert.equal(f.created[0].order.totalPrice,72900);
 assert.equal((await f.pg.query('SELECT status FROM ai_conversations WHERE id=99')).rows[0].status,'closed');
 assert.equal(f.sent.length,2);assert.ok(f.sent.every(s=>s[3]===true));
 assert.ok(f.sent.some(s=>s[2].includes('729')));assert.equal(f.classifications.length,0);
 }finally{await f.pg.close();}
});
test('an ad product headline can qualify a generic prefilled greeting, but an unrecognized ad cannot',async()=>{
 const f=await fixture();try{
 f.setOrphan(false);await f.handler(91,'212601687137','سلام',false,'عرض ماكينة تنعيم الجدران');assert.equal(f.created.length,1);
 await f.handler(91,'212600000002','سلام',false,'Unknown ad');assert.equal(f.created.length,1);
 }finally{await f.pg.close();}
});

test('a manual takeover during product matching prevents retiring the old chat or creating a new order',async()=>{
 const f=await fixture();try{await f.pg.query('UPDATE ai_conversations SET is_manual=1');
 await f.handler(91,'212601687137','بغيت ماكينة تنعيم الجدران');
 assert.equal(f.created.length,0);assert.equal(f.sent.length,0);
 assert.equal((await f.pg.query('SELECT status FROM ai_conversations')).rows[0].status,'active');
 }finally{await f.pg.close();}});

test('a historical order does not authorize replies to a fresh private chat',async()=>{
 const f=await fixture();try{f.setOrphan(false);
 await f.pg.query("INSERT INTO orders(store_id,customer_phone,status,source) VALUES(91,'212601687137','nouveau','shopify')");
 for(const text of ['سلام','غدا نتلاقاو خويا'])await f.handler(91,'212601687137',text);
 assert.equal(f.created.length,0);assert.equal(f.sent.length,0);
 for(const text of ['فين الكوموند ديالي','بغيت نعدل معلومات الطلب','where is my order','ma commande est où'])assert.equal(entry.salesOrderFollowUp(text),true);
 assert.equal(entry.salesOrderFollowUp('بغيت ماكينة تنعيم الجدران'),false);
 }finally{await f.pg.close();}});
