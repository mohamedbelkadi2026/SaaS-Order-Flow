import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import vm from "node:vm";

const source = readFileSync(new URL("../server/lightfunnels-routes.ts", import.meta.url), "utf8");
const code = stripTypeScriptTypes(source.replace(/^import .*;$/gm, "").replace("export function", "function"));
function fixture() {
  const routes = {};
  const row = { id: 7, storeId: 11, provider: "lightfunnels", isActive: 1, credentials: '{"lightfunnelsStoreId":"store_A"}', oauthRefreshToken: "old", oauthAccessToken: "expired", oauthExpiresAt: new Date(0) };
  let refreshes = 0, orders = 0, lock = Promise.resolve();
  const query = () => { const q = { from: () => q, where: () => q, for: async () => [row], then: resolve => resolve([row]) }; return q; };
  const db = { select: query, update: () => ({set: values => ({where: async () => Object.assign(row, values)})}), transaction: fn => { const next = lock.then(() => fn(db)); lock = next.catch(() => {}); return next; } };
  const storage = { getOrderByNumber: async () => null, checkPaywall: async () => ({isBlocked:false}), createOrder: async order => { orders++; return {id:1,...order}; }, getNextAgent: async () => null, incrementMonthlyOrders: async () => {}, incrementIntegrationOrdersCount: async () => {} };
  const ctx = { Buffer, Date, URL, URLSearchParams, AbortSignal, Object, console, createHmac, randomBytes, timingSafeEqual, process:{env:{SESSION_SECRET:"session",LIGHTFUNNELS_CLIENT_ID:"client",LIGHTFUNNELS_CLIENT_SECRET:"secret"}}, db, storeIntegrations:{}, storage, eq:()=>null,and:()=>null, encrypt:v=>v,decrypt:v=>v, fetch:async url => { if(url.includes("access_token")) {refreshes++;return {ok:true,json:async()=>({access_token:"fresh",refresh_token:"rotated",expires_in:7200})};} return {ok:true,json:async()=>({data:{account:{stores:[{uid:"store_A",id:"global_A",name:"Boutique"}]}}})}; } };
  vm.runInNewContext(code + "\nregisterLightfunnelsRoutes(app);", {...ctx, app:{get:(p,h)=>routes["GET "+p]=h,post:(p,h)=>routes["POST "+p]=h}});
  async function invoke(path, extra={}) {
    const out={status:200,body:null}; const res={status(n){out.status=n;return this},sendStatus(n){out.status=n;return this},json(v){out.body=v;return this},send(v){out.body=v;return this}};
    await routes[path]({isAuthenticated:()=>true,user:{storeId:11,id:1},params:{id:"7"},body:{},headers:{},...extra},res);return out;
  }
  return {invoke,row,refreshes:()=>refreshes,orders:()=>orders};
}
test("OAuth requests current store and funnel permissions", async () => {
  const f=fixture();const r=await f.invoke("POST /api/lightfunnels/connect");
  assert.equal(r.status,200);assert.equal(new URL(r.body.url).searchParams.get("scope"),"orders,products,customers,stores,funnels_2");
});
test("parallel store requests refresh a rotating token only once and return verified store uid", async () => {
  const f=fixture();const results=await Promise.all([f.invoke("POST /api/lightfunnels/stores/:id"),f.invoke("POST /api/lightfunnels/stores/:id")]);
  assert.equal(f.refreshes(),1);assert.equal(f.row.oauthRefreshToken,"rotated");for(const result of results){assert.equal(result.status,200);assert.equal(result.body.stores[0].id,"store_A");}
});
test("webhook validates documented JSON signature and ignores other boutiques",async()=>{
  const f=fixture();const body={node:{id:"123",name:"Order",store_id:"store_B"}};
  const signature=createHmac("sha256","secret").update(JSON.stringify(body)).digest("base64");
  const rawBody=Buffer.from(JSON.stringify(body,null,2));
  const result=await f.invoke("POST /api/lightfunnels/webhook/:id",{body,rawBody,headers:{"lightfunnels-hmac":signature}});
  assert.equal(result.status,200);assert.equal(result.body.reason,"other_lightfunnels_store");assert.equal(f.orders(),0);
  assert.equal((await f.invoke("POST /api/lightfunnels/webhook/:id",{body,rawBody,headers:{"lightfunnels-hmac":"bad"}})).status,403);
});
