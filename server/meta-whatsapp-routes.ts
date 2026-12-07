import {followupSettings,prepareDeliveryFollowupTemplates,runDeliveryFollowups} from './ai-delivery-followup';
import {registerMetaNumberRoutes} from './meta-number-routes';
import {currentMetaSender,withMetaSender} from './meta-sender-context';
import {registerAiDashboardRoutes} from './ai-confirmation-dashboard';
import {sendMetaVoiceReply,VOICE_TEST_TEXT} from './meta-voice-reply';
import type { Express } from 'express';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { requireAuth, requireAdmin } from './auth';
import { pool } from './db';
import { storage } from './storage';
import { broadcastToStore } from './sse';
import { metaDeliveryDiagnostics } from './meta-delivery-diagnostics';
import { incomingAudio, processMetaAudioJob, previewLatestMetaAudio, audioFailure } from './meta-incoming-audio';
import {registerMetaInboxRoutes,recordMetaInboxMessage,recordMetaManualEcho} from './meta-whatsapp-inbox';
import {metaInboxPaused} from './meta-whatsapp-service';
import {salesOrderFollowUp} from './whatsapp-sales-entry';
import { getMetaConnection, saveMetaConnection, sendMetaMessage, sendMetaFile, sendMetaOrderTemplate, flushMetaContent, checkMetaConnection, prepareMetaOrderTemplate, metaTemplateSetup, refreshPendingMetaTemplates } from './meta-whatsapp-service';
import { validMetaSignature, metaGraph, metaPhone, metaAiAllowed, metaIncomingText, nextMetaDeliveryStatus,
 metaInteractive, metaConnectionHealth, metaGraphVersion, MetaApiError } from './meta-whatsapp-core';

const id=z.string().regex(/^\d{5,25}$/);
const pilotAllowed=(store:number)=>String(process.env.META_WHATSAPP_PILOT_STORE_IDS || '').split(',').map(s=>Number(s.trim())).includes(store);
const ready=()=>!!(process.env.META_APP_ID && process.env.META_APP_SECRET && process.env.META_WEBHOOK_VERIFY_TOKEN && (process.env.ENCRYPTION_KEY || process.env.SESSION_SECRET));
function embeddedSignupConfig(storeId: number) {
 const configId=process.env.META_EMBEDDED_SIGNUP_CONFIG_ID?.trim();
 if(!ready() || !configId)return undefined;
 if(process.env.META_EMBEDDED_SIGNUP_ENABLED==='true')return configId;
 const pilotStores=(process.env.META_EMBEDDED_SIGNUP_PILOT_STORE_IDS || '').split(',');
 return pilotStores.some(id=>id.trim()===String(storeId)) ? configId : undefined;
}
function sameOrigin(req:any,res:any,next:any){
 const origin=req.headers.origin;
 const expected=new URL(process.env.PUBLIC_APP_URL || 'https://www.tajergrow.com').origin;
 const allowed=new Set([expected]);
 if(['tajergrow.com','www.tajergrow.com'].includes(new URL(expected).hostname)){allowed.add('https://tajergrow.com');allowed.add('https://www.tajergrow.com');}
 if(!allowed.has(origin) && !(process.env.NODE_ENV!=='production' && /^http:\/\/localhost(?::\d+)?$/.test(origin || '')))return res.status(403).json({message:'Origine non autorisée.'});
 next();
}
const safe=(fn:(req:any,res:any)=>Promise<any>)=>async(req:any,res:any)=>{
 try{await fn(req,res);}catch(error){
  const message=error instanceof z.ZodError?'Paramètres invalides.':error instanceof MetaApiError?error.message:
    error instanceof Error && /^(Ce numéro|Configurez|Identifiants|Connexion|Le modèle|La fenêtre|Ce compte|Autorisation|Configuration)/.test(error.message)?error.message:'Opération Meta impossible. Vérifiez la configuration et réessayez.';
  res.status(400).json({message});
 }
};
let workerStarted=false,workerBusy=false;
export function registerMetaWhatsappRoutes(app:Express){
 registerMetaNumberRoutes(app,sameOrigin);
 registerMetaInboxRoutes(app,sameOrigin);
 registerAiDashboardRoutes(app);
 app.get('/api/automation/meta/status',requireAuth,requireAdmin,safe(async(req,res)=>{
  const store=req.user.storeId,c=await getMetaConnection(store);
  const messages=(await pool.query(`SELECT id,phone,kind,status,error_code,created_at,updated_at FROM meta_whatsapp_messages
    WHERE store_id=$1 AND phone_number_id=$2 ORDER BY id DESC LIMIT 30`,[store,c?.phone_number_id || ''])).rows;
  const queue=(await pool.query(`SELECT state,count(*)::int AS count FROM meta_whatsapp_content_queue WHERE store_id=$1 AND phone_number_id=$2 GROUP BY state`,[store,c?.phone_number_id || ''])).rows;
  res.json({deliveryFollowup:await followupSettings(store,c?.phone_number_id || ''),voiceReplies:!!c?.voice_replies,configured:!!c,active:!!c?.active,displayPhone:c?.display_phone || '',wabaId:c?.waba_id || '',phoneNumberId:c?.phone_number_id || '',
   connectionHealth:metaConnectionHealth(c),template:metaTemplateSetup(c),appReady:ready(),pilotAllowed:pilotAllowed(store),embeddedReady:!!embeddedSignupConfig(store),
   appId:process.env.META_APP_ID || '',graphVersion:metaGraphVersion(),
   webhookUrl:`${new URL(process.env.PUBLIC_APP_URL || 'https://www.tajergrow.com').origin}/api/meta/whatsapp/webhook`,messages,queue});
 }));
 app.post('/api/automation/meta/check',requireAuth,requireAdmin,sameOrigin,safe(async(req,res)=>{
  res.json({connectionHealth:await checkMetaConnection(req.user.storeId)});
 }));
 app.post('/api/automation/meta/voice-replies',requireAuth,requireAdmin,sameOrigin,safe(async(req,res)=>{
  const {enabled}=z.object({enabled:z.boolean()}).parse(req.body);
  const c=await getMetaConnection(req.user.storeId);
  if(!c?.active)return res.status(400).json({message:'Connectez votre WhatsApp officiel avant de choisir les réponses vocales.'});
  await pool.query('UPDATE meta_whatsapp_connections SET voice_replies=$1 WHERE store_id=$2 AND phone_number_id=$3',[enabled,req.user.storeId,c.phone_number_id]);
  res.json({voiceReplies:enabled});
 }));
 app.post('/api/automation/meta/delivery-followup',requireAuth,requireAdmin,sameOrigin,safe(async(req,res)=>{
  const {enabled}=z.object({enabled:z.boolean()}).parse(req.body);
  const c=await getMetaConnection(req.user.storeId);
  if(!c?.active)return res.status(400).json({message:'Connectez votre WhatsApp officiel avant le suivi.'});
  await pool.query(`INSERT INTO meta_delivery_followup_settings(store_id,phone_number_id,enabled) VALUES($1,$2,$3)
   ON CONFLICT(store_id,phone_number_id) DO UPDATE SET enabled=excluded.enabled,enabled_at=CASE WHEN excluded.enabled AND NOT meta_delivery_followup_settings.enabled THEN now() ELSE meta_delivery_followup_settings.enabled_at END`,[req.user.storeId,c.phone_number_id,enabled]);
  if(enabled)void prepareDeliveryFollowupTemplates(c,true).catch(()=>{});
  res.json({deliveryFollowup:await followupSettings(req.user.storeId,c.phone_number_id)});
 }));
 app.post('/api/automation/meta/audio-preview',requireAuth,requireAdmin,sameOrigin,safe(async(req,res)=>{
  const store=req.user.storeId,c=await getMetaConnection(store);
  if(!c?.active)return res.status(400).json({message:'Connectez votre WhatsApp officiel avant ce test.'});
  try {res.json(await previewLatestMetaAudio(store,c));}
  catch(error){
   const failure=audioFailure(error);
   console.warn('[META-AUDIO-FAILED]',JSON.stringify({storeId:store,...failure}));
   res.status(400).json({message:`Vocal non traité : ${failure.stage}${'status' in failure && failure.status ? ` (HTTP ${failure.status})` : ''}.`,...failure});
  }
 }));
 app.post('/api/automation/meta/pilot-connect',requireAuth,requireAdmin,sameOrigin,safe(async(req,res)=>{
  if(!ready() || !pilotAllowed(req.user.storeId))return res.status(403).json({message:'Le pilote Meta doit être activé pour ce compte par TajerGrow.'});
  const input=z.object({wabaId:id,phoneNumberId:id,accessToken:z.string().trim().min(10).max(4096)}).parse(req.body);
  const result=await saveMetaConnection(req.user.storeId,input.wabaId,input.phoneNumberId,input.accessToken);
  res.json({connected:true,...result});
 }));
 app.post('/api/automation/meta/disconnect',requireAuth,requireAdmin,sameOrigin,safe(async(req,res)=>{
  // Retain the selected channel; disconnecting must never fall back to another number.
  await pool.query("UPDATE meta_whatsapp_connections SET active=false,token_cipher='',updated_at=now() WHERE store_id=$1 AND phone_number_id=$2",[req.user.storeId,currentMetaSender(req.user.storeId)]);
  res.json({disconnected:true});
 }));
 app.post('/api/automation/meta/use-green',requireAuth,requireAdmin,sameOrigin,safe(async(req,res)=>{
  if(Number((await pool.query('SELECT 1 FROM meta_whatsapp_connections WHERE store_id=$1',[req.user.storeId])).rowCount)>1)return res.status(409).json({message:'Le retour à Green API est réservé aux comptes ayant un seul numéro officiel.'});
  await pool.query("UPDATE meta_whatsapp_content_queue SET state='cancelled' WHERE store_id=$1 AND state='pending'",[req.user.storeId]);
  await pool.query('DELETE FROM meta_whatsapp_magasin_senders WHERE store_id=$1',[req.user.storeId]);
  await pool.query("UPDATE meta_whatsapp_connections SET active=false,is_default=false,token_cipher='',updated_at=now() WHERE store_id=$1",[req.user.storeId]);
  res.json({provider:'green'});
 }));
 app.post('/api/automation/meta/test',requireAuth,requireAdmin,sameOrigin,safe(async(req,res)=>{
  const input=z.object({phone:z.string().min(8).max(30),type:z.enum(['text','buttons','image','audio','voice','video','template']),url:z.string().max(2048).optional(),consent:z.literal(true)}).parse(req.body);
  const phone=metaPhone(input.phone),store=req.user.storeId,outcome:{error?:string;uncertain?:boolean;messageId?:string;manual:boolean}={manual:true};
  const connection=await getMetaConnection(store);
  if(connection?.display_phone && phone===metaPhone(connection.display_phone))return res.status(400).json({message:'Choisissez un autre numéro pour recevoir le test : le numéro connecté est l’expéditeur.'});
  await pool.query(`INSERT INTO meta_whatsapp_consents(store_id,phone,source,phone_number_id) VALUES($1,$2,'owner_test_consent',$3) ON CONFLICT(store_id,phone_number_id,phone) DO NOTHING`,[store,phone,connection?.phone_number_id || '']);
  let accepted=false;
  if(input.type==='template')accepted=await sendMetaOrderTemplate(store,phone,['TajerGrow','اختبار',phone,'مدينة الاختبار','عنوان الاختبار','منتج تجريبي','1','199'],outcome);
  else if(input.type==='voice')accepted=await sendMetaVoiceReply(store,phone,VOICE_TEST_TEXT,outcome);
  else if(input.type==='text')accepted=await sendMetaMessage(store,phone,{type:'text',text:{body:'السلام عليكم، هادي رسالة اختبار الربط الرسمي ديال TajerGrow.'}},outcome);
  else if(input.type==='buttons')accepted=await sendMetaMessage(store,phone,metaInteractive('هاد الأزرار للتجربة: تأكيد الطلب، تعديل المعلومات أو إلغاء الطلب.'),outcome);
  else if(input.url){
   const patterns={image:/\.(jpe?g|png)$/i,audio:/\.(mp3|m4a|aac|ogg|opus|amr)$/i,video:/\.mp4$/i};
   if(!patterns[input.type].test(new URL(input.url,process.env.PUBLIC_APP_URL || 'https://www.tajergrow.com').pathname))return res.status(400).json({message:'Le fichier ne correspond pas au type de test choisi.'});
   accepted=await sendMetaFile(store,phone,input.url,input.type==='audio'?'audio.mp3':input.type==='video'?'video.mp4':'image.jpg','اختبار TajerGrow',outcome);
  }
  if(!accepted)return res.status(400).json({message:outcome.error || 'لم يتم الإرسال. تحقق من نافذة 24 ساعة ومن صيغة الملف وحجمه.',uncertain:outcome.uncertain || false});
  res.json({accepted:true,messageId:outcome.messageId || null});
 }));
 app.post('/api/automation/meta/template',requireAuth,requireAdmin,sameOrigin,safe(async(req,res)=>{
  res.json(await prepareMetaOrderTemplate(req.user.storeId,req.body?.refresh===true));
 }));
 app.post('/api/automation/meta/signup/start',requireAuth,requireAdmin,sameOrigin,safe(async(req,res)=>{
  const configId=embeddedSignupConfig(req.user.storeId);
  if(!configId)return res.status(409).json({message:'Le raccordement public sera disponible après validation Meta et configuration de TajerGrow.'});
  const nonce=randomBytes(32).toString('hex');
  await pool.query('DELETE FROM meta_whatsapp_signup_states WHERE expires_at<now()');
  await pool.query(`INSERT INTO meta_whatsapp_signup_states VALUES($1,$2,$3,now()+interval '10 minutes')`,[nonce,req.user.storeId,req.user.id]);
  res.json({nonce,appId:process.env.META_APP_ID,configId,graphVersion:metaGraphVersion()});
 }));
 app.post('/api/automation/meta/signup/complete',requireAuth,requireAdmin,sameOrigin,safe(async(req,res)=>{
  if(!embeddedSignupConfig(req.user.storeId))return res.sendStatus(409);
  const signupFields={nonce:z.string().regex(/^[a-f0-9]{64}$/),code:z.string().min(10).max(4096),wabaId:id,phoneNumberId:id};
  const input=z.union([
   z.object({...signupFields,coexistence:z.literal(true),phoneNumberId:id.optional()}),
   z.object({...signupFields,coexistence:z.literal(false).optional(),pin:z.string().regex(/^\d{6}$/)}),
  ]).parse(req.body);
  const nonce=await pool.query(`DELETE FROM meta_whatsapp_signup_states WHERE nonce=$1 AND store_id=$2 AND user_id=$3 AND expires_at>now() RETURNING nonce`,[input.nonce,req.user.storeId,req.user.id]);
  if(nonce.rowCount!==1)throw new Error('Autorisation expirée. Recommencez le raccordement.');
  const exchanged=await metaGraph('',`oauth/access_token`,{method:'POST',encoded:new URLSearchParams({client_id:process.env.META_APP_ID!,client_secret:process.env.META_APP_SECRET!,code:input.code})});
  const token=exchanged.access_token;if(typeof token!=='string')throw new Error('Autorisation Meta invalide.');
  // Validate the code was issued to THIS app and the selected WABA was granted.
  const debug=await metaGraph(`${process.env.META_APP_ID}|${process.env.META_APP_SECRET}`,`debug_token?input_token=${encodeURIComponent(token)}`);
  const scopes=debug.data?.granular_scopes || [];
  if(!debug.data?.is_valid || String(debug.data.app_id)!==process.env.META_APP_ID ||
   !['whatsapp_business_management','whatsapp_business_messaging'].every(scope=>scopes.some((s:any)=>s.scope===scope && s.target_ids?.includes(input.wabaId))))throw new Error('Autorisation WhatsApp incomplète pour ce compte.');
  const phones=await metaGraph(token,`${input.wabaId}/phone_numbers?fields=id&limit=100`);
  // Meta can omit phone_number_id from a Coexistence finish event. Resolve only
  // an unambiguous number from the granted WABA, never the store's old test phone.
  const phoneNumberId=input.phoneNumberId || (input.coexistence && !phones.paging?.next && phones.data?.length===1 ? String(phones.data[0].id) : '');
  if(!phoneNumberId)throw new Error('Configuration Meta incomplète : plusieurs numéros ou aucun numéro disponible. Recommencez en sélectionnant le numéro à connecter.');
  if(!phones.data?.some((p:any)=>p.id===phoneNumberId))throw new Error('Ce numéro n’appartient pas au compte autorisé.');
  if(input.coexistence){
   const phone=await metaGraph(token,`${phoneNumberId}?fields=is_on_biz_app,platform_type`);
   if(phone.is_on_biz_app!==true || phone.platform_type!=='CLOUD_API')throw new Error('Configuration Coexistence non confirmée par Meta.');
  }else{
   const registered=await metaGraph(token,`${phoneNumberId}/register`,{method:'POST',body:{messaging_product:'whatsapp',pin:input.pin}});
   if(registered?.success!==true)throw new Error('Configuration du numéro Meta non confirmée.');
  }
  res.json({connected:true,...await saveMetaConnection(req.user.storeId,input.wabaId,phoneNumberId,token)});
 }));
 app.get('/api/meta/whatsapp/webhook',(req,res)=>{
  if(req.query['hub.mode']==='subscribe' && typeof req.query['hub.verify_token']==='string' &&
    !!process.env.META_WEBHOOK_VERIFY_TOKEN && req.query['hub.verify_token']===process.env.META_WEBHOOK_VERIFY_TOKEN && typeof req.query['hub.challenge']==='string')return res.status(200).send(req.query['hub.challenge']);
  res.sendStatus(403);
 });
 app.post('/api/meta/whatsapp/webhook',async(req:any,res)=>{
  const raw=req.rawBody;
  if(!Buffer.isBuffer(raw) || !validMetaSignature(raw,req.headers['x-hub-signature-256'],process.env.META_APP_SECRET || ''))return res.sendStatus(403);
  if(req.body?.object!=='whatsapp_business_account')return res.sendStatus(400);
  try{
   for(const entry of req.body.entry || [])for(const change of entry.changes || []){
    const value=change.value,phoneId=String(value?.metadata?.phone_number_id || '');
    const c=(await pool.query(`SELECT * FROM meta_whatsapp_connections WHERE phone_number_id=$1 AND waba_id=$2 AND active=true`,[phoneId,String(entry.id)])).rows[0];
    if(!c)continue;
    if(change.field==='smb_message_echoes') {
     for(const echo of Array.isArray(value.message_echoes)?value.message_echoes:[])await recordMetaManualEcho(c,echo);
     continue;
    }
    for(const message of value.messages || []){
     if(typeof message.id!=='string' || !message.from)continue;
     const phone=metaPhone(message.from),body=metaIncomingText(message);
     const timestamp=Number(message.timestamp)*1000;
     if(!Number.isFinite(timestamp) || timestamp>Date.now()+60000 || timestamp< Date.now()-30*24*3600000)continue;
     await pool.query(`INSERT INTO meta_whatsapp_windows(store_id,phone,last_customer_message_at,phone_number_id) VALUES($1,$2,$3,$4) ON CONFLICT(store_id,phone_number_id,phone)
      DO UPDATE SET last_customer_message_at=greatest(meta_whatsapp_windows.last_customer_message_at,excluded.last_customer_message_at)`,[c.store_id,phone,new Date(Math.min(timestamp,Date.now())),c.phone_number_id]);
     const audio=message.type==='audio'?incomingAudio(message):null;
     await recordMetaInboxMessage(c,message,body,audio,Array.isArray(value.contacts)?value.contacts:[]);
    }
    for(const status of value.statuses || []){
     if(typeof status.id!=='string')continue;
     const recorded=await pool.query(`INSERT INTO meta_whatsapp_status_events(store_id,message_id,status,error_code,phone_number_id)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(store_id,message_id,status) DO NOTHING RETURNING id`,[c.store_id,status.id,String(status.status),Number(status.errors?.[0]?.code)||null,c.phone_number_id]);
     if(recorded.rowCount && status.status==='failed') {
      console.warn('[META-DELIVERY-FAILED]',JSON.stringify({storeId:c.store_id,eventId:recorded.rows[0]?.id,
       errors:metaDeliveryDiagnostics(status.errors)}));
     }
    }
   }
   res.sendStatus(200);
   void processMetaJobs();
  }catch{res.sendStatus(500);}
 });
 if(!workerStarted){
  workerStarted=true;const timer=setInterval(()=>{void processMetaJobs();},5000);timer.unref();
  const deliveryFollowup=setInterval(()=>{void runDeliveryFollowups();},60000);deliveryFollowup.unref();
  const templates=setInterval(()=>{void refreshPendingMetaTemplates();},60000);templates.unref();
 }
}
async function metaJobHasSalesContext(job: {store_id:number;phone_number_id:string;phone:string;body:string;referral_text?:string|null}) {
 if (job.referral_text?.trim()) return true;
 const explicitOrderInquiry = salesOrderFollowUp(job.body);
 // A past draft inferred from a product word is not evidence of a sales chat.
 // Site orders and WhatsApp threads started through an ad may retain a live context.
 const result = await pool.query(`SELECT 1 FROM ai_conversations c
   JOIN orders o ON o.store_id=c.store_id AND o.id=c.order_id
   WHERE c.store_id=$1 AND c.meta_phone_number_id=$2 AND coalesce(c.is_manual,0)=0
   AND regexp_replace(regexp_replace(c.customer_phone,'[^0-9]','','g'),'^0','212')=$3
   AND ($4 OR (c.status IN ('active','confirmed') AND c.last_message_at > now()-interval '24 hours'))
   AND (COALESCE(o.source,'')<>'whatsapp' OR EXISTS (
     SELECT 1 FROM meta_whatsapp_inbox i WHERE i.store_id=$1 AND i.phone_number_id=$2 AND i.phone=$3
     AND nullif(trim(i.referral_text),'') IS NOT NULL
     AND i.created_at BETWEEN o.created_at-interval '15 minutes' AND o.created_at+interval '2 minutes'))
   LIMIT 1`,[job.store_id,job.phone_number_id,job.phone,explicitOrderInquiry]);
 return !!result.rowCount;
}

export async function processMetaJobs(){
 if(!ready() || workerBusy)return;workerBusy=true;
 try{
  const events=(await pool.query(`SELECT e.* FROM meta_whatsapp_status_events e JOIN meta_whatsapp_messages m
    ON m.store_id=e.store_id AND m.message_id=e.message_id AND m.phone_number_id=e.phone_number_id WHERE e.processed=false ORDER BY e.id LIMIT 100`)).rows;
  for(const e of events){
   const client=await pool.connect();try{
    await client.query('BEGIN');
    const message=(await client.query('SELECT status FROM meta_whatsapp_messages WHERE store_id=$1 AND message_id=$2 FOR UPDATE',[e.store_id,e.message_id])).rows[0];
    const status=nextMetaDeliveryStatus(message.status,e.status);
    await client.query('UPDATE meta_whatsapp_messages SET status=$1,error_code=$2,updated_at=now() WHERE store_id=$3 AND message_id=$4',[status,status==='failed'?e.error_code:null,e.store_id,e.message_id]);
    await client.query('UPDATE meta_whatsapp_status_events SET processed=true WHERE id=$1',[e.id]);await client.query('COMMIT');
    broadcastToStore(e.store_id,'meta_message_status',{messageId:e.message_id,status});
   }catch{await client.query('ROLLBACK');}finally{client.release();}
  }
  const jobs=(await pool.query(`UPDATE meta_whatsapp_inbox SET state='processing',attempts=attempts+1,lease_until=now()+interval '10 minutes'
   WHERE message_id IN (SELECT message_id FROM meta_whatsapp_inbox WHERE state='pending' AND attempts<3 ORDER BY created_at LIMIT 5 FOR UPDATE SKIP LOCKED) RETURNING *`)).rows;
  jobs.sort((a:any,b:any)=>new Date(a.created_at).getTime()-new Date(b.created_at).getTime());
  for(const job of jobs){
   try{
    await withMetaSender(job.store_id,job.phone_number_id,async()=>{
    const c=await getMetaConnection(job.store_id);
    if(!c?.active || !metaAiAllowed(c) || !(await storage.getAiSettings(job.store_id))?.enabled
      || await metaInboxPaused(job.store_id,job.phone) || !await metaJobHasSalesContext(job)){
     await pool.query("UPDATE meta_whatsapp_inbox SET state='done',lease_until=NULL WHERE message_id=$1",[job.message_id]);
     return;
    }
    const audioResult=await processMetaAudioJob(job,c);
    if(audioResult.consumed)return;
    if (job.media_id && (!metaAiAllowed(await getMetaConnection(job.store_id)) || await metaInboxPaused(job.store_id,job.phone))) {
     await pool.query("UPDATE meta_whatsapp_inbox SET state='done',lease_until=NULL WHERE message_id=$1",[job.message_id]);
     return;
    }
    if(audioResult.body)job.body=audioResult.body;
    if(job.body==='إلغاء الطلب')await pool.query("UPDATE meta_whatsapp_content_queue SET state='cancelled' WHERE store_id=$1 AND phone=$2 AND phone_number_id=$3 AND state='pending'",[job.store_id,job.phone,job.phone_number_id]);
    else await flushMetaContent(job.store_id,job.phone);
    const {handleIncomingMessage}=await import('./ai-agent');
    await handleIncomingMessage(job.store_id,job.phone,job.body,audioResult.voiceReply===true,job.referral_text || "");
    await pool.query("UPDATE meta_whatsapp_inbox SET state='done',lease_until=NULL WHERE message_id=$1",[job.message_id]);
    });
   }catch{
    // Unknown send outcomes must be reviewed rather than automatically duplicated.
    await pool.query("UPDATE meta_whatsapp_inbox SET state='failed',lease_until=NULL WHERE message_id=$1",[job.message_id]).catch(()=>{});
   }
  }
  const contentPhones=(await pool.query(`SELECT DISTINCT q.store_id,q.phone,q.phone_number_id FROM meta_whatsapp_content_queue q
   JOIN meta_whatsapp_windows w ON w.store_id=q.store_id AND w.phone=q.phone AND w.phone_number_id=q.phone_number_id
   JOIN meta_whatsapp_connections c ON c.store_id=q.store_id AND c.phone_number_id=q.phone_number_id AND c.active=true AND coalesce(c.ai_enabled,c.is_default)=true
   WHERE q.state='pending' AND w.last_customer_message_at>now()-interval '24 hours' LIMIT 10`)).rows;
  for(const target of contentPhones)await withMetaSender(target.store_id,target.phone_number_id,()=>flushMetaContent(target.store_id,target.phone));
  await pool.query("UPDATE meta_whatsapp_inbox SET state='uncertain' WHERE state='processing' AND lease_until<now()");
 }catch{ /* Optional provider: keep other integrations operational if not configured. */ }
 finally{workerBusy=false;}
}
