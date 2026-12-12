import type { Express } from "express";
import { createHmac, randomBytes, timingSafeEqual } from "crypto";
import { and, eq } from "drizzle-orm";
import { db } from "./db";
import { storeIntegrations } from "@shared/schema";
import { encrypt, decrypt } from "./crypto";
import { storage } from "./storage";

const CLIENT_ID = () => process.env.LIGHTFUNNELS_CLIENT_ID || "";
const CLIENT_SECRET = () => process.env.LIGHTFUNNELS_CLIENT_SECRET || "";
const CALLBACK = () => process.env.LIGHTFUNNELS_REDIRECT_URI || "https://www.tajergrow.com/api/lightfunnels/callback";
const GQL = "https://services.lightfunnels.com/api/v2";
const TOKEN = "https://api.lightfunnels.com/api/v3/access_token";
const equal = (a:string,b:string) => {
  const x=Buffer.from(a),y=Buffer.from(b);
  return x.length===y.length && timingSafeEqual(x,y);
};
const sign = (text:string) => createHmac("sha256",process.env.SESSION_SECRET!).update(text).digest("base64url");
async function tokenGrant(data:Record<string,string>) {
  const resp=await fetch(TOKEN,{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({...data,client_id:CLIENT_ID(),client_secret:CLIENT_SECRET()}),signal:AbortSignal.timeout(15000)});
  if(!resp.ok) throw new Error("OAuth HTTP "+resp.status);
  const json:any=await resp.json();
  if(!json.access_token || !json.refresh_token) throw new Error("Missing OAuth tokens");
  return json;
}
async function registerWebhook(accessToken:string,url:string) {
  const resp=await fetch(GQL,{method:"POST",headers:{Authorization:"Bearer "+accessToken,"Content-Type":"application/json"},body:JSON.stringify({query:"mutation ($node: WebhookInput!) { createWebhook(node:$node) { type url } }",variables:{node:{type:"order/confirmed",url,settings:{}}}}),signal:AbortSignal.timeout(15000)});
  if(!resp.ok) throw new Error("GraphQL HTTP "+resp.status);
  const result:any=await resp.json();
  if(result.errors?.length) throw new Error(String(result.errors[0].message));
  if(!result.data?.createWebhook) throw new Error("Webhook not registered");
}
// Store identity must be obtained from Lightfunnels itself, never guessed
// from the TajerGrow destination magasin or an untrusted webhook attribute.
async function listRemoteStores(accessToken:string):Promise<{id:string;name:string;domain:string}[]> {
  const response=await fetch(GQL,{
    method:"POST",
    headers:{Authorization:"Bearer "+accessToken,"Content-Type":"application/json"},
    // The order/confirmed webhook uses node.store_id ("store_..."). GraphQL
    // Store.id may be a different/global ID, so use Store.uid for matching.
    body:JSON.stringify({query:"query TajerGrowLightfunnelsStores { account { stores { id uid name defaultDomain } } }"}),
    signal:AbortSignal.timeout(15000),
  });
  if(!response.ok) throw new Error("Lightfunnels stores HTTP "+response.status);
  const data:any=await response.json();
  if(data.errors?.length) throw new Error("Lightfunnels stores: "+String(data.errors[0]?.message||"Query failed"));
  if(!Array.isArray(data.data?.account?.stores)) throw new Error("Lightfunnels returned no stores list");
  return data.data.account.stores
    .filter((row:any)=>typeof (row?.uid||row?.id)==="string"&&(row.uid||row.id))
    .map((row:any)=>({id:String(row.uid||row.id),name:String(row.name||row.uid||row.id),domain:String(row.defaultDomain||"")}));
}
type LightfunnelsSource = "store" | "funnel";
type RemoteSource = { id: string; name: string; domain: string };

async function listRemoteFunnels(accessToken: string, selectedId?: string): Promise<RemoteSource[]> {
  const funnels = new Map<string, RemoteSource>();
  const seenCursors = new Set<string>();
  let after: string | null = null;
  do {
    const response: Response = await fetch(GQL, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        query: `query TajerGrowLightfunnelsFunnels($after: String) {
          funnels(query: "order_by:id order_dir:desc", first: 25, after: $after) {
            edges { node { uid name } }
            pageInfo { hasNextPage endCursor }
          }
        }`,
        variables: { after },
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`Lightfunnels funnels HTTP ${response.status}`);
    const result: {
      errors?: { message?: string }[];
      data?: { funnels?: {
        edges: ({ node?: { uid?: string; name?: string } } | null)[];
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      } };
    } = await response.json();
    if (result.errors?.length) throw new Error(String(result.errors[0]?.message || "Funnels query failed"));
    const page = result.data?.funnels;
    if (!Array.isArray(page?.edges) || typeof page.pageInfo?.hasNextPage !== "boolean") {
      throw new Error("Lightfunnels returned no funnels list");
    }

    for (const edge of page.edges) {
      const node = edge?.node;
      if (typeof node?.uid !== "string" || !node.uid) continue;
      const funnel = { id: node.uid, name: String(node.name || node.uid), domain: "" };
      if (node.uid === selectedId) return [funnel];
      if (!selectedId) funnels.set(node.uid, funnel);
    }
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    if (page.pageInfo.hasNextPage && (!after || seenCursors.has(after))) {
      throw new Error("Lightfunnels returned an invalid funnels page cursor");
    }
    if (after) seenCursors.add(after);
  } while (after);
  return Array.from(funnels.values());
}
async function currentAccessToken(entry:typeof storeIntegrations.$inferSelect):Promise<string> {
  // Refresh tokens are single-use. Lock this connection and re-read it:
  // two simultaneous store requests must never rotate the same refresh token.
  return db.transaction(async tx => {
    const [current]=await tx.select().from(storeIntegrations).where(and(
      eq(storeIntegrations.id,entry.id),eq(storeIntegrations.storeId,entry.storeId),
      eq(storeIntegrations.provider,"lightfunnels"),
    )).for("update");
    if(!current?.oauthRefreshToken) throw new Error("Reconnectez Lightfunnels : session expirée");
    if(current.oauthAccessToken&&current.oauthExpiresAt&&new Date(current.oauthExpiresAt).getTime()>Date.now()+120000) return decrypt(current.oauthAccessToken);
    const tokens=await tokenGrant({grant_type:"refresh_token",refresh_token:decrypt(current.oauthRefreshToken)});
    await tx.update(storeIntegrations).set({
      oauthAccessToken:encrypt(tokens.access_token),oauthRefreshToken:encrypt(tokens.refresh_token),
      oauthExpiresAt:new Date(Date.now()+(Number(tokens.expires_in)||7200)*1000),
    }).where(eq(storeIntegrations.id,current.id));
    return tokens.access_token;
  });
}
function selectedRemote(entry: typeof storeIntegrations.$inferSelect): { kind: LightfunnelsSource; id: string } | null {
  try {
    const credentials = JSON.parse(entry.credentials || "{}");
    if (typeof credentials?.lightfunnelsFunnelId === "string" && credentials.lightfunnelsFunnelId) {
      return { kind: "funnel", id: credentials.lightfunnelsFunnelId };
    }
    if (typeof credentials?.lightfunnelsStoreId === "string" && credentials.lightfunnelsStoreId) {
      return { kind: "store", id: credentials.lightfunnelsStoreId };
    }
    return null;
  } catch {
    return null;
  }
}
export function registerLightfunnelsRoutes(app:Express) {
  app.get("/api/lightfunnels/status",async(req:any,res)=>{
    if(!req.isAuthenticated?.()) return res.sendStatus(401);
    const rows=await db.select().from(storeIntegrations).where(and(eq(storeIntegrations.storeId,req.user.storeId),eq(storeIntegrations.provider,"lightfunnels")));
    // Show all live boutiques, but only the newest unfinished OAuth attempt
    // per destination magasin. Old drafts remain in DB for audit and never
    // affect an active integration or existing orders.
    const visible=rows.filter(r=>r.isActive===1);
    const pending=rows.filter(r=>r.isActive!==1).sort((a,b)=>Number(b.id)-Number(a.id));
    const seenMagasins=new Set<string>();
    for(const row of pending) {
      const key=String(row.magasinId??"main");
      if(seenMagasins.has(key)) continue;
      seenMagasins.add(key);
      visible.push(row);
    }
    return res.json({configured:!!(CLIENT_ID()&&CLIENT_SECRET()&&process.env.SESSION_SECRET),connections:visible.map(r=>({
      id:r.id,magasinId:r.magasinId,
      state:r.isActive===1&&!!selectedRemote(r)?"connected":r.oauthRefreshToken?"select_store":"reauthorize",
      connected:r.isActive===1&&!!r.oauthRefreshToken&&!!selectedRemote(r),
      canSelectStore:!!r.oauthRefreshToken,
      remoteStoreId:selectedRemote(r)?.kind === "store" ? selectedRemote(r)?.id : null,name:r.connectionName,
    }))});
  });
  app.post("/api/lightfunnels/connect",async(req:any,res)=>{
    if(!req.isAuthenticated?.()) return res.sendStatus(401);
    if(!CLIENT_ID()||!CLIENT_SECRET()||!process.env.SESSION_SECRET) return res.status(503).json({message:"Configurez LIGHTFUNNELS_CLIENT_ID et LIGHTFUNNELS_CLIENT_SECRET dans Railway."});
    const magasinId=req.body?.magasinId==null?null:Number(req.body.magasinId);
    if(magasinId!==null) {
      if(!Number.isInteger(magasinId)||magasinId<=0) return res.sendStatus(400);
      const magasin=await storage.getStore(magasinId);
      if(!magasin||magasin.ownerId!==req.user.id) return res.sendStatus(403);
    }
    const payload=Buffer.from(JSON.stringify({storeId:req.user.storeId,magasinId,ts:Date.now(),nonce:randomBytes(16).toString("hex")})).toString("base64url");
    const url=new URL("https://app.lightfunnels.com/admin/oauth");
    url.searchParams.set("client_id",CLIENT_ID());
    url.searchParams.set("redirect_uri",CALLBACK());
    url.searchParams.set("scope","orders,products,customers,stores,funnels_2");
    url.searchParams.set("state",payload+"."+sign(payload));
    return res.json({url:url.toString()});
  });
  app.post("/api/lightfunnels/disconnect",async(req:any,res)=>{
    if(!req.isAuthenticated?.()) return res.sendStatus(401);
    const id=Number(req.body?.integrationId);
    if(!Number.isInteger(id)||id<=0) return res.sendStatus(400);
    const row=(await db.select().from(storeIntegrations).where(eq(storeIntegrations.id,id)))[0];
    if(!row||row.provider!=="lightfunnels"||row.storeId!==req.user.storeId) return res.sendStatus(404);
    await db.update(storeIntegrations).set({isActive:0,oauthAccessToken:null,oauthRefreshToken:null,oauthExpiresAt:null}).where(eq(storeIntegrations.id,id));
    return res.json({ok:true,message:"Lightfunnels déconnectée. Les commandes existantes sont conservées."});
  });
  app.get("/api/lightfunnels/callback",async(req:any,res)=>{
    const [payload,signature]=String(req.query.state||"").split(".");
    const code=typeof req.query.code==="string"?req.query.code:"";
    if(!process.env.SESSION_SECRET||!payload||!signature||!equal(sign(payload),signature)||!code) return res.status(400).send("OAuth state invalid");
    let state:any;
    try {state=JSON.parse(Buffer.from(payload,"base64url").toString());}catch{return res.sendStatus(400);}
    if(!Number.isInteger(state.storeId)||state.storeId<=0||!Number.isFinite(state.ts)||Date.now()-state.ts>600000||state.ts>Date.now()+30000) return res.sendStatus(400);
    try {
      const auth=await tokenGrant({grant_type:"authorization_code",code,redirect_uri:CALLBACK()});
      // Never overwrite an active boutique when a user starts another OAuth
      // connection. One Lightfunnels account can host many boutiques, and the
      // previous mapping must remain active until the new selection is complete.
      const values={oauthAccessToken:encrypt(auth.access_token),oauthRefreshToken:encrypt(auth.refresh_token),oauthExpiresAt:new Date(Date.now()+(Number(auth.expires_in)||7200)*1000),isActive:0,connectionName:"Lightfunnels — source à sélectionner"};
      const pendingRows=await db.select().from(storeIntegrations).where(and(eq(storeIntegrations.storeId,state.storeId),eq(storeIntegrations.provider,"lightfunnels")));
      // Reuse a prior unfinished attempt for the same destination instead
      // of adding a new "À reconnecter" row for every OAuth retry.
      // Never overwrite a connected boutique.
      const oldPending=pendingRows.filter(r=>r.isActive!==1&&(r.magasinId??null)===(state.magasinId??null)).sort((a,b)=>b.id-a.id)[0];
      if(oldPending) {
        await db.update(storeIntegrations).set({...values,credentials:"{}"}).where(eq(storeIntegrations.id,oldPending.id));
      } else {
        await db.insert(storeIntegrations).values({storeId:state.storeId,magasinId:state.magasinId??null,type:"store",provider:"lightfunnels",credentials:"{}",...values});
      }
      // Keep the integration inactive until an authorized source is selected.
      return res.redirect("/integrations?lightfunnels=select_store");
    }catch(err:any){console.error("[LIGHTFUNNELS] OAuth/setup:",err?.message);return res.redirect("/integrations?lightfunnels=error");}
  });
  const getAuthorizedLightfunnelsSources = (kind: LightfunnelsSource) => async(req:any,res:any) => {
    if(!req.isAuthenticated?.()) return res.sendStatus(401);
    const id=Number(req.params.id);
    if(!Number.isInteger(id)||id<=0) return res.sendStatus(400);
    const entry=(await db.select().from(storeIntegrations).where(eq(storeIntegrations.id,id)))[0];
    if(!entry||entry.provider!=="lightfunnels"||entry.storeId!==req.user.storeId||!entry.oauthRefreshToken) return res.sendStatus(404);
    try {
      const access = await currentAccessToken(entry);
      if (kind === "funnel") return res.json({ funnels: await listRemoteFunnels(access) });
      return res.json({ stores: await listRemoteStores(access) });
    } catch(err:any) {
      const reason=String(err?.message||"");
      const label = kind === "funnel" ? "funnels" : "boutiques";
      const scope = kind === "funnel" ? "funnels_2" : "stores";
      if (/don't have access|access to this resource|permission|unauthori[sz]ed|forbidden|HTTP (401|403)/i.test(reason)) {
        return res.status(403).json({
          code: kind === "funnel" ? "LIGHTFUNNELS_FUNNELS_SCOPE_REQUIRED" : "LIGHTFUNNELS_STORES_SCOPE_REQUIRED",
          message: `Lightfunnels refuse l'accès aux ${label}. Reconnectez votre compte pour autoriser « ${scope} ».`,
        });
      }
      console.error("[LIGHTFUNNELS] list sources", kind, reason);
      return res.status(502).json({ message: `Impossible de charger les ${label} Lightfunnels.` });
    }
  };
  // Prefer POST for the store selector: some PWA/CDN navigation fallbacks
  // incorrectly answer uncached GETs with index.html (HTTP 200).
  // Both verbs remain authenticated and tenant-scoped.
  app.get("/api/lightfunnels/stores/:id", getAuthorizedLightfunnelsSources("store"));
  app.post("/api/lightfunnels/stores/:id", getAuthorizedLightfunnelsSources("store"));
  app.post("/api/lightfunnels/funnels/:id", getAuthorizedLightfunnelsSources("funnel"));
  app.post("/api/lightfunnels/select-store",async(req:any,res)=>{
    if(!req.isAuthenticated?.()) return res.sendStatus(401);
    const id=Number(req.body?.integrationId);
    const kind: LightfunnelsSource = req.body?.sourceKind === "funnel" ? "funnel" : "store";
    if (req.body?.sourceKind !== undefined && req.body.sourceKind !== kind) return res.sendStatus(400);
    const requestedId = kind === "funnel" ? req.body?.remoteFunnelId : req.body?.remoteStoreId;
    const remoteId = typeof requestedId === "string" ? requestedId.trim() : "";
    if (!Number.isInteger(id) || id <= 0 || !remoteId || remoteId.length > 150) return res.sendStatus(400);
    const [entry] = await db.select().from(storeIntegrations).where(eq(storeIntegrations.id, id));
    if (!entry || entry.provider !== "lightfunnels" || entry.storeId !== req.user.storeId || !entry.oauthRefreshToken) return res.sendStatus(404);

    const current = selectedRemote(entry);
    if (entry.isActive === 1 && (current?.kind !== kind || current.id !== remoteId)) {
      return res.status(409).json({ message: "Déconnectez la source avant de la modifier." });
    }

    try {
      const access = await currentAccessToken(entry);
      const sources = kind === "funnel" ? await listRemoteFunnels(access, remoteId) : await listRemoteStores(access);
      const remote = sources.find(source => source.id === remoteId);
      if (!remote) return res.status(403).json({ message: "Cette source n’appartient pas au compte Lightfunnels autorisé." });

      const result = await db.transaction(async tx => {
        const connections = await tx.select().from(storeIntegrations).where(and(
          eq(storeIntegrations.storeId, entry.storeId), eq(storeIntegrations.provider, "lightfunnels"),
        )).orderBy(storeIntegrations.id).for("update");
        const fresh = connections.find(connection => connection.id === entry.id);
        if (!fresh?.oauthRefreshToken) return { status: 404 };
        if (fresh.oauthRefreshToken !== entry.oauthRefreshToken && fresh.oauthAccessToken
          && decrypt(fresh.oauthAccessToken) !== access) {
          return { status: 409, message: "L’autorisation a changé. Rechargez la page et réessayez." };
        }
        if (fresh.isActive === 1) {
          const selected = selectedRemote(fresh);
          if (selected?.kind !== kind || selected.id !== remoteId) {
            return { status: 409, message: "Déconnectez la source avant de la modifier." };
          }
          return { ok: true, storeName: remote.name };
        }

        if (connections.some(other => {
          const selected = selectedRemote(other);
          return other.id !== entry.id && other.isActive === 1 && selected?.kind === kind && selected.id === remoteId;
        })) {
          return { status: 409, message: "Cette source Lightfunnels est déjà connectée à TajerGrow." };
        }

        await registerWebhook(access, "https://www.tajergrow.com/api/lightfunnels/webhook/" + entry.id);
        const credentials = kind === "funnel"
          ? { lightfunnelsFunnelId: remote.id, lightfunnelsFunnelName: remote.name }
          : { lightfunnelsStoreId: remote.id, lightfunnelsStoreName: remote.name };
        await tx.update(storeIntegrations).set({
          credentials: JSON.stringify(credentials),
          connectionName: kind === "funnel" ? "Lightfunnels — Funnel : " + remote.name : "Lightfunnels — " + remote.name,
          isActive: 1,
        }).where(eq(storeIntegrations.id, entry.id));
        return { ok: true, storeName: remote.name };
      });
      if (result.status) return res.status(result.status).json({ message: result.message });
      return res.json(result);
    } catch (err: any) {
      console.error("[LIGHTFUNNELS] select source", kind, err.message);
      return res.status(502).json({ message: "Échec de connexion Lightfunnels : " + err.message });
    }
  });
  app.post("/api/lightfunnels/webhook/:id",async(req:any,res)=>{
    const id=Number(req.params.id);
    if(!Number.isInteger(id)||id<=0||!CLIENT_SECRET()) return res.sendStatus(404);
    const signature=String(req.headers["lightfunnels-hmac"]||"");
    if(!signature||!req.body||typeof req.body!=="object") return res.sendStatus(403);
    // Lightfunnels documents signing JSON.stringify(body). Also accept exact
    // raw bytes for senders that sign the wire representation.
    const serialized=Buffer.from(JSON.stringify(req.body));
    const candidates=req.rawBody instanceof Buffer?[req.rawBody,serialized]:[serialized];
    if(!candidates.some(body=>equal(signature,createHmac("sha256",CLIENT_SECRET()).update(body).digest("base64")))) return res.sendStatus(403);
    const entry=(await db.select().from(storeIntegrations).where(eq(storeIntegrations.id,id)))[0];
    if(!entry||entry.provider!=="lightfunnels"||entry.isActive!==1) return res.sendStatus(404);
    const o=req.body?.node;
    if(!o?.id||!o?.name) return res.sendStatus(400);
    // The webhook is account-wide. Match only the explicitly authorized source.
    const source = selectedRemote(entry);
    const incomingId = source?.kind === "funnel" ? o.funnel_id : o.store_id;
    const kind = source?.kind || "store";
    if (!source || typeof incomingId !== "string" || !incomingId) {
      return res.json({ received: true, ignored: true, reason: `${kind}_not_identified` });
    }
    if (incomingId !== source.id) {
      return res.json({ received: true, ignored: true, reason: `other_lightfunnels_${kind}` });
    }
    const orderNumber="LF-"+String(o.id).slice(0,80);
    try {
      if(await storage.getOrderByNumber(entry.storeId,orderNumber)) return res.json({received:true,duplicate:true});
      if((await storage.checkPaywall(entry.storeId)).isBlocked) return res.sendStatus(429);
      const billing=o.billing_address||{};
      const shipping=o.shipping_address||{};
      const address={...billing,...Object.fromEntries(Object.entries(shipping).filter(([,v])=>v!=null&&String(v).trim()!==""))};
      const phone=String(o.phone||address.phone||"");
      const city=String(address.city||"");
      const items=(Array.isArray(o.items)?o.items:[]).map((it:any)=>({
        productId:null,quantity:Math.max(1,Number(it.quantity)||1),price:Math.round((Number(it.price)||0)*100),
        rawProductName:String(it.title||"Produit"),sku:String(it.sku||""),
      }));
      const order=await storage.createOrder({
        storeId:entry.storeId,magasinId:entry.magasinId,integrationId:entry.id,orderNumber,
        customerName:String(o.customer?.full_name||[address.first_name,address.last_name].filter(Boolean).join(" ")||"Client"),
        customerPhone:phone,customerCity:city,customerAddress:[address.line1,address.line2].filter(Boolean).join(" "),
        totalPrice:Math.round((Number(o.total)||0)*100),productCost:0,shippingCost:0,adSpend:0,
        source:"lightfunnels",status:"nouveau",comment:String(o.notes||""),
        rawProductName:items.map((it:any)=>it.rawProductName).join(" + "),
        rawQuantity:items.reduce((n:number,it:any)=>n+it.quantity,0),
      } as any,items.map((it:any)=>({...it,orderId:0})));
      const nextAgent=await storage.getNextAgent(entry.storeId,entry.magasinId,undefined,city);
      if(nextAgent) await storage.assignOrder(order.id,nextAgent);
      await storage.incrementMonthlyOrders(entry.storeId);
      await storage.incrementIntegrationOrdersCount(entry.id);
      const {broadcastToStore}=await import("./sse");
      broadcastToStore(entry.storeId,"new_order",{id:order.id,orderNumber,source:"lightfunnels"});
      return res.json({received:true,orderId:order.id});
    }catch(err:any){
      if(err?.code==="23505")return res.json({received:true,duplicate:true});
      console.error("[LIGHTFUNNELS] webhook error:",err?.message);
      return res.status(500).json({message:"Import failed"});
    }
  });
}
