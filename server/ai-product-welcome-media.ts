import {createHash} from 'node:crypto';
import {pool} from './db';
import {currentMetaSender} from './meta-sender-context';
import {metaInboxPaused} from './meta-whatsapp-service';
import {sendWhatsAppImage,sendWhatsAppFile} from './whatsapp-service';
import {storage} from './storage';
import {broadcastToStore} from './sse';
import {aiProductsMatch,aiSourceMatches} from '@shared/ai-order-scope';

/** Send the authorized product's presentation once per qualified WhatsApp
 * conversation. Persistent per-file claims prevent repeats across workers and
 * redeploys; an uncertain send is never automatically retried. */
export async function sendProductWelcomeMedia(storeId:number,conversationId:number,productId:number|null=null):Promise<boolean> {
 const sender=currentMetaSender(storeId) || null;
 const eligible=async()=> (await pool.query(`SELECT p.*,c.id AS conversation_id,c.order_id,c.customer_phone,c.meta_phone_number_id,s.enabled_product_ids,s.scope_mode,o.source AS order_source
 FROM ai_conversations c JOIN orders o ON o.id=c.order_id AND o.store_id=c.store_id
 JOIN products p ON p.store_id=c.store_id AND (p.id=$4::integer OR ($4::integer IS NULL AND EXISTS(SELECT 1 FROM order_items i WHERE i.order_id=o.id AND i.product_id=p.id)))
 JOIN ai_settings s ON s.store_id=c.store_id
 WHERE c.id=$1 AND c.store_id=$2 AND c.meta_phone_number_id IS NOT DISTINCT FROM $3::text
 AND coalesce(c.is_manual,0)=0 AND c.status IN ('active','confirmed') AND ($4::integer IS NOT NULL OR (o.source='whatsapp' AND o.status='nouveau'))
 AND s.enabled=1 AND p.archived_at IS NULL ORDER BY p.id`,[conversationId,storeId,sender,productId])).rows
 .filter((p:any)=>aiSourceMatches(p.scope_mode,p.order_source) && aiProductsMatch(p.enabled_product_ids,[p.id]));
 const products=await eligible();let attempted=false;
 for(const p of products){
  const lists:[string,unknown][]=[['image',p.whatsapp_image_urls?.length?p.whatsapp_image_urls:[p.whatsapp_image_url || p.image_url]],['video',p.whatsapp_video_urls?.length?p.whatsapp_video_urls:[p.whatsapp_video_url]],['audio',p.whatsapp_audio_urls?.length?p.whatsapp_audio_urls:[p.whatsapp_audio_url]]];
  for(const [kind,list] of lists){
   const urls=Array.from(new Set((Array.isArray(list)?list:[]).filter((u):u is string=>typeof u==='string' && u.trim().length>0 && u.length<=2000)));
   for(const url of urls){
    if(!(await eligible()).some((product:any)=>product.id===p.id) || (sender && await metaInboxPaused(storeId,p.customer_phone)))return attempted;
    const asset=createHash('sha256').update(url).digest('hex');
    const claim=await pool.query(`INSERT INTO ai_product_welcome_media(store_id,conversation_id,order_id,product_id,phone_number_id,kind,asset_key,state)
 VALUES($1,$2,$3,$4,$5,$6,$7,'sending') ON CONFLICT DO NOTHING RETURNING asset_key`,[storeId,conversationId,p.order_id,p.id,sender || '',kind,asset]);
    if(!claim.rowCount)continue;
    attempted=true;
    const outcome:{error?:string;uncertain?:boolean;requestKey:string}={requestKey:`product-welcome:${conversationId}:${p.id}:${kind}:${asset}`};
    let accepted=false;
    try{accepted=kind==='image'?await sendWhatsAppImage(p.customer_phone,url,p.name,storeId,outcome):await sendWhatsAppFile(p.customer_phone,url,kind==='video'?'video.mp4':'audio.mp3','',storeId,outcome);}
    catch{outcome.uncertain=true;outcome.error='Résultat de l’envoi inconnu ; vérifier avant de réessayer.';}
    await pool.query(`UPDATE ai_product_welcome_media SET state=$1,error=$2,updated_at=now() WHERE store_id=$3 AND conversation_id=$4 AND product_id=$5 AND phone_number_id=$6 AND kind=$7 AND asset_key=$8`,[accepted?'accepted':outcome.uncertain?'uncertain':'failed',accepted?null:(outcome.error || 'Envoi non accepté').slice(0,500),storeId,conversationId,p.id,sender || '',kind,asset]);
    if(accepted){
     const content=`[${kind.toUpperCase()}] ${url}`;
     await storage.createAiLog({storeId,orderId:p.order_id,customerPhone:p.customer_phone,role:'assistant',message:content});
     await storage.updateAiConversationLastMessage(conversationId,content);
     broadcastToStore(storeId,'message',{conversationId,role:'assistant',content,ts:Date.now()});
    }else{
     const error=`Présentation produit : ${kind} non envoyé. Vérifiez les fichiers dans Produits WhatsApp et le journal de la connexion.`;
     await storage.createAiLog({storeId,orderId:p.order_id,customerPhone:p.customer_phone,role:'system',message:error});
     broadcastToStore(storeId,'ai_error',{conversationId,error});
    }
   }
  }
 }
 return attempted;
}
