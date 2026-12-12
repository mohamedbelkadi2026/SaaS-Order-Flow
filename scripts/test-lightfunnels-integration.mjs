import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import vm from "node:vm";

const source = readFileSync(new URL("../server/lightfunnels-routes.ts", import.meta.url), "utf8");
const code = stripTypeScriptTypes(source.replace(/^import .*;$/gm, "").replace("export function", "function").replace('await import("./sse")', "{ broadcastToStore() {} }"));
function fixture({ stores = [{uid:"store_A",id:"global_A",name:"Boutique"}] } = {}) {
  const routes = {};
  const row = { id: 7, storeId: 11, provider: "lightfunnels", isActive: 1, credentials: '{"lightfunnelsStoreId":"store_A"}', oauthRefreshToken: "old", oauthAccessToken: "expired", oauthExpiresAt: new Date(0) };
  let refreshes = 0, orders = 0, lock = Promise.resolve();
  const query = () => { const q = { from: () => q, where: () => q, orderBy: () => q, for: async () => [row], then: resolve => resolve([row]) }; return q; };
  const db = { select: query, update: () => ({set: values => ({where: async () => Object.assign(row, values)})}), transaction: fn => { const next = lock.then(() => fn(db)); lock = next.catch(() => {}); return next; } };
  const storage = { getOrderByNumber: async () => null, checkPaywall: async () => ({isBlocked:false}), createOrder: async order => { orders++; return {id:1,...order}; }, getNextAgent: async () => null, incrementMonthlyOrders: async () => {}, incrementIntegrationOrdersCount: async () => {} };
  const funnelRequests = [];
  let webhooks = 0;
  const fetch = async (url, options) => {
    if (url.includes("access_token")) {
      refreshes++;
      return { ok: true, json: async () => ({ access_token: "fresh", refresh_token: "rotated", expires_in: 7200 }) };
    }
    const { query, variables } = JSON.parse(options.body);
    if (query.includes("TajerGrowLightfunnelsFunnels")) {
      funnelRequests.push(variables.after);
      const first = variables.after === null;
      return { ok: true, json: async () => ({ data: { funnels: {
        edges: [{ node: { uid: first ? "fun_A" : "fun_B", name: first ? "Funnel A" : "Funnel B" } }],
        pageInfo: { hasNextPage: first, endCursor: first ? "page-2" : null },
      } } }) };
    }
    if (query.includes("createWebhook")) {
      webhooks++;
      return { ok: true, json: async () => ({ data: { createWebhook: { type: "order/confirmed" } } }) };
    }
    return { ok: true, json: async () => ({ data: { account: { stores } } }) };
  };
  const ctx = { Buffer, Date, URL, URLSearchParams, AbortSignal, Object, console, createHmac, randomBytes, timingSafeEqual, process:{env:{SESSION_SECRET:"session",LIGHTFUNNELS_CLIENT_ID:"client",LIGHTFUNNELS_CLIENT_SECRET:"secret"}}, db, storeIntegrations:{}, storage, eq:()=>null,and:()=>null, encrypt:v=>v,decrypt:v=>v, fetch };
  vm.runInNewContext(code + "\nregisterLightfunnelsRoutes(app);", {...ctx, app:{get:(p,h)=>routes["GET "+p]=h,post:(p,h)=>routes["POST "+p]=h}});
  async function invoke(path, extra={}) {
    const out={status:200,body:null}; const res={status(n){out.status=n;return this},sendStatus(n){out.status=n;return this},json(v){out.body=v;return this},send(v){out.body=v;return this}};
    await routes[path]({isAuthenticated:()=>true,user:{storeId:11,id:1},params:{id:"7"},body:{},headers:{},...extra},res);return out;
  }
  return { invoke, row, refreshes: () => refreshes, orders: () => orders, webhooks: () => webhooks, funnelRequests };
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

test("a funnel-only account can discover and activate a funnel on the second page", async () => {
  const f = fixture({ stores: [] });
  Object.assign(f.row, { isActive: 0, credentials: "{}" });
  const listed = await f.invoke("POST /api/lightfunnels/funnels/:id");
  assert.equal(listed.status, 200);
  assert.deepEqual(f.funnelRequests, [null, "page-2"]);
  assert.equal(listed.body.funnels[1].id, "fun_B");

  const route = "POST /api/lightfunnels/select-store";
  const activation = remoteFunnelId => f.invoke(route, { body: { integrationId: 7, sourceKind: "funnel", remoteFunnelId } });
  assert.equal((await activation("unknown")).status, 403);
  assert.equal(f.webhooks(), 0);
  assert.equal((await activation("fun_B")).status, 200);
  assert.equal(f.webhooks(), 1);
  assert.equal(JSON.parse(f.row.credentials).lightfunnelsFunnelId, "fun_B");
  const status = await f.invoke("GET /api/lightfunnels/status");
  assert.equal(status.body.connections[0].connected, true);
  assert.equal((await activation("fun_A")).status, 409);
  assert.equal(f.webhooks(), 1);
});

test("a funnel connection imports its own signed orders without a store ID", async () => {
  const f = fixture();
  f.row.credentials = '{"lightfunnelsFunnelId":"fun_B"}';
  const send = async node => {
    const body = { node: { id: "123", name: "Order", ...node } };
    const signature = createHmac("sha256", "secret").update(JSON.stringify(body)).digest("base64");
    return f.invoke("POST /api/lightfunnels/webhook/:id", { body, headers: { "lightfunnels-hmac": signature } });
  };
  assert.equal((await send({ store_id: "store_A" })).body.reason, "funnel_not_identified");
  assert.equal((await send({ funnel_id: "fun_A" })).body.reason, "other_lightfunnels_funnel");
  assert.equal(f.orders(), 0);
  assert.equal((await send({ funnel_id: "fun_B" })).body.orderId, 1);
  assert.equal(f.orders(), 1);
});
