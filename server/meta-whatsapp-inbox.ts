import {currentMetaSender} from './meta-sender-context';
import type {Express} from 'express';
import {requireAuth} from './auth';
import {pool} from './db';
import {decrypt} from './crypto';
import {broadcastToStore} from './sse';
import {metaAiAllowed,metaGraph,metaPhone} from './meta-whatsapp-core';
import {getMetaConnection,metaWindowOpen,sendMetaMessage,type MetaConnection,type MetaOutcome} from './meta-whatsapp-service';
import {metaAudioUrl,limitedAudioBytes} from './meta-incoming-audio';

const inboxPhone = (column: string) => `regexp_replace(regexp_replace(${column},'[^0-9]','','g'),'^0([0-9]{9})$','212\\1')`;
const validPhone=(v:unknown):v is string=>typeof v==='string' && /^[1-9]\d{6,14}$/.test(v);
export const META_INBOX_CHATS_SQL=`
WITH meta_whatsapp_inbox AS (SELECT * FROM public.meta_whatsapp_inbox WHERE phone_number_id=$4),
meta_whatsapp_messages AS (SELECT * FROM public.meta_whatsapp_messages WHERE phone_number_id=$4),
meta_whatsapp_threads AS (SELECT * FROM public.meta_whatsapp_threads WHERE phone_number_id=$4),
ai_conversations AS (SELECT * FROM public.ai_conversations WHERE meta_phone_number_id=$4),
activity AS (
 SELECT phone,max(created_at) AS at FROM meta_whatsapp_inbox WHERE store_id=$1 GROUP BY phone
 UNION ALL SELECT phone,max(created_at) AS at FROM meta_whatsapp_messages WHERE store_id=$1 GROUP BY phone
 UNION ALL SELECT ${inboxPhone("customer_phone")},coalesce(last_message_at,created_at)::timestamptz
 FROM ai_conversations WHERE store_id=$1 AND status='send_failed'
), recent AS (SELECT phone,max(at) AS at FROM activity GROUP BY phone)
SELECT r.phone AS id,coalesce(nullif(contact.sender_name,''),nullif(context.customer_name,''),r.phone) AS name,
 r.at AS "lastAt",coalesce(preview.body,context.failure,'') AS preview,
 context.failure AS "confirmationError",
 (SELECT count(*)::int FROM meta_whatsapp_inbox i WHERE i.store_id=$1 AND i.phone=r.phone AND i.created_at>coalesce(t.last_read_at,'epoch'::timestamptz)) AS "unreadCount",
 CASE WHEN context.order_id IS NOT NULL AND lower(trim(coalesce(context.source,'')))<>'whatsapp' THEN 'order' ELSE 'direct' END AS origin,
 context.order_id AS "orderId",context.order_number AS "orderNumber",context.source AS "orderSource",
 t.manual_until>now() AS "manualPaused"
FROM recent r
LEFT JOIN meta_whatsapp_threads t ON t.store_id=$1 AND t.phone=r.phone
LEFT JOIN LATERAL (SELECT sender_name FROM meta_whatsapp_inbox WHERE store_id=$1 AND phone=r.phone AND sender_name IS NOT NULL ORDER BY created_at DESC,message_id DESC LIMIT 1) contact ON true
LEFT JOIN LATERAL (
 SELECT body FROM (
  SELECT CASE WHEN starts_with(body,'delivery_review_confirm:') THEN 'تأكيد الطلب' ELSE body END AS body,created_at,'i:'||message_id AS key FROM meta_whatsapp_inbox WHERE store_id=$1 AND phone=r.phone
  UNION ALL SELECT coalesce(body,'['||kind||']'),created_at,'o:'||id FROM meta_whatsapp_messages WHERE store_id=$1 AND phone=r.phone
 ) all_messages ORDER BY created_at DESC,key DESC LIMIT 1
) preview ON true
LEFT JOIN LATERAL (
 SELECT c.customer_name,o.id AS order_id,o.order_number,o.source,
  CASE WHEN c.status='send_failed' THEN coalesce(c.last_message,'La confirmation automatique n’a pas été envoyée.') END AS failure
 FROM ai_conversations c
 LEFT JOIN orders o ON o.id=coalesce(c.order_id,c.created_order_id) AND o.store_id=$1
 WHERE c.store_id=$1 AND ${inboxPhone("c.customer_phone")}=r.phone
 ORDER BY c.id DESC LIMIT 1
) context ON true
WHERE ($2='' OR r.phone ILIKE $3 OR contact.sender_name ILIKE $3 OR context.customer_name ILIKE $3 OR context.order_number ILIKE $3)
ORDER BY r.at DESC NULLS LAST,r.phone LIMIT 300`;

export const META_INBOX_MESSAGES_SQL=`WITH meta_whatsapp_inbox AS (SELECT * FROM public.meta_whatsapp_inbox WHERE phone_number_id=$5),
meta_whatsapp_messages AS (SELECT * FROM public.meta_whatsapp_messages WHERE phone_number_id=$5)
SELECT *,at::text AS "cursorAt" FROM (
 SELECT 'in:'||message_id AS id,created_at AS at,false AS outgoing,
 CASE WHEN media_mime LIKE 'audio/%' THEN 'audio' ELSE kind END AS type,CASE WHEN starts_with(body,'delivery_review_confirm:') THEN 'تأكيد الطلب' ELSE body END AS text,
 media_id,sender_name AS "senderName",'received' AS status,NULL::int AS "errorCode",'customer' AS role
 FROM meta_whatsapp_inbox WHERE store_id=$1 AND phone=$2
 UNION ALL
 SELECT 'out:'||id,created_at,true,kind,coalesce(body,'['||kind||']'),media_id,NULL,status,error_code,
 CASE WHEN request_key IS NOT NULL THEN 'agent' ELSE 'outgoing' END
 FROM meta_whatsapp_messages WHERE store_id=$1 AND phone=$2
) history WHERE ($3::timestamptz IS NULL OR (at,id)<($3,$4)) ORDER BY at DESC,id DESC LIMIT 101`;

export async function recordMetaInboxMessage(c:MetaConnection,message:any,body:string|null,audio:{id:string;mime:string}|null,contacts:any[]) {
 const phone=metaPhone(message.from);if(!validPhone(phone))return;
 const kind=String(message.type || 'unknown').slice(0,32);
 const media=['image','video','audio','document','sticker'].includes(kind)?message[kind]:null;
 const mediaId=/^\d{5,25}$/.test(String(media?.id || ''))?String(media.id):null;
 const text=body || (typeof media?.caption==='string'?media.caption:null) || `[${kind}]`;
 const sender=contacts.find(contact=>metaPhone(String(contact?.wa_id || ''))===phone)?.profile?.name;
 const referral=message.referral?.source_type==='ad'
  ? [message.referral.headline,message.referral.body].filter(v=>typeof v==='string').join('\n').slice(0,2000):null;
 const result=await pool.query(`INSERT INTO meta_whatsapp_inbox(message_id,store_id,phone,body,media_id,media_mime,kind,sender_name,state,referral_text,phone_number_id)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(message_id) DO NOTHING RETURNING message_id`,
 [message.id,c.store_id,phone,text.slice(0,10000),mediaId,String(media?.mime_type || audio?.mime || '').slice(0,120)||null,kind,
 typeof sender==='string'?sender.slice(0,120):null,metaAiAllowed(c) && (body || audio) ? 'pending' : 'done',referral,c.phone_number_id]);
 if(result.rowCount)broadcastToStore(c.store_id,'whatsapp_inbox',{phone});
}

/** A signed Business App echo is a manual takeover of that exact chat. */
export async function recordMetaManualEcho(c:MetaConnection,echo:any) {
 if (!echo || typeof echo.to !== 'string' || echo.type === 'message_edit' || echo.type === 'message_revoke') return;
 const at = Number(echo.timestamp)*1000;
 if (!Number.isFinite(at) || at < Date.now()-86_400_000 || at > Date.now()+60_000) return;
 let phone: string;
 try { phone = metaPhone(echo.to); } catch { return; }
 await pool.query(`INSERT INTO meta_whatsapp_threads(store_id,phone,manual_until,phone_number_id)
   VALUES($1,$2,$3::timestamptz+interval '24 hours',$4)
   ON CONFLICT(store_id,phone_number_id,phone)
   DO UPDATE SET manual_until=greatest(meta_whatsapp_threads.manual_until,excluded.manual_until)`,
 [c.store_id,phone,new Date(Math.min(at,Date.now())),c.phone_number_id]);
 broadcastToStore(c.store_id,'whatsapp_inbox',{phone});
}

export function registerMetaInboxRoutes(app:Express,sameOrigin:any) {
 const route=(fn:(req:any,res:any)=>Promise<any>)=>async(req:any,res:any)=>{
  res.set('Cache-Control','no-store');
  try {
   if(!Number.isSafeInteger(req.user?.storeId) || req.user.storeId<=0)return res.status(403).json({message:'Magasin requis.'});
   await fn(req,res);
  }catch {res.status(500).json({message:'Impossible de charger la messagerie WhatsApp. Réessayez.'});}
 };
 const existing=async(store:number,phone:string)=>validPhone(phone) && !!(await pool.query(`SELECT 1 FROM meta_whatsapp_inbox WHERE store_id=$1 AND phone=$2 AND phone_number_id=$3 UNION ALL SELECT 1 FROM meta_whatsapp_messages WHERE store_id=$1 AND phone=$2 AND phone_number_id=$3
  UNION ALL SELECT 1 FROM ai_conversations WHERE store_id=$1 AND ${inboxPhone("customer_phone")}=$2
    AND meta_phone_number_id=$3 AND status='send_failed' LIMIT 1`,[store,phone,currentMetaSender(store) || ''])).rowCount;
 app.get('/api/automation/meta/inbox/chats',requireAuth,route(async(req,res)=>{
  const search=typeof req.query.search==='string'?req.query.search.trim().slice(0,80):'';
  const rows=(await pool.query(META_INBOX_CHATS_SQL,[req.user.storeId,search,`%${search.replace(/[\\%_]/g,'\\$&')}%`,currentMetaSender(req.user.storeId) || ''])).rows;
  const c=await getMetaConnection(req.user.storeId);
  res.json({chats:rows,connected:!!c?.active,limit:300});
 }));
 app.get('/api/automation/meta/inbox/messages',requireAuth,route(async(req,res)=>{
  const phone=String(req.query.phone || '');
  if(!await existing(req.user.storeId,phone))return res.status(404).json({message:'Discussion introuvable.'});
  const before=typeof req.query.before==='string'?req.query.before:null;
  if(before && !Number.isFinite(Date.parse(before)))return res.status(400).json({message:'Date invalide.'});
  const rows=(await pool.query(META_INBOX_MESSAGES_SQL,[req.user.storeId,phone,before,String(req.query.beforeId || ''),currentMetaSender(req.user.storeId) || ''])).rows;
  const hasMore=rows.length>100;const selected=rows.slice(0,100).reverse();
  const windowOpen=await metaWindowOpen(req.user.storeId,phone);
  res.json({messages:selected.map((m:any)=>({...m,mediaUrl:m.media_id?`/api/automation/meta/inbox/media/${encodeURIComponent(m.media_id)}?senderId=${encodeURIComponent(currentMetaSender(req.user.storeId) || '')}`:null,media_id:undefined})),
   hasMore,before:selected[0]?.cursorAt || null,beforeId:selected[0]?.id || null,readThrough:selected.filter((m:any)=>!m.outgoing).at(-1)?.cursorAt || null,windowOpen});
 }));
 app.post('/api/automation/meta/inbox/read',requireAuth,sameOrigin,route(async(req,res)=>{
  const phone=String(req.body?.phone || ''),through=req.body?.through;
  if(!await existing(req.user.storeId,phone))return res.status(404).json({message:'Discussion introuvable.'});
  if(typeof through!=='string' || !Number.isFinite(Date.parse(through)))return res.status(400).json({message:'Date invalide.'});
  await pool.query(`INSERT INTO meta_whatsapp_threads(store_id,phone,last_read_at,phone_number_id) VALUES($1,$2,least($3,now()),$4)
   ON CONFLICT(store_id,phone_number_id,phone) DO UPDATE SET last_read_at=greatest(meta_whatsapp_threads.last_read_at,excluded.last_read_at)`,[req.user.storeId,phone,through,currentMetaSender(req.user.storeId) || '']);
  res.json({ok:true});
 }));
 app.post('/api/automation/meta/inbox/messages',requireAuth,sameOrigin,route(async(req,res)=>{
  const phone=String(req.body?.phone || ''),message=req.body?.message,requestKey=req.body?.requestId;
  if(!await existing(req.user.storeId,phone))return res.status(404).json({message:'Discussion introuvable.'});
  if(typeof message!=='string' || !message.trim() || message.length>4096 || typeof requestKey!=='string' || !/^[0-9a-f-]{36}$/i.test(requestKey))return res.status(400).json({message:'Message invalide.'});
  if(!await metaWindowOpen(req.user.storeId,phone))return res.status(409).json({message:'La fenêtre de réponse de 24 h est fermée. Attendez un nouveau message du client ou utilisez un modèle approuvé.'});
  // Durable pause applies even without an AI conversation and survives restarts.
  await pool.query(`INSERT INTO meta_whatsapp_threads(store_id,phone,manual_until,phone_number_id) VALUES($1,$2,now()+interval '10 minutes',$3)
   ON CONFLICT(store_id,phone_number_id,phone) DO UPDATE SET manual_until=greatest(meta_whatsapp_threads.manual_until,excluded.manual_until)`,[req.user.storeId,phone,currentMetaSender(req.user.storeId) || '']);
  const outcome:MetaOutcome={requestKey,manual:true};
  const sent=await sendMetaMessage(req.user.storeId,phone,{type:'text',text:{body:message.trim()}},outcome);
  broadcastToStore(req.user.storeId,'whatsapp_inbox',{phone});
  if(!sent)return res.status(outcome.uncertain?409:502).json({message:outcome.error || 'Message non envoyé.',uncertain:!!outcome.uncertain});
  res.json({ok:true,messageId:outcome.messageId,manualPaused:true});
 }));
 app.get('/api/automation/meta/inbox/media/:id',requireAuth,route(async(req,res)=>{
  const id=String(req.params.id);
  if(!/^\d{5,25}$/.test(id))return res.status(404).end();
  const own=(await pool.query(`SELECT 1 FROM meta_whatsapp_inbox WHERE store_id=$1 AND media_id=$2 AND phone_number_id=$3
   UNION ALL SELECT 1 FROM meta_whatsapp_messages WHERE store_id=$1 AND media_id=$2 AND phone_number_id=$3 LIMIT 1`,[req.user.storeId,id,currentMetaSender(req.user.storeId) || ''])).rowCount;
  if(!own)return res.status(404).end();
  const c=await getMetaConnection(req.user.storeId);if(!c?.active)return res.status(409).json({message:'Reconnectez ce numéro WhatsApp.'});
  const token=decrypt(c.token_cipher),meta=await metaGraph(token,`${id}?phone_number_id=${encodeURIComponent(c.phone_number_id)}`);
  const mime=String(meta.mime_type || '').split(';')[0].toLowerCase();
  if(String(meta.id)!==id || !/^(audio\/(ogg|opus|mpeg|mp4|aac|amr|wav|webm)|image\/(jpeg|png|webp)|video\/mp4|application\/pdf)$/.test(mime))return res.status(415).end();
  const response=await fetch(metaAudioUrl(meta.url),{headers:{Authorization:`Bearer ${token}`},redirect:'error',signal:AbortSignal.timeout(20000)});
  const bytes=await limitedAudioBytes(response);
  res.set('Content-Type',mime);res.set('X-Content-Type-Options','nosniff');res.set('Content-Disposition','inline');res.send(bytes);
 }));
}
