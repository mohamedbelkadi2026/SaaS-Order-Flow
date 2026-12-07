import {pool} from './db';
import {decrypt} from './crypto';
import {metaGraph,metaPhone} from './meta-whatsapp-core';
import {getMetaConnection,metaWindowOpen,metaInboxPaused,sendMetaMessage,type MetaConnection,type MetaOutcome} from './meta-whatsapp-service';
import {withMetaSender} from './meta-sender-context';
import {broadcastToStore} from './sse';
import {explicitConfirmation} from './ai-order-guards';

const clean=(s:unknown)=>String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[_-]/g,' ').trim();
export function driverContact(value:unknown):string|null {
 const n=String(value || '').replace(/\D/g,'').replace(/^00212/,'212');
 if(/^0[67]\d{8}$/.test(n))return '+212'+n.slice(1);
 return /^212[67]\d{8}$/.test(n)?'+'+n:null;
}
export function deliveryStage(order:any):string {
 const s=clean(order.status);
 if(!order.track_number || /(?:livre au client|^livre[es]?$|^delivered$|refus|retour|return|annul|cancel|unreachable)/.test(s))return '';
 if(/(?:attente.*ramassage|awaiting.*pickup|^confirme$)/.test(s))return 'registered';
 const moving=/(?:expedie|ramasse|transit|en cours|in progress|distribution|sorti pour livraison|out for delivery|arriv.*(?:ville|destination))/.test(s);
 if(!moving)return '';
 if(driverContact(order.driver_phone))return /(?:distribution|sorti pour livraison|out for delivery|arriv.*(?:ville|destination))/.test(s)?'arrived':'driver';
 return 'shipped';
}
const templates:Record<string,{name:string;body:string;sample:string[]}>= {
 registered:{name:'tajergrow_delivery_registered_v1',body:'الطلب رقم {{1}} تسجل عند شركة التوصيل، برقم التتبع {{2}}. غادي نعلموك ملي تتبدل مرحلة التوصيل إن شاء الله.',sample:['TG-123','TRACK123']},
 shipped:{name:'tajergrow_delivery_shipped_v1',body:'الطلب رقم {{1}} خرج للتوصيل، ورقم التتبع هو {{2}}. المدة التقديرية من بعد الشحن هي 24 حتى 48 ساعة إن شاء الله، وقد تختلف حسب المدينة وشركة التوصيل.',sample:['TG-123','TRACK123']},
 driver:{name:'tajergrow_delivery_contact_v1',body:'الطلب رقم {{1}} فمرحلة التوصيل لـ {{2}}. ها نمرة الموزع اللي وفرتها شركة التوصيل: {{3}}. تقدر تتاصل به وتتافق معاه على وقت مناسب ليكم.',sample:['TG-123','أكادير','+212612345678']},
 arrived:{name:'tajergrow_delivery_arrived_v1',body:'الطلب رقم {{1}} وصل لمرحلة التوزيع فـ {{2}}. ها نمرة الموزع اللي غادي يوصله ليك: {{3}}. تقدر تتاصل به وتتافق معاه على وقت مناسب ليكم.',sample:['TG-123','أكادير','+212612345678']},
};
export function followupMessage(order:any,kind:string) {
 const spec=templates[kind];if(!spec)throw Error('Unknown followup');
 const values=kind==='registered'||kind==='shipped'?[String(order.order_number || order.id),String(order.track_number)]:[String(order.order_number || order.id),String(order.customer_city || 'المدينة المسجلة فالطلب'),driverContact(order.driver_phone) || ''];
 return {body:spec.body.replace(/\{\{(\d+)\}\}/g,(_,n)=>values[Number(n)-1]),values,spec};
}
export async function followupSettings(storeId:number,sender:string) {
 const row=(await pool.query('SELECT enabled,enabled_at,templates,checked_at FROM meta_delivery_followup_settings WHERE store_id=$1 AND phone_number_id=$2',[storeId,sender])).rows[0];
 const summary=(await pool.query('SELECT state,count(*)::int AS count FROM ai_delivery_followup_events WHERE store_id=$1 AND phone_number_id=$2 GROUP BY state',[storeId,sender])).rows;
 const error=(await pool.query('SELECT error FROM ai_delivery_followup_events WHERE store_id=$1 AND phone_number_id=$2 AND error IS NOT NULL ORDER BY updated_at DESC LIMIT 1',[storeId,sender])).rows[0]?.error || null;
 return {enabled:!!row?.enabled,templates:row?.templates || {},events:summary,error};
}
export async function prepareDeliveryFollowupTemplates(c:MetaConnection,refresh=false) {
 const settings=(await pool.query('SELECT * FROM meta_delivery_followup_settings WHERE store_id=$1 AND phone_number_id=$2',[c.store_id,c.phone_number_id])).rows[0];
 if(!settings?.enabled || (!refresh && settings.checked_at && Date.now()-new Date(settings.checked_at).getTime()<5*60*1000))return settings?.templates || {};
 const result:Record<string,string>={};
 for(const [kind,spec] of Object.entries(templates)){
  try {
   const token=decrypt(c.token_cipher);
   const list=await metaGraph(token,`${c.waba_id}/message_templates?name=${spec.name}&limit=100`);
   const existing=list.data?.find((t:any)=>t.name===spec.name && t.language==='ar');
   if(existing){result[kind]=existing.status==='APPROVED' && existing.category==='UTILITY' && existing.components?.some((p:any)=>p.type==='BODY'&&p.text===spec.body)?'APPROVED':existing.status==='APPROVED'?'INCOMPATIBLE':String(existing.status || 'UNKNOWN');}
   else if(Array.isArray(list.data) && !list.paging?.next){
    await metaGraph(token,`${c.waba_id}/message_templates`,{method:'POST',body:{name:spec.name,language:'ar',category:'UTILITY',components:[{type:'BODY',text:spec.body,example:{body_text:[spec.sample]}}]}});
    result[kind]='PENDING';
   }else result[kind]='UNKNOWN';
  }catch{result[kind]='ERROR';}
 }
 await pool.query('UPDATE meta_delivery_followup_settings SET templates=$1::jsonb,checked_at=now() WHERE store_id=$2 AND phone_number_id=$3',[JSON.stringify(result),c.store_id,c.phone_number_id]);
 return result;
}
export async function recordDeliveryUpdateConsent(storeId:number,orderId:number,phone:string,message:string) {
 if(!explicitConfirmation(message))return;
 const c=await getMetaConnection(storeId);if(!c?.active)return;
 const enabled=(await pool.query('SELECT 1 FROM meta_delivery_followup_settings WHERE store_id=$1 AND phone_number_id=$2 AND enabled=true',[storeId,c.phone_number_id])).rowCount;
 if(!enabled)return;
 // Transactional updates only after the customer explicitly confirms this
 // order and the merchant has enabled follow-up for opted-in recipients.
 await pool.query(`INSERT INTO meta_whatsapp_consents(store_id,phone,source,phone_number_id)
  SELECT $1,$2,'confirmed_order_delivery_updates',$3 WHERE EXISTS(SELECT 1 FROM orders WHERE id=$4 AND store_id=$1 AND status='confirme')
  ON CONFLICT(store_id,phone_number_id,phone) DO NOTHING`,[storeId,metaPhone(phone),c.phone_number_id,orderId]);
}
async function observe(order:any,setting:any) {
 const stage=deliveryStage(order),driver=driverContact(order.driver_phone) || '';
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  await client.query('INSERT INTO ai_delivery_followup_state(store_id,order_id,phone_number_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[order.store_id,order.id,setting.phone_number_id]);
  const previous=(await client.query('SELECT * FROM ai_delivery_followup_state WHERE store_id=$1 AND order_id=$2 AND phone_number_id=$3 FOR UPDATE',[order.store_id,order.id,setting.phone_number_id])).rows[0];
  const existing=previous.stage || previous.tracking;
  const historical=!existing && (!order.pickup_date || new Date(order.pickup_date)<new Date(setting.enabled_at));
  const changed=stage && (previous.tracking!==order.track_number || previous.stage!==stage || (['driver','arrived'].includes(stage)&&previous.driver_phone!==driver));
  if(changed && !historical)await client.query(`INSERT INTO ai_delivery_followup_events(store_id,order_id,phone_number_id,tracking,kind,driver_phone) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,[order.store_id,order.id,setting.phone_number_id,order.track_number,stage,['driver','arrived'].includes(stage)?driver:'']);
  await client.query('UPDATE ai_delivery_followup_state SET tracking=$1,stage=$2,driver_phone=$3,updated_at=now() WHERE store_id=$4 AND order_id=$5 AND phone_number_id=$6',[order.track_number || '',stage || 'baseline',driver,order.store_id,order.id,setting.phone_number_id]);
  await client.query('COMMIT');
 }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}
async function deliver(event:any){
 if((await pool.query('SELECT state FROM ai_delivery_followup_events WHERE id=$1 AND store_id=$2 AND phone_number_id=$3',[event.id,event.store_id,event.phone_number_id])).rows[0]?.state!=='pending')return;
 await withMetaSender(event.store_id,event.phone_number_id,async()=>{
  const c=await getMetaConnection(event.store_id);
  const order=(await pool.query('SELECT * FROM orders WHERE id=$1 AND store_id=$2',[event.order_id,event.store_id])).rows[0];
  const setting=(await pool.query('SELECT * FROM meta_delivery_followup_settings WHERE store_id=$1 AND phone_number_id=$2',[event.store_id,event.phone_number_id])).rows[0];
  const stage=order?deliveryStage(order):'';
  const valid=!!order && order.track_number===event.tracking && stage===event.kind && (!event.driver_phone || event.driver_phone===driverContact(order.driver_phone));
  if(!c?.active || !setting?.enabled || !(await pool.query('SELECT 1 FROM ai_settings WHERE store_id=$1 AND enabled=1',[event.store_id])).rowCount){await pool.query("UPDATE ai_delivery_followup_events SET next_attempt_at=now()+interval '5 minutes' WHERE id=$1",[event.id]);return;}
  if(!valid){await pool.query("UPDATE ai_delivery_followup_events SET state='superseded',updated_at=now() WHERE id=$1",[event.id]);return;}
  const conv=(await pool.query('SELECT * FROM ai_conversations WHERE store_id=$1 AND order_id=$2 AND meta_phone_number_id=$3 ORDER BY id DESC LIMIT 1',[event.store_id,order.id,event.phone_number_id])).rows[0];
  if(!conv || conv.is_manual===1 || await metaInboxPaused(event.store_id,conv.customer_phone)){await pool.query("UPDATE ai_delivery_followup_events SET next_attempt_at=now()+interval '5 minutes' WHERE id=$1",[event.id]);return;}
  const {body,values,spec}=followupMessage(order,event.kind);
  let payload:any={type:'text',text:{body}};
  if(!await metaWindowOpen(event.store_id,conv.customer_phone)){
   const statuses=await prepareDeliveryFollowupTemplates(c);
   if(statuses[event.kind]!=='APPROVED'){
    await pool.query("UPDATE ai_delivery_followup_events SET error='Modèle de suivi en attente de validation Meta',next_attempt_at=now()+interval '5 minutes' WHERE id=$1",[event.id]);return;
   }
   payload={type:'template',template:{name:spec.name,language:{code:'ar'},components:[{type:'body',parameters:values.map(text=>({type:'text',text}))}]}};
  }
  if(await metaInboxPaused(event.store_id,conv.customer_phone) || !(await pool.query('SELECT 1 FROM ai_settings WHERE store_id=$1 AND enabled=1',[event.store_id])).rowCount)return;
  // A stable key makes restarts/concurrent workers safe after an ambiguous send.
  const outcome:MetaOutcome={requestKey:`delivery-followup:${event.id}`};
  const ok=await sendMetaMessage(event.store_id,conv.customer_phone,payload,outcome);
  if(ok){
   const result=await pool.query("UPDATE ai_delivery_followup_events SET state='accepted',message_id=$1,error=NULL,updated_at=now() WHERE id=$2 AND state='pending' RETURNING id",[outcome.messageId || null,event.id]);
   if(result.rowCount){
    await pool.query("INSERT INTO ai_logs(store_id,order_id,customer_phone,role,message,meta_phone_number_id,conv_id) VALUES($1,$2,$3,'assistant',$4,$5,$6)",[event.store_id,order.id,conv.customer_phone,body,event.phone_number_id,conv.id]);
    await pool.query('UPDATE ai_conversations SET last_message=$1,last_message_at=now() WHERE id=$2 AND store_id=$3 AND meta_phone_number_id=$4',[body,conv.id,event.store_id,event.phone_number_id]);
    broadcastToStore(event.store_id,'message',{conversationId:conv.id,role:'assistant',content:body,ts:Date.now()});
   }
  }else {
   const attempted=!!(await pool.query('SELECT 1 FROM meta_whatsapp_messages WHERE store_id=$1 AND phone_number_id=$2 AND request_key=$3',[event.store_id,event.phone_number_id,outcome.requestKey])).rowCount;
   await pool.query("UPDATE ai_delivery_followup_events SET state=$1,error=$2,next_attempt_at=now()+interval '5 minutes',updated_at=now() WHERE id=$3 AND state='pending'",[outcome.uncertain?'uncertain':attempted?'failed':'pending',outcome.error || 'Envoi non accepté',event.id]);
  }
 });
}
let busy=false;
/** Read the already synchronized order data. No carrier request/config/status is changed. */
export async function runDeliveryFollowups(){
 if(busy)return;busy=true;
 try{
  // Refresh approval independently of parcel events so the UI does not stay
  // pending forever when Meta approves before the next shipment.
  const refresh=(await pool.query(`SELECT f.store_id,f.phone_number_id FROM meta_delivery_followup_settings f
   JOIN meta_whatsapp_connections m ON m.store_id=f.store_id AND m.phone_number_id=f.phone_number_id AND m.active=true
   WHERE f.enabled=true AND (f.checked_at IS NULL OR f.checked_at<now()-interval '5 minutes')
   AND (f.checked_at IS NULL OR EXISTS(SELECT 1 FROM jsonb_each_text(f.templates) t WHERE t.value IN ('PENDING','UNKNOWN','ERROR')))
   ORDER BY f.checked_at NULLS FIRST LIMIT 1`)).rows;
  for(const setting of refresh)await withMetaSender(setting.store_id,setting.phone_number_id,async()=>{
   const c=await getMetaConnection(setting.store_id);if(c?.active)await prepareDeliveryFollowupTemplates(c);
  });
  const rows=(await pool.query(`SELECT o.*,f.phone_number_id,f.enabled_at FROM orders o
   JOIN LATERAL (SELECT c.meta_phone_number_id FROM ai_conversations c WHERE c.store_id=o.store_id AND c.order_id=o.id AND c.meta_phone_number_id IS NOT NULL ORDER BY c.id DESC LIMIT 1) c ON true
   JOIN meta_delivery_followup_settings f ON f.store_id=o.store_id AND f.phone_number_id=c.meta_phone_number_id AND f.enabled=true
   JOIN meta_whatsapp_connections m ON m.store_id=f.store_id AND m.phone_number_id=f.phone_number_id AND m.active=true AND coalesce(m.ai_enabled,m.is_default)=true
   JOIN ai_settings a ON a.store_id=o.store_id AND a.enabled=1
   LEFT JOIN ai_delivery_followup_state s ON s.store_id=o.store_id AND s.order_id=o.id AND s.phone_number_id=f.phone_number_id
   WHERE o.created_at>now()-interval '45 days'
   ORDER BY s.updated_at NULLS FIRST,o.id LIMIT 100`)).rows;
  for(const row of rows)try{await observe(row,row);}catch{console.warn('[AI delivery followup] Order observation deferred');}
  const events=(await pool.query("SELECT e.* FROM ai_delivery_followup_events e JOIN meta_delivery_followup_settings f ON f.store_id=e.store_id AND f.phone_number_id=e.phone_number_id AND f.enabled=true JOIN meta_whatsapp_connections m ON m.store_id=e.store_id AND m.phone_number_id=e.phone_number_id AND m.active=true AND coalesce(m.ai_enabled,m.is_default)=true WHERE e.state='pending' AND e.next_attempt_at<=now() ORDER BY e.id LIMIT 20")).rows;
  for(const event of events)try{await deliver(event);}catch{await pool.query("UPDATE ai_delivery_followup_events SET next_attempt_at=now()+interval '5 minutes',error='Suivi temporairement indisponible' WHERE id=$1 AND state='pending'",[event.id]);}
 }catch{console.warn('[AI delivery followup] Batch temporarily unavailable');}finally{busy=false;}
}
