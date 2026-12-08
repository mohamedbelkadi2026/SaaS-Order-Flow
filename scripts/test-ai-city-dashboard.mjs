import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
import vm from 'node:vm';
import {PGlite} from '@electric-sql/pglite';
const read=p=>readFile(new URL('../'+p,import.meta.url),'utf8');
const clean=s=>stripTypeScriptTypes(s.replace(/^import .*;\n/gm,''),{mode:'transform'}).replace(/^export /gm,'');
const aliases=vm.runInNewContext(clean(await read('server/services/city-aliases.ts'))+';({normalizeCityKey,resolveCityAlias})');
const citySource=await read('server/ai-delivery-city.ts'),dashSource=await read('server/ai-confirmation-dashboard.ts');
async function cityFixture(){
 const pg=new PGlite();await pg.exec(`CREATE TABLE orders(id int,store_id int,carrier_id int,carrier_name text,shipping_provider text,magasin_id int);
 CREATE TABLE carrier_accounts(id int,store_id int,carrier_name text,is_active int,is_default int,magasin_id int,assignment_rule text,assignment_data text);
 CREATE TABLE carrier_cities(store_id int,carrier_name text,account_id int,cities jsonb);
 CREATE TABLE store_integrations(store_id int,provider text,credentials text,type text,is_active int,magasin_id int);
 CREATE TABLE ozon_express_cities(store_id int,name text,external_id text);
 CREATE TABLE waselex_cities(name text,external_id int);
 CREATE TABLE nearya_regions(name text,external_id text);
 INSERT INTO orders VALUES(1,91,NULL,NULL,NULL,NULL),(2,92,NULL,NULL,NULL,NULL);
 INSERT INTO carrier_accounts VALUES(10,91,'ozonexpress',1,1,NULL,'default',NULL),(20,92,'ozonexpress',1,1,NULL,'default',NULL);
 INSERT INTO ozon_express_cities VALUES(91,'Agadir','101'),(91,'Casablanca - Lissasfa','102'),(92,'Agadir Centre','999');`);
 const queries=[],pool={query:async(sql,args)=>{queries.push(sql);const r=await pg.query(sql,args);return {rows:r.rows,rowCount:r.affectedRows || r.rows.length};}};
 const api=vm.runInNewContext(clean(citySource)+';({getAiCityContext,matchAiCarrierCity,aiCityValues,resolveAiCityValues})',{...aliases,pool,MOROCCAN_CITIES:['Agadir','Rabat'],Date});
 return {pg,pool,api,queries};
}
test('AI city resolves the tenant official carrier spelling and preserves neighbourhood boundaries',async()=>{
 const f=await cityFixture();try{
 for(const raw of ['أكادير','اكادير','AGADIR','Agadir']){
  const result=await f.api.resolveAiCityValues(91,1,raw);assert.equal(result.customerCity,'Agadir');assert.equal(result.carrierId,10);assert.equal(result.shippingProvider,'ozonexpress');
 }
 assert.equal(await f.api.resolveAiCityValues(91,2,'Agadir'),null);
 assert.equal(await f.api.resolveAiCityValues(91,1,'Casa'),null);
 assert.equal(await f.api.resolveAiCityValues(91,1,'Agadir Centre'),null);
 assert.equal(await f.api.resolveAiCityValues(92,2,'Agadir'),null);
 assert.ok(f.queries.every(q=>q.startsWith('SELECT')));
 }finally{await f.pg.close();}
});
test('explicit account, magasin ownership, ambiguity, defaults and city routing do not cross tenants',async()=>{
 const f=await cityFixture();try{
 await f.pg.exec("INSERT INTO carrier_accounts VALUES(11,91,'waselex',1,0,NULL,'city','[\"أكادير\"]');INSERT INTO waselex_cities VALUES('AGADIR',1119);");
 let city=await f.api.resolveAiCityValues(91,1,'أكادير');assert.equal(city.carrierId,11);assert.equal(city.waselexCityId,1119);assert.equal(city.customerCity,'AGADIR');
 await f.pg.exec('UPDATE orders SET carrier_id=10 WHERE id=1');city=await f.api.resolveAiCityValues(91,1,'أكادير');assert.equal(city.carrierId,10);
 await f.pg.exec('UPDATE orders SET carrier_id=20 WHERE id=1');assert.equal(await f.api.resolveAiCityValues(91,1,'أكادير'),null);
 await f.pg.exec('UPDATE orders SET carrier_id=NULL WHERE id=1;UPDATE carrier_accounts SET is_default=0,assignment_rule=\'default\' WHERE store_id=91');
 assert.equal(await f.api.resolveAiCityValues(91,1,'أكادير'),null);
 await f.pg.exec('UPDATE carrier_accounts SET magasin_id=5 WHERE id=10;UPDATE orders SET carrier_id=10,magasin_id=6 WHERE id=1');assert.equal(await f.api.resolveAiCityValues(91,1,'أكادير'),null);
 }finally{await f.pg.close();}
});
test('name-only city cache stays account scoped; no carrier uses only the generic existing city list',async()=>{
 const f=await cityFixture();try{
 await f.pg.exec("UPDATE carrier_accounts SET carrier_name='digylog' WHERE id=10;INSERT INTO carrier_cities VALUES(91,'digylog',99,'[\"Agadir\"]');");
 assert.equal(await f.api.resolveAiCityValues(91,1,'أكادير'),null);
 await f.pg.exec("UPDATE carrier_cities SET account_id=10;UPDATE carrier_accounts SET magasin_id=37 WHERE id=10");assert.equal((await f.api.resolveAiCityValues(91,1,'أكادير')).customerCity,'Agadir');
 await f.pg.exec('DELETE FROM carrier_accounts WHERE store_id=91');const generic=await f.api.resolveAiCityValues(91,1,'أكادير');assert.equal(generic.customerCity,'Agadir');assert.equal(generic.carrierId,undefined);
 assert.equal(f.api.matchAiCarrierCity('Agadir',{provider:'x',accountId:1,cities:[{name:'Agadir',id:'1'},{name:'Agadir',id:'2'}]}),null);
 }finally{await f.pg.close();}
});
async function dashboardFixture(){
 const pg=new PGlite();await pg.exec(`
 CREATE TABLE orders(id int PRIMARY KEY, store_id int, order_number text, customer_name text, customer_city text, source text, status text, created_at timestamp);
 CREATE TABLE ai_conversations(id int, store_id int, order_id int, created_at timestamp, confirmed_at timestamp, needs_attention int, is_manual int, status text, created_order_id int, customer_phone text, meta_phone_number_id text);
 CREATE TABLE ai_logs(store_id int,order_id int,role text);
 CREATE TABLE products(id int PRIMARY KEY,store_id int,name text);
 CREATE TABLE order_items(order_id int,product_id int,raw_product_name text);
 CREATE TABLE meta_whatsapp_inbox(message_id text PRIMARY KEY,store_id int,phone text,phone_number_id text,created_at timestamptz);
 INSERT INTO products VALUES(10,91,'Wall sander'),(20,92,'Foreign product');
 INSERT INTO orders VALUES
   (1,91,'WA-1','Own buyer','Agadir','whatsapp','confirme','2026-11-29 10:10'),
   (2,91,'SITE-2','Manual buyer','Rabat','shopify','confirme','2026-11-29 09:00'),
   (3,91,'SITE-3','Buyer3','Rabat',' WooCommerce ','annulé fake','2026-11-29 09:00'),
   (4,92,'SECRET','Foreign','Other','whatsapp','confirme','2026-11-29 09:00'),
   (5,91,'FAIL','Buyer5','Agadir','youcan','nouveau','2026-11-29 09:00'),
   (6,91,'BOUNDARY','Buyer6','Agadir','manual','nouveau','2026-11-28 23:30'),
   (7,91,'SITE-7','Buyer7','Rabat','lightfunnels','nouveau','2026-11-29 09:00'),
   (8,91,'OUTSIDE','Buyer8','Rabat','woocommerce','nouveau','2026-11-29 23:00'),
   (9,91,'SITE-9','Buyer9','Rabat','wordpress','confirme','2026-11-29 09:00');
 INSERT INTO ai_conversations VALUES
   (1,91,1,'2026-11-29 10:00','2026-11-29 10:10',0,0,'confirmed',NULL,'212612345600','A'),
   (2,91,NULL,'2026-11-29 10:00','2026-11-29 10:10',0,0,'confirmed',1,'212612345600','A'),
   (3,91,2,'2026-11-29 10:00',NULL,0,0,'active',NULL,'0612345601','A'),
   (4,91,3,'2026-11-29 10:00',NULL,0,0,'cancelled',NULL,'212612345602','A'),
   (5,92,4,'2026-11-29 10:00','2026-11-29 10:05',0,0,'confirmed',NULL,'212612345602','A'),
   (6,91,5,'2026-11-29 10:00',NULL,0,0,'send_failed',NULL,'212612345603','A'),
   (7,91,NULL,'2026-11-29 10:00',NULL,0,0,'active',NULL,'212612345604','A'),
   (8,91,6,'2026-11-29 10:00',NULL,1,1,'manual',NULL,'212612345605','A'),
   (9,91,9,'2026-11-29 10:00','2026-11-30 10:05',0,0,'confirmed',NULL,'212612345606','A');
 INSERT INTO ai_logs VALUES(91,1,'assistant'),(91,1,'assistant'),(91,2,'assistant'),(92,4,'assistant'),(91,6,'assistant');
 INSERT INTO order_items VALUES(1,10,'Wall sander'),(1,10,'Wall sander'),(2,10,'Wall sander'),(3,10,'Wall sander'),(4,20,'Foreign');
 INSERT INTO meta_whatsapp_inbox VALUES
   ('first','91','212612345600','A','2026-11-28 23:00+00'),
   ('site','91','212612345601','A','2026-11-29 10:01+00'),
   ('before-site','91','212612345601','A','2026-11-29 09:59+00'),
   ('other-sender','91','212612345601','B','2026-11-29 10:02+00'),
   ('lead','91','212612345604','A','2026-11-29 10:03+00'),
   ('other-source','91','212612345605','A','2026-11-29 10:04+00'),
   ('outside','91','212612345601','A','2026-11-29 23:00+00'),
   ('different-store','92','212612345602','A','2026-11-29 10:04+00');
 `);
 // PGlite ships no IANA timezone data. For these November fixtures use Morocco's
 // verified +01:00 offset; production retains Africa/Casablanca for Ramadan/DST.
 assert.ok(dashSource.includes("AT TIME ZONE 'Africa/Casablanca'"));
 const pool={query:async(sql,args)=>({rows:(await pg.query(sql.replaceAll("'Africa/Casablanca'","INTERVAL '+01:00'"),args)).rows})},routes=new Map(),auth=()=>{};
 const api=vm.runInNewContext(clean(dashSource)+';({AI_DASHBOARD_SQL,aiDashboardRange,registerAiDashboardRoutes})',{pool,requireAuth:auth,Date});
 api.registerAiDashboardRoutes({get:(url,...h)=>routes.set(url,h)});
 const get=async(storeId,start='2026-11-29',end=start,source=undefined)=>{let status=200,data;const h=routes.get('/api/automation/ai-dashboard');assert.equal(h[0],auth);await h.at(-1)({user:{storeId},query:{start,end,source}},{set(){},status(n){status=n;return this;},json(v){data=v;}});return {status,data};};
 return {pg,api,get};
}
test('dashboard counts all received orders once and compares outcomes by order source',async()=>{
 const f=await dashboardFixture();try{
   const {status,data}=await f.get(91);
   assert.equal(status,200);
   assert.equal(data.summary.received,7);
   assert.equal(data.summary.processed,5);
   assert.equal(data.summary.confirmed,2);
   assert.equal(data.summary.rate,28.6);
   assert.equal(data.summary.aiCancelled,1);
   assert.equal(data.summary.cancelled,1);
   assert.equal(data.summary.attention,1);
   assert.equal(data.summary.failed,1);
   assert.equal(data.daily[0].received,7);
   assert.equal(data.products[0].received,3);
   assert.equal(data.products[0].confirmed,1);
   assert.ok(!JSON.stringify(data).includes('SECRET'));
   assert.ok(!JSON.stringify(data).includes('Foreign'));
   assert.equal(data.recent.find(r=>r.id===2).confirmedByAi,false);
   assert.equal(data.recent.find(r=>r.id===7).processed,false);
   assert.equal((await f.get(92)).data.summary.confirmed,1);

   const site=(await f.get(91,'2026-11-29','2026-11-29','site')).data;
   assert.equal(site.summary.received,5);
   assert.equal(site.summary.confirmed,1);
   assert.equal(site.summary.rate,20);
   assert.equal(site.summary.cancelled,1);
   assert.equal(site.daily[0].received,5);
   assert.ok(site.recent.every(r=>r.channel==='site'));

   const direct=(await f.get(91,'2026-11-29','2026-11-29','direct')).data;
   assert.equal(direct.summary.received,1);
   assert.equal(direct.summary.confirmed,1);
   assert.equal(direct.summary.rate,100);
   assert.equal(direct.summary.averageMinutes,10);

   const empty=(await f.get(91,'2026-10-01')).data;
   assert.equal(empty.summary.received,0);
   assert.equal(empty.summary.rate,null);
   assert.equal(empty.recent.length,0);
 }finally{await f.pg.close();}
});
test('received WhatsApp messages use their own date, account, number and prior order context',async()=>{
 const f=await dashboardFixture();try{
   const all=(await f.get(91)).data;
   assert.equal(all.summary.messages,6);
   assert.equal(all.sources.find(row=>row.name==='site').messages,1);
   assert.equal(all.sources.find(row=>row.name==='direct').messages,4);
   assert.equal(all.sources.find(row=>row.name==='other').messages,1);
   const site=(await f.get(91,'2026-11-29','2026-11-29','site')).data;
   assert.equal(site.summary.messages,1);
   assert.equal((await f.get(92)).data.summary.messages,1);
 }finally{await f.pg.close();}
});
test('dashboard rejects foreign store spoofing, invalid and excessively broad date ranges',async()=>{
 const f=await dashboardFixture();try{
 for(const [a,b]of [['2026-02-30','2026-03-01'],['2026-11-30','2026-11-01'],['2020-01-01','2026-11-29'],['bad','2026-11-29']])assert.equal((await f.get(91,a,b)).status,400);
 assert.equal((await f.get(91,'2026-11-29','2026-11-29','invalid')).status,400);
 assert.equal((await f.get(undefined)).status,403);assert.equal((await f.get(0)).status,403);
 }finally{await f.pg.close();}
});
