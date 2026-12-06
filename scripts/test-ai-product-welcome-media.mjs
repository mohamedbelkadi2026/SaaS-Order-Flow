import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
import {createHash} from 'node:crypto';
import vm from 'node:vm';
import {PGlite} from '@electric-sql/pglite';
const read=p=>readFile(new URL('../'+p,import.meta.url),'utf8');
const clean=s=>stripTypeScriptTypes(s.replace(/^import .*;\n/gm,''),{mode:'transform'}).replace(/^export /gm,'');
const source=await read('server/ai-product-welcome-media.ts');
const scope=await import('data:text/javascript;base64,'+Buffer.from(stripTypeScriptTypes(await read('shared/ai-order-scope.ts'),{mode:'transform'})).toString('base64'));
async function fixture(){
 const pg=new PGlite();await pg.exec(`CREATE TABLE stores(id int PRIMARY KEY);INSERT INTO stores VALUES(37),(99);
 CREATE TABLE orders(id int PRIMARY KEY,store_id int,source text,status text);INSERT INTO orders VALUES(100,37,'whatsapp','nouveau');
 CREATE TABLE ai_conversations(id int PRIMARY KEY,store_id int,order_id int,customer_phone text,meta_phone_number_id text,is_manual int,status text);INSERT INTO ai_conversations VALUES(10,37,100,'212600000001','11111',0,'active');
 CREATE TABLE products(id int PRIMARY KEY,store_id int,name text,archived_at timestamp,whatsapp_image_urls jsonb,whatsapp_video_urls jsonb,whatsapp_audio_urls jsonb,image_url text);INSERT INTO products VALUES(1,37,'الكاميرا',NULL,'["IMAGE_1","IMAGE_2","IMAGE_1"]','["VIDEO"]','["AUDIO"]',NULL),(2,99,'Foreign',NULL,'["PRIVATE"]','[]','[]',NULL);
 CREATE TABLE order_items(id int,order_id int,product_id int);INSERT INTO order_items VALUES(1,100,1);
 CREATE TABLE ai_settings(store_id int,enabled int,scope_mode text,enabled_product_ids jsonb);INSERT INTO ai_settings VALUES(37,1,'all_sources','[1]');`);
 await pg.exec(await read('migrations/2026_12_06_ai_product_welcome_media.sql'));
 const sent=[],logs=[],events=[];let paused=false,fail=false,uncertain=false,sender='11111',afterSend=async()=>{};
 const api=vm.runInNewContext(clean(source)+';sendProductWelcomeMedia',{
 ...scope,createHash,currentMetaSender:()=>sender,pool:{query:async(sql,args)=>{const r=await pg.query(sql,args);return{rows:r.rows,rowCount:r.affectedRows || r.rows.length};}},
 metaInboxPaused:async()=>paused,sendWhatsAppImage:async(...args)=>send('image',args),sendWhatsAppFile:async(...args)=>send(args[2],args),
 storage:{createAiLog:async l=>logs.push(l),updateAiConversationLastMessage:async()=>{}},broadcastToStore:(...args)=>events.push(args),Date,
 });
 async function send(kind,args){sent.push({kind,args});if(uncertain)args.at(-1).uncertain=true;await afterSend();return !fail;}
 return{pg,api,sent,logs,events,setPaused:v=>paused=v,setFailure:(v,u=false)=>{fail=v;uncertain=u;},setSender:v=>sender=v,afterSend:fn=>afterSend=fn};
}
test('qualified WhatsApp presentation sends each configured image, video and audio once across repeated calls and handlers',async()=>{const f=await fixture();try{
 assert.equal(await f.api(37,10),true);assert.deepEqual(f.sent.map(s=>s.kind),['image','image','video.mp4','audio.mp3']);assert.ok(f.sent.every(s=>s.args[0]==='212600000001'));
 assert.ok(f.sent.every(s=>s.args.at(-1).requestKey.startsWith('product-welcome:10:1:')));assert.equal(f.logs.length,4);assert.equal(f.events.filter(e=>e[1]==='message').length,4);
 assert.equal(await f.api(37,10),false);assert.equal(f.sent.length,4);assert.equal((await f.pg.query("SELECT count(*) AS n FROM ai_product_welcome_media WHERE state='accepted'")).rows[0].n,4);
 }finally{await f.pg.close();}});
for(const [label,sql] of [['private/site order',"UPDATE orders SET source='shopify'"],['confirmed order',"UPDATE orders SET status='confirme'"],['manual',"UPDATE ai_conversations SET is_manual=1"],['disabled AI',"UPDATE ai_settings SET enabled=0"],['product restriction',"UPDATE ai_settings SET enabled_product_ids='[2]'"],['scope restriction',"UPDATE ai_settings SET scope_mode='non_whatsapp'"],['archived',"UPDATE products SET archived_at=now() WHERE id=1"],['foreign product',"UPDATE order_items SET product_id=2"]])test(`welcome media never bypasses ${label}`,async()=>{const f=await fixture();try{
 await f.pg.exec(sql);assert.equal(await f.api(37,10),false);assert.equal(f.sent.length,0);
 }finally{await f.pg.close();}});
test('sender mismatch, foreign tenant and manual inbox pause send nothing',async()=>{const f=await fixture();try{
 assert.equal(await f.api(99,10),false);f.setSender('99999');assert.equal(await f.api(37,10),false);f.setSender('11111');f.setPaused(true);assert.equal(await f.api(37,10),false);assert.equal(f.sent.length,0);
 }finally{await f.pg.close();}});
test('uncertain sends are visible, not acknowledged as sent and not automatically retried',async()=>{const f=await fixture();try{
 f.setFailure(true,true);await f.api(37,10);assert.equal(f.sent.length,4);assert.ok(f.logs.every(l=>l.role==='system'));
 await f.api(37,10);assert.equal(f.sent.length,4);assert.equal((await f.pg.query("SELECT count(*) AS n FROM ai_product_welcome_media WHERE state='uncertain'")).rows[0].n,4);
 }finally{await f.pg.close();}});
test('a manual takeover between files stops the rest of the presentation',async()=>{const f=await fixture();try{
 f.afterSend(async()=>f.pg.exec('UPDATE ai_conversations SET is_manual=1'));await f.api(37,10);assert.equal(f.sent.length,1);
 }finally{await f.pg.close();}});

test('concurrent arrivals share the persistent claims rather than duplicating the presentation',async()=>{const f=await fixture();try{
 await Promise.all([f.api(37,10),f.api(37,10)]);assert.equal(f.sent.length,4);assert.equal((await f.pg.query('SELECT count(*) AS n FROM ai_product_welcome_media')).rows[0].n,4);
 }finally{await f.pg.close();}});
test('empty configurations send nothing and only actual configured files are sent',async()=>{const f=await fixture();try{
 await f.pg.exec("UPDATE products SET whatsapp_image_urls='[]',whatsapp_video_urls='[]',whatsapp_audio_urls='[]' WHERE id=1");assert.equal(await f.api(37,10),false);assert.equal(f.sent.length,0);
 await f.pg.exec("UPDATE products SET image_url='FALLBACK_IMAGE' WHERE id=1");assert.equal(await f.api(37,10),true);assert.equal(f.sent.length,1);assert.equal(f.sent[0].args[1],'FALLBACK_IMAGE');
 }finally{await f.pg.close();}});

test('returning customers can see the newly qualified ad product without changing their confirmed order',async()=>{const f=await fixture();try{
 await f.pg.exec("INSERT INTO products VALUES(3,37,'منتج ثاني',NULL,'[\"SECOND_IMAGE\"]','[]','[]',NULL);UPDATE ai_settings SET enabled_product_ids='[1,3]';UPDATE orders SET status='confirme'");
 assert.equal(await f.api(37,10),false);assert.equal(await f.api(37,10,3),true);assert.equal(f.sent.length,1);assert.equal(f.sent[0].args[1],'SECOND_IMAGE');assert.equal(await f.api(37,10,3),false);
 assert.equal(await f.api(37,10,2),false);assert.equal((await f.pg.query('SELECT product_id FROM order_items')).rows[0].product_id,1);
 }finally{await f.pg.close();}});
