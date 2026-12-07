import {currentMetaSender,withMetaSender} from './meta-sender-context';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { pool } from './db';
import {broadcastToStore} from './sse';
import {prepareMetaMedia,MetaMediaError} from './meta-media';
import { encrypt, decrypt } from './crypto';
import { metaGraph, metaPhone, metaAiAllowed, MetaApiError, metaTemplate, usableMetaOrderTemplate, metaTokenMetadata, metaConnectionHealth, META_ORDER_TEMPLATE_BODY, META_ORDER_BUTTONS } from './meta-whatsapp-core';

export interface MetaConnection {is_default?:boolean;ai_enabled?:boolean|null;voice_replies?:boolean;store_id:number;waba_id:string;phone_number_id:string;display_phone:string;token_cipher:string;active:boolean;template_name:string;template_language:string;template_status?:string;template_checked_at?:string|null;template_error?:string|null;token_valid?:boolean|null;token_checked_at?:string|null;token_expires_at?:string|null;data_access_expires_at?:string|null;}
export interface MetaOutcome {error?:string;uncertain?:boolean;messageId?:string;requestKey?:string;manual?:boolean;}
export async function getMetaConnection(storeId:number,phoneNumberId?:string):Promise<MetaConnection|null> {
 if (!Number.isSafeInteger(storeId) || storeId<=0) throw new Error('Magasin invalide.');
 const selected=phoneNumberId ?? currentMetaSender(storeId);
 if(selected && !/^\d{5,25}$/.test(selected))throw new Error('Connexion WhatsApp invalide.');
 try {
  const row=(await pool.query('SELECT * FROM meta_whatsapp_connections WHERE store_id=$1 AND '+(selected?'phone_number_id=$2':'is_default=true'),selected?[storeId,selected]:[storeId])).rows[0] || null;
  if(selected && !row)throw new Error('Connexion WhatsApp introuvable pour ce compte.');
  return row;
 } catch(error:any) { if(error?.code==='42P01' && !selected)return null;throw error; }
}
export async function metaWindowOpen(storeId:number,phone:string) {
 const c=await getMetaConnection(storeId);if(!c)return false;
 const result=await pool.query(`SELECT 1 FROM meta_whatsapp_windows WHERE store_id=$1 AND phone=$2 AND phone_number_id=$3
 AND last_customer_message_at > now()-interval '24 hours'`,[storeId,metaPhone(phone),c.phone_number_id]);
 return result.rowCount===1;
}
export async function metaInboxPaused(storeId:number,phone:string):Promise<boolean> {
 const c=await getMetaConnection(storeId);if(!c)return false;
 return !!(await pool.query(`SELECT 1 FROM meta_whatsapp_threads WHERE store_id=$1 AND phone=$2 AND phone_number_id=$3 AND manual_until>now()`,[storeId,metaPhone(phone),c.phone_number_id])).rowCount;
}
export async function saveMetaConnection(storeId:number,waba:string,phoneId:string,token:string) {
 if (!process.env.ENCRYPTION_KEY && !process.env.SESSION_SECRET) throw new Error('Configurez ENCRYPTION_KEY avant de connecter Meta.');
 if (!/^\d{5,25}$/.test(waba) || !/^\d{5,25}$/.test(phoneId) || !token || token.length>4096) throw new Error('Identifiants Meta invalides.');
 const occupied=await pool.query('SELECT store_id FROM meta_whatsapp_connections WHERE phone_number_id=$1 AND store_id<>$2',[phoneId,storeId]);
 if(occupied.rowCount)throw new Error('Ce numéro est déjà lié à un autre compte TajerGrow.');
 let metadata:{valid:boolean;expiresAt:string|null;dataAccessExpiresAt:string|null}|null=null;
 if(process.env.META_APP_ID && process.env.META_APP_SECRET){
  const debug=await metaGraph(`${process.env.META_APP_ID}|${process.env.META_APP_SECRET}`,`debug_token?input_token=${encodeURIComponent(token)}`);
  metadata=metaTokenMetadata(debug.data);
  if(!metadata.valid)throw new Error('Autorisation Meta expirée ou invalide. Reconnectez ce compte.');
  if(String(debug.data.app_id)!==process.env.META_APP_ID)throw new Error('Autorisation Meta issue d’une autre application. Utilisez TajerGrow.');
 }
 // The token must actually grant access to the selected WABA and its phone.
 const phones=await metaGraph(token,`${waba}/phone_numbers?fields=id,display_phone_number&limit=100`);
 const phone=phones?.data?.find((item:any)=>item.id===phoneId);
 if (!phone) throw new Error('Ce numéro n’appartient pas au compte WhatsApp autorisé.');
 const subscribed=await metaGraph(token,`${waba}/subscribed_apps`,{method:'POST'});
 if(subscribed?.success!==true)throw new Error('Configuration des webhooks Meta non confirmée.');
 const client=await pool.connect();
 try {
  await client.query('BEGIN');
  await client.query('SELECT pg_advisory_xact_lock($1,$2)',[72391,storeId]);
  const hasDefault=!!(await client.query('SELECT 1 FROM meta_whatsapp_connections WHERE store_id=$1 AND is_default=true',[storeId])).rowCount;
  await client.query(`INSERT INTO meta_whatsapp_connections(store_id,waba_id,phone_number_id,display_phone,token_cipher,token_valid,token_checked_at,token_expires_at,data_access_expires_at,is_default)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(phone_number_id) DO UPDATE SET waba_id=excluded.waba_id,
   display_phone=excluded.display_phone,token_cipher=excluded.token_cipher,template_checked_at=NULL,
   token_valid=excluded.token_valid,token_checked_at=excluded.token_checked_at,token_expires_at=excluded.token_expires_at,
   data_access_expires_at=excluded.data_access_expires_at,is_default=CASE WHEN $10 THEN true ELSE meta_whatsapp_connections.is_default END,active=true,updated_at=now()
   WHERE meta_whatsapp_connections.store_id=excluded.store_id RETURNING phone_number_id`,
   [storeId,waba,phoneId,phone.display_phone_number || '',encrypt(token),metadata?.valid ?? null,metadata?new Date():null,metadata?.expiresAt ?? null,metadata?.dataAccessExpiresAt ?? null,!hasDefault]).then(result=>{if(result.rowCount!==1)throw new Error('Ce numéro est déjà lié à un autre compte TajerGrow.');});
  await client.query('COMMIT');
 } catch(error) {await client.query('ROLLBACK');throw error;}
 finally {client.release();}
 // The connection remains saved even if Meta temporarily refuses template setup.
 // Preparing a template never sends a message or enables the merchant's automation.
 const template=await withMetaSender(storeId,phoneId,()=>prepareMetaOrderTemplate(storeId)).catch(()=>({status:'ERROR',ready:false}));
 return {displayPhone:phone.display_phone_number || '',phoneNumberId:phoneId,template};
}
export function metaTemplateSetup(c:MetaConnection|null) {
 return {status:c?.template_status || 'NOT_CREATED',ready:!!c?.active && c.token_valid!==false && c?.template_status==='APPROVED',
  checkedAt:c?.template_checked_at || null,error:c?.template_error || null};
}
export async function prepareMetaOrderTemplate(storeId:number,refresh=false) {
 const initial=await getMetaConnection(storeId);
 if(!initial?.active)throw new Error('Connexion Meta absente ou désactivée.');
 const client=await pool.connect();
 try {
  await client.query('BEGIN');
  // Serialize creation for the WABA, including accounts sharing that WABA.
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',['meta-template:'+initial.waba_id]);
  const c=(await client.query('SELECT * FROM meta_whatsapp_connections WHERE store_id=$1 AND phone_number_id=$2 FOR UPDATE',[storeId,initial.phone_number_id])).rows[0] as MetaConnection;
  if(!c?.active || c.waba_id!==initial.waba_id || c.token_cipher!==initial.token_cipher)throw new Error('Connexion modifiée. Actualisez la page.');
  const age=c.template_checked_at ? Date.now()-new Date(c.template_checked_at).getTime() : Infinity;
  if(age<(refresh?15000:60000)){await client.query('COMMIT');return metaTemplateSetup(c);}
  let status='UNKNOWN',error:string|null=null;
  try {
   const token=decrypt(c.token_cipher);
   const templates=await metaGraph(token,`${c.waba_id}/message_templates?name=${encodeURIComponent(c.template_name)}&limit=100`);
   const existing=templates.data?.find((t:any)=>t.name===c.template_name && t.language===c.template_language);
   if(existing){
    status=existing.status==='APPROVED' ? (usableMetaOrderTemplate(existing)?'APPROVED':'INCOMPATIBLE') : String(existing.status || 'UNKNOWN');
   }else{
    if(!Array.isArray(templates.data) || templates.paging?.next)throw new Error('Liste des modèles incomplète.');
    const created=await metaGraph(token,`${c.waba_id}/message_templates`,{method:'POST',body:{name:c.template_name,language:c.template_language,category:'UTILITY',
     components:[{type:'BODY',text:META_ORDER_TEMPLATE_BODY,example:{body_text:[['TajerGrow','محمد','0612345678','الدار البيضاء','شارع المثال','شاحن السيارة','1','199']]}},
      {type:'BUTTONS',buttons:META_ORDER_BUTTONS.map(b=>({type:'QUICK_REPLY',text:b.text}))}],
    }});
    // A creation response alone cannot confirm that the approved body is usable.
    status=created.status==='REJECTED'?'REJECTED':'PENDING';
   }
  }catch(failure){status='ERROR';error=failure instanceof MetaApiError?failure.message:'La préparation du message est momentanément indisponible. Réessayez.';}
  const updated=(await client.query(`UPDATE meta_whatsapp_connections SET template_status=$1,template_error=$2,template_checked_at=now()
   WHERE store_id=$3 AND phone_number_id=$4 RETURNING *`,[status,error,storeId,c.phone_number_id])).rows[0];
  await client.query('COMMIT');return metaTemplateSetup(updated);
 }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}
let templateRefreshBusy=false;
export async function refreshPendingMetaTemplates() {
 if(templateRefreshBusy)return;templateRefreshBusy=true;
 try {
  // Only accounts which have started setup; never submit templates for untouched accounts.
  const due=(await pool.query(`SELECT store_id,phone_number_id FROM meta_whatsapp_connections WHERE active=true AND token_valid IS DISTINCT FROM false
   AND template_checked_at IS NOT NULL AND template_checked_at<now()-interval '5 minutes'
   AND template_status IN ('PENDING','UNKNOWN','ERROR') ORDER BY template_checked_at LIMIT 3`)).rows;
  for(const c of due)await withMetaSender(c.store_id,c.phone_number_id,()=>prepareMetaOrderTemplate(c.store_id)).catch(()=>{});
 }catch{ /* A temporary database outage must not affect order or carrier workers. */ }
 finally{templateRefreshBusy=false;}
}
// Explicit owner diagnostic; status polling never makes a Graph call or sends a message.
export async function checkMetaConnection(storeId:number) {
 const c=await getMetaConnection(storeId);
 if(!c?.active)throw new Error('Connexion Meta absente ou désactivée.');
 if(!process.env.META_APP_ID || !process.env.META_APP_SECRET)throw new Error('Configurez l’application Meta avant de vérifier la connexion.');
 let metadata;
 try {
  const debug=await metaGraph(`${process.env.META_APP_ID}|${process.env.META_APP_SECRET}`,`debug_token?input_token=${encodeURIComponent(decrypt(c.token_cipher))}`);
  metadata=metaTokenMetadata(debug.data);
  metadata.valid=metadata.valid && String(debug.data?.app_id)===process.env.META_APP_ID;
 } catch(error) {
  // App-token errors and transient failures do not prove the merchant token is revoked.
  throw new Error('Connexion impossible à vérifier maintenant. Réessayez sans remplacer votre jeton.');
 }
 const updated=await pool.query(`UPDATE meta_whatsapp_connections SET token_valid=$1,token_checked_at=now(),
  token_expires_at=$2,data_access_expires_at=$3 WHERE store_id=$4 AND token_cipher=$5 AND phone_number_id=$6 RETURNING *`,
  [metadata.valid,metadata.expiresAt,metadata.dataAccessExpiresAt,storeId,c.token_cipher,c.phone_number_id]);
 if(!updated.rows[0])throw new Error('Connexion modifiée pendant la vérification. Recommencez.');
 return metaConnectionHealth(updated.rows[0]);
}
async function rememberMetaAuthFailure(connection:MetaConnection|null,error:unknown) {
 if(!connection || !(error instanceof MetaApiError) || error.code!==190)return;
 // A delayed failure from an old credential must not invalidate a newly saved one.
 await pool.query(`UPDATE meta_whatsapp_connections SET token_valid=false,token_checked_at=now()
  WHERE store_id=$1 AND token_cipher=$2 AND phone_number_id=$3`,[connection.store_id,connection.token_cipher,connection.phone_number_id]).catch(()=>{});
}
export async function sendMetaMessage(storeId:number,phone:string,payload:Record<string,unknown>,outcome:MetaOutcome={}, confirmationOrderId?:number):Promise<boolean> {
 let rowId:number|undefined,connection:MetaConnection|null=null;
 try {
  connection=await getMetaConnection(storeId);
  if(connection && !currentMetaSender(storeId))return withMetaSender(storeId,connection.phone_number_id,()=>sendMetaMessage(storeId,phone,payload,outcome,confirmationOrderId));
  if (!connection?.active) throw new Error('Connexion WhatsApp officielle désactivée. Reconnectez ce magasin.');
  const recipient=metaPhone(phone);
  if (!outcome.manual && !metaAiAllowed(connection)) { outcome.error='IA désactivée pour ce numéro WhatsApp.'; return false; }
  if(!outcome.manual && await metaInboxPaused(storeId,recipient)){outcome.error='Réponse automatique en pause pendant la prise en charge manuelle.';return false;}
  if (payload.type==='template') {
   if (confirmationOrderId !== undefined) {
    const order = await pool.query(
     `SELECT 1 FROM orders WHERE id=$1 AND store_id=$2 AND status='nouveau'
       AND regexp_replace(customer_phone, '[^0-9]', '', 'g') IN ($3, CASE WHEN $3 ~ '^212[0-9]{9}$' THEN '0' || substring($3 from 4) END)`,
     [confirmationOrderId, storeId, recipient],
    );
    if (!order.rowCount) {
     outcome.error='La commande doit être nouvelle et correspondre au destinataire WhatsApp.';return false;
    }
   } else if (!(await pool.query('SELECT 1 FROM meta_whatsapp_consents WHERE store_id=$1 AND phone=$2 AND phone_number_id=$3',[storeId,recipient,connection.phone_number_id])).rowCount) {
    outcome.error='Enregistrez l’accord du destinataire avant le premier message WhatsApp.';return false;
   }
  }
  if (payload.type!=='template' && !await metaWindowOpen(storeId,recipient)) {
   outcome.error='La fenêtre WhatsApp de 24 h est fermée. Envoyez le modèle de confirmation approuvé.';return false;
  }
  const p=payload as any;
  const preview=String(p.text?.body || p.interactive?.body?.text || p.image?.caption || p.video?.caption || p.document?.caption ||
    (p.type==='template' ? `Modèle : ${p.template?.name || ''}\n${(p.template?.components || []).flatMap((c:any)=>(c.parameters || []).map((v:any)=>v.text || '')).filter(Boolean).join(' · ')}` : `[${String(p.type || 'message')}]`)).slice(0,20000);
  const mediaId=p[p.type]?.id;
  if(outcome.requestKey){
   const reserved=await pool.query(`INSERT INTO meta_whatsapp_messages(store_id,phone,kind,body,media_id,request_key,phone_number_id) VALUES($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT(store_id,phone_number_id,request_key) WHERE request_key IS NOT NULL DO NOTHING RETURNING id`,[storeId,recipient,payload.type,preview,mediaId || null,outcome.requestKey,connection.phone_number_id]);
   if(!reserved.rows[0]){
    const existing=(await pool.query('SELECT phone,body,status,message_id FROM meta_whatsapp_messages WHERE store_id=$1 AND request_key=$2 AND phone_number_id=$3',[storeId,outcome.requestKey,connection.phone_number_id])).rows[0];
    if(existing?.phone===recipient && existing.body===preview && ['accepted','sent','delivered','read'].includes(existing.status)){outcome.messageId=existing.message_id;return true;}
    outcome.uncertain=true;outcome.error='Cet envoi a déjà été tenté. Vérifiez son état avant de renvoyer.';return false;
   }
   rowId=reserved.rows[0].id;
  } else rowId=(await pool.query(`INSERT INTO meta_whatsapp_messages(store_id,phone,kind,body,media_id,phone_number_id) VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,[storeId,recipient,payload.type,preview,mediaId || null,connection.phone_number_id])).rows[0].id;
  const result=await metaGraph(decrypt(connection.token_cipher),`${connection.phone_number_id}/messages`,{
   method:'POST',body:{...payload,messaging_product:'whatsapp',recipient_type:'individual',to:recipient},
  });
  const id=result?.messages?.[0]?.id;
  if (typeof id!=='string' || !id) throw new MetaApiError(0,true);
  outcome.messageId=id;
  try { await pool.query(`UPDATE meta_whatsapp_messages SET message_id=$1,status='accepted',updated_at=now() WHERE id=$2 AND store_id=$3`,[id,rowId,storeId]); }
  catch { outcome.error='Meta a accepté le message, mais le journal local doit être vérifié.'; }
  broadcastToStore(storeId,'whatsapp_inbox',{phone:recipient});
  return true;
 } catch(error) {
  await rememberMetaAuthFailure(connection,error);
  outcome.error=error instanceof MetaApiError ? error.message : error instanceof Error && !/database|sql|constraint|column|relation|duplicate/i.test(error.message) ? error.message : 'Connexion Meta indisponible. Vérifiez les paramètres de ce magasin.';
  outcome.uncertain=error instanceof MetaApiError && error.uncertain;
  if(rowId)await pool.query(`UPDATE meta_whatsapp_messages SET status=$1,error_code=$2,updated_at=now() WHERE id=$3 AND store_id=$4`,[outcome.uncertain?'uncertain':'failed',error instanceof MetaApiError?error.code:0,rowId,storeId]).catch(()=>{});
  return false;
 }
}
export async function sendMetaOrderTemplate(storeId:number,phone:string,parameters:string[],outcome:MetaOutcome={}, confirmationOrderId?:number):Promise<boolean> {
 const c=await getMetaConnection(storeId);
 if(c && !currentMetaSender(storeId))return withMetaSender(storeId,c.phone_number_id,()=>sendMetaOrderTemplate(storeId,phone,parameters,outcome,confirmationOrderId));
 if(!c?.active){outcome.error='Connexion Meta absente ou désactivée.';return false;}
 // Check approval, language and expected shape before a business-initiated send.
 try {
  const templates=await metaGraph(decrypt(c.token_cipher),`${c.waba_id}/message_templates?name=${encodeURIComponent(c.template_name)}&limit=100`);
  const template=templates.data?.find((t:any)=>t.name===c.template_name && t.language===c.template_language && usableMetaOrderTemplate(t));
  if(!template){outcome.error='Le modèle de confirmation doit être approuvé par Meta avant le premier envoi.';return false;}
  return await sendMetaMessage(storeId,phone,metaTemplate(parameters,c.template_name,c.template_language),outcome,confirmationOrderId);
 }catch(error){await rememberMetaAuthFailure(c,error);outcome.error=error instanceof MetaApiError?error.message:'Impossible de vérifier le modèle Meta.';return false;}
}
const MEDIA_TYPES:Record<string,[string,string]>={webp:['image','image/webp'],gif:['image','image/gif'],wav:['audio','audio/wav'],webm:['video','video/webm'],mov:['video','video/quicktime'],'3gp':['video','video/3gpp'],jpg:['image','image/jpeg'],jpeg:['image','image/jpeg'],png:['image','image/png'],mp3:['audio','audio/mpeg'],m4a:['audio','audio/mp4'],aac:['audio','audio/aac'],ogg:['audio','audio/ogg'],opus:['audio','audio/ogg'],amr:['audio','audio/amr'],mp4:['video','video/mp4'],pdf:['document','application/pdf']};
export async function sendMetaFile(storeId:number,phone:string,url:string,fileName:string,caption:string,outcome:MetaOutcome={}):Promise<boolean> {
 let c:MetaConnection|null=null;
 try{
  c=await getMetaConnection(storeId);
  if(c && !currentMetaSender(storeId))return withMetaSender(storeId,c.phone_number_id,()=>sendMetaFile(storeId,phone,url,fileName,caption,outcome));
  if (!outcome.manual && !metaAiAllowed(c)) { outcome.error='IA désactivée pour ce numéro WhatsApp.'; return false; }
  if(!c?.active || !await metaWindowOpen(storeId,phone)){outcome.error='Fenêtre WhatsApp fermée ou connexion désactivée.';return false;}
  const parsed=new URL(url,process.env.PUBLIC_APP_URL || 'https://www.tajergrow.com');
  const ext=parsed.pathname.split('.').pop()?.toLowerCase() || '';
  const media=MEDIA_TYPES[ext];if(!media){outcome.error='Format de média non pris en charge.';return false;}
  let [kind,mime]=media;
  if(ext==='webm' && fileName.startsWith('audio')){kind='audio';mime='audio/webm';}
  const local=parsed.pathname.match(/^\/uploads\/(whatsapp\/(\d+)\/|products\/)([a-zA-Z0-9_.-]+)$/);
  let resource:Record<string,string>;
  if(local){
   if(local[2] && Number(local[2])!==storeId){outcome.error='Média appartenant à un autre magasin.';return false;}
   const original=path.join(process.env.DATA_DIR || process.cwd(),'uploads',local[1],local[3]);
   const prepared=await prepareMetaMedia(original,kind,mime);
   const disk=prepared.file;mime=prepared.mime;
   const size=(await stat(disk)).size;
   const max=kind==='image'?5*1024*1024:kind==='document'?100*1024*1024:16*1024*1024;
   if(size<=0 || size>max){outcome.error='Média trop volumineux pour WhatsApp.';return false;}
   const form=new FormData();form.set('messaging_product','whatsapp');form.set('type',mime);
   form.set('file',new Blob([await readFile(disk)],{type:mime}),path.basename(disk));
   const upload=await metaGraph(decrypt(c.token_cipher),`${c.phone_number_id}/media`,{method:'POST',form});
   if(!/^\d+$/.test(String(upload?.id || ''))){outcome.error='Téléversement du média non confirmé par Meta.';return false;}
   resource={id:String(upload.id)};
  }else{
   if(parsed.protocol!=='https:' || !/^https:\/\//i.test(url))return false;
   // Meta downloads remote HTTPS media; the application never fetches arbitrary URLs.
   if(['webp','gif','wav','webm','mov'].includes(ext)){outcome.error='Téléversez ce fichier dans Produits WhatsApp pour le préparer au format Meta.';return false;}
   resource={link:parsed.href};
  }
  return await sendMetaMessage(storeId,phone,{type:kind,[kind]:{...resource,
   ...(kind!=='audio' && caption?{caption:caption.slice(0,1024)}:{}),
   ...(kind==='document'?{filename:fileName}:{}),
  }},outcome);
 }catch(error){await rememberMetaAuthFailure(c,error);outcome.error=error instanceof MetaMediaError?error.message:error instanceof MetaApiError?`Meta refuse le média (code ${error.code}).`:'Fichier inaccessible ou envoi du média impossible.';return false;}
}
export async function queueMetaContent(storeId:number,orderId:number,phone:string,kind:string,content:string) {
 const c=await getMetaConnection(storeId);if(!c || !metaAiAllowed(c))return;
 const key=createHash('sha256').update(JSON.stringify([storeId,c.phone_number_id,orderId,kind,content])).digest('hex');
 await pool.query(`INSERT INTO meta_whatsapp_content_queue(store_id,order_id,phone,kind,content,dedupe_key,phone_number_id)
 VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(dedupe_key) DO NOTHING`,[storeId,orderId,metaPhone(phone),kind,content,key,c.phone_number_id]);
}
export async function flushMetaContent(storeId:number,phone:string):Promise<void> {
 const c=await getMetaConnection(storeId);if(!c || !metaAiAllowed(c))return;
 if(!currentMetaSender(storeId))return withMetaSender(storeId,c.phone_number_id,()=>flushMetaContent(storeId,phone));
 const recipient=metaPhone(phone);if(await metaInboxPaused(storeId,recipient) || !await metaWindowOpen(storeId,recipient))return;
 const jobs=(await pool.query(`UPDATE meta_whatsapp_content_queue SET state='sending' WHERE id IN
 (SELECT id FROM meta_whatsapp_content_queue WHERE store_id=$1 AND phone=$2 AND phone_number_id=$3 AND state='pending' ORDER BY id LIMIT 20 FOR UPDATE SKIP LOCKED) RETURNING *`,[storeId,recipient,c.phone_number_id])).rows;
 for(const job of jobs.sort((a:any,b:any)=>Number(a.id)-Number(b.id))){
  const outcome:MetaOutcome={};
  const ok=job.kind==='text'?await sendMetaMessage(storeId,recipient,{type:'text',text:{body:job.content}},outcome):await sendMetaFile(storeId,recipient,job.content,job.kind==='audio'?'audio.mp3':job.kind==='video'?'video.mp4':'produit.jpg','',outcome);
  // Failures/uncertain sends are visible for manual diagnosis, never blindly resent.
  await pool.query('UPDATE meta_whatsapp_content_queue SET state=$1 WHERE id=$2 AND store_id=$3',[ok?'accepted':'failed',job.id,storeId]);
  if(!ok)await pool.query("INSERT INTO ai_logs(store_id,order_id,customer_phone,role,message,meta_phone_number_id) VALUES($1,$2,$3,'system',$4,$5)",[storeId,job.order_id,recipient,`Média automatique ${job.kind} non envoyé : ${outcome.error || 'envoi non accepté'}`,c.phone_number_id]);
  if(ok) {
   const message=job.kind==='text'?job.content:`[${String(job.kind).toUpperCase()}] ${job.content}`;
   await pool.query("INSERT INTO ai_logs(store_id,order_id,customer_phone,role,message,meta_phone_number_id) VALUES($1,$2,$3,'assistant',$4,$5)",[storeId,job.order_id,recipient,message,c.phone_number_id]);
   broadcastToStore(storeId,'ai_content_sent',{orderId:job.order_id,kind:job.kind});
  }

 }
}
