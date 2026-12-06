import {randomUUID} from 'node:crypto';
import {pool} from './db';
import {currentMetaSender} from './meta-sender-context';
import {explicitConfirmation,mediaRequest,requestsVoiceReply} from './ai-order-guards';
import {requestedQuantity} from './ai-order-changes';
import {aiProductsMatch,aiSourceMatches} from '@shared/ai-order-scope';

const norm=(s:string)=>s.normalize('NFKD').replace(/[\u0300-\u036f\u064b-\u065f\u0640]/g,'').toLowerCase().replace(new RegExp('[^\\p{L}\\p{N}]+','gu'),' ').trim();
export function asksToAddProduct(message:string):boolean {
 const s=norm(message);
 if(/[?؟]/.test(message) || /(?:^| )(?:واش|wach|هل|شحال|شنو|كيفاش|combien|est ce|بلاش|ما بغيتش|ما تزيد|ماتزيد|لا تزيد|بدل|نبدل|remplacer)(?: |$)/.test(s) || /(?:بغيت نعرف|بغيت نسول|bghit n3rf|brit n3rf|ghir kanswl)/.test(s))return false;
 return /(?:^| )(?:زيد|زيدني|زيدها|زيدو|زيده|نزيد|اضف|ضيف|ajoute|ajouter|add|zid|zidha|zidni|nzid|bghit|brit|baghi|بغيت|ناخد|بغينا|je veux)(?: |$)/.test(s);
}
const decline=(m:string)=>/^(?:لا|لا شكرا|non|no|بلاش|ما تزيدهاش|غير كنسول|غير كن سول)$/.test(norm(m));
const snapshot=(o:any,items:any[])=>JSON.stringify([o.total_price,o.status,o.track_number,o.customer_name,o.customer_phone,o.customer_city,o.customer_address,items.map(i=>[i.id,i.product_id,i.sku,i.variant_info,i.quantity,i.price])]);
const money=(n:number)=>`${(n/100).toFixed(2)} درهم`;
const editable=(o:any)=>['nouveau','confirme'].includes(o.status) && !o.track_number && !o.pickup_date;
const departed=(o:any)=>!!o.track_number || !!o.pickup_date || ['expedie','en cours','en_cours','in progress','in_progress','attente de ramassage','livre','delivered'].includes(norm(o.status || ''));
const deliveryReady=(o:any)=>!!o.customer_name?.trim() && !/^(?:client whatsapp|client|whatsapp|زبون)$/i.test(o.customer_name.trim()) && /^\+?212[67]\d{8}$/.test(o.customer_phone || '') && !!o.customer_city?.trim() && !!o.customer_address?.trim();
export type UpsellResult={reply?:string;product?:any;applied?:boolean;appliedOrderId?:number;appliedConversationId?:number;attention?:boolean;media?:string|null};

/** An enquiry only changes the discussion focus. The extra line is committed
 * atomically only after approval of an exact, current, priced proposal. */
export async function handleAiUpsell(storeId:number,conversationId:number,message:string,lastQuestion:string,settings:any,
 classify:(message:string,names:string[],current:string|null)=>Promise<string|null>,productHint=''):Promise<UpsellResult|null> {
 const sender=currentMetaSender(storeId);
 const conv=(await pool.query(`SELECT * FROM ai_conversations WHERE id=$1 AND store_id=$2 AND ($3::text IS NULL OR meta_phone_number_id=$3)`,[conversationId,storeId,sender || null])).rows[0];
 if(!conv?.order_id || conv.is_manual===1)return null;
 const order=(await pool.query('SELECT * FROM orders WHERE id=$1 AND store_id=$2',[conv.order_id,storeId])).rows[0];
 if(!order)return null;
 // Explicit replacement of a draft and separate friend orders keep their own workflows.
 if(order.status==='nouveau' && /(?:بدل|نبدل|remplacer|changer)/.test(norm(message)))return null;
 let state=(await pool.query('SELECT * FROM ai_upsell_state WHERE store_id=$1 AND conversation_id=$2',[storeId,conversationId])).rows[0];
 // Product focus survives a pause; only priced consent expires (checked under lock).
 if(state?.order_id!==order.id)state=null;
 const items=(await pool.query('SELECT * FROM order_items WHERE order_id=$1 ORDER BY id',[order.id])).rows;
 const catalog=(await pool.query('SELECT * FROM products WHERE store_id=$1 AND archived_at IS NULL ORDER BY id',[storeId])).rows.filter((p:any)=>aiProductsMatch(settings.enabledProductIds,[p.id]));
 const original=catalog.find((p:any)=>p.id===items[0]?.product_id);
 const mentionsOriginal=!!original && (` ${norm(message)} `).includes(` ${norm(original.name)} `);
 const candidates=catalog.filter((p:any)=>!items.some((i:any)=>i.product_id===p.id) || state?.product_id===p.id);
 const text=norm(message);
 const productText=norm([message,mentionsOriginal?'':productHint].filter(Boolean).join(' '));
 const direct=candidates.filter((p:any)=>p.name && (` ${productText} `).includes(` ${norm(p.name)} `));
 let product=direct.length===1?direct[0]:null;
 if(direct.length>1)return {reply:'على شنو من منتج كتهضر؟ سمي ليا واحد باش نعطيك الثمن ديالو ونراجعو الإضافة.'};
 if(!product && !explicitConfirmation(message) && !decline(message) && candidates.length && (productHint || /[?؟]/.test(message) || /(?:منتج|بغيت|عندكم|كاين|واش|شاحن|product|produit|brit|bghit|nzid|3ndkom|3ndk|wach|kayna|kayn)/.test(text))){
  const name=await classify([message,mentionsOriginal?'':productHint].filter(Boolean).join('\n'),candidates.map((p:any)=>p.name),items.map((i:any)=>i.raw_product_name).filter(Boolean).join('، ') || null);
  product=candidates.find((p:any)=>p.name===name) || null;
 }
 if(!product && mentionsOriginal){
  if(state)await pool.query('DELETE FROM ai_upsell_state WHERE store_id=$1 AND conversation_id=$2',[storeId,conversationId]);
  return null;
 }
 const switched=product && product.id!==state?.product_id;
 if(!product && state)product=catalog.find((p:any)=>p.id===state.product_id);
 if(!product)return explicitConfirmation(message) && /(?:نزيد|نضيف|ajout|add|نديرو?.*طلب.*جديد|new order)/.test(norm(lastQuestion))?{reply:'شنو المنتج اللي بغيتي نزيدو؟ خاصنا نراجعو السمية والثمن والمجموع قبل ما نسجلو الإضافة.'}:null;
 // An order-status/edit request belongs to the logistics/delivery workflow.
 if(!direct.length && /(?:فين.*(?:طلب|كوموند)|تعديل المعلومات|المدينة:|العنوان:|تأكيد الطلب|إلغاء الطلب|الغاء الطلب)/.test(message))return null;
 if(decline(message)){
  await pool.query('DELETE FROM ai_upsell_state WHERE store_id=$1 AND conversation_id=$2',[storeId,conversationId]);
  return {reply:'واخا، ما زدنا حتى منتج. الطلب الأول بقى كيف ما تأكد.'};
 }
 const receipt=(r:any):UpsellResult=>({reply:r.result_order_id?`الطلب الجديد رقم ${r.result_order_id} راه تسجل. ما عاودناش زدناه مرة ثانية.`:'الإضافة راه تسجلات فنفس الطلب. ما زدناهاش مرة ثانية.'});
 if(state?.last_applied && explicitConfirmation(message) && !switched)return receipt(state);
 if(state?.pending && explicitConfirmation(message) && !switched){
  if(lastQuestion!==state.pending.prompt)return {reply:state.pending.prompt};
  const client=await pool.connect();
  try {
   await client.query('BEGIN');
   const lockedConv=(await client.query('SELECT * FROM ai_conversations WHERE id=$1 AND store_id=$2 FOR UPDATE',[conversationId,storeId])).rows[0];
   const locked=(await client.query('SELECT * FROM ai_upsell_state WHERE store_id=$1 AND conversation_id=$2 FOR UPDATE',[storeId,conversationId])).rows[0];
   const current=(await client.query('SELECT * FROM orders WHERE id=$1 AND store_id=$2 FOR UPDATE',[order.id,storeId])).rows[0];
   const lines=(await client.query('SELECT * FROM order_items WHERE order_id=$1 ORDER BY id FOR UPDATE',[order.id])).rows;
   const p=(await client.query('SELECT * FROM products WHERE id=$1 AND store_id=$2 AND archived_at IS NULL FOR UPDATE',[product.id,storeId])).rows[0];
   const variants=(await client.query('SELECT * FROM product_variants WHERE product_id=$1 AND store_id=$2 ORDER BY id FOR UPDATE',[product.id,storeId])).rows;
   if(locked?.last_applied){await client.query('ROLLBACK');return receipt(locked);}
   const pending=locked?.pending;
   const clear=async()=>client.query('UPDATE ai_upsell_state SET pending=NULL,updated_at=now() WHERE store_id=$1 AND conversation_id=$2',[storeId,conversationId]);
   if(!pending || locked.product_id!==product.id || locked.order_id!==order.id || pending.prompt!==state.pending.prompt || lockedConv?.is_manual===1 || lockedConv?.order_id!==order.id || (sender && lockedConv.meta_phone_number_id!==sender)){
    await client.query('ROLLBACK');return {reply:'ما تطبقات حتى إضافة جديدة. نراجعو الطلب قبل ما نبدلوه.'};
   }
   const moved=!!(await client.query("SELECT 1 FROM stock_movements WHERE store_id=$1 AND order_id=$2 AND type IN ('shipped','delivered') LIMIT 1",[storeId,order.id])).rowCount;
   const variant=pending.variantId?variants.find((v:any)=>v.id===pending.variantId):null;
   const price=variant?variant.selling_price:(p?.whatsapp_price ?? p?.selling_price);
   const available=variants.length?variant?.stock:p?.stock;
   const reserved=lines.filter((i:any)=>i.product_id===p?.id && (!variant || i.sku===variant.sku)).reduce((n:number,i:any)=>n+i.quantity,0);
   const currentSettings=(await client.query('SELECT enabled,enabled_product_ids,scope_mode FROM ai_settings WHERE store_id=$1',[storeId])).rows[0];
   const separate=pending.mode==='separate';
   if((separate?!(departed(current)||moved) || !deliveryReady(current) || !aiSourceMatches(currentSettings?.scope_mode,'whatsapp'):!editable(current)||moved) || !p || currentSettings?.enabled!==1 || !aiProductsMatch(currentSettings.enabled_product_ids,[p.id]) || snapshot(current,lines)!==pending.snapshot || Date.now()-pending.createdAt>15*60*1000 || price!==pending.unitPrice || !Number.isSafeInteger(available) || available<reserved+pending.quantity || (variants.length && !variant)){
    await clear();await client.query('COMMIT');return {reply:'معلومات الطلب أو الثمن أو الستوك تبدلات، أو الطلب دخل للتوصيل. ما زدنا والو؛ خاصنا نراجعو الإضافة من جديد.',attention:true};
   }
   const total=(separate?0:current.total_price)+price*pending.quantity;
   if(!Number.isSafeInteger(total) || total<=0 || total>100000000)throw Error('Invalid upsell total');
   let targetOrderId=order.id,targetConversationId=conversationId;
   if(separate){
    const created=(await client.query(`INSERT INTO orders(store_id,order_number,customer_name,customer_phone,customer_city,customer_address,status,source,total_price,raw_product_name,raw_quantity,up_sell) VALUES($1,$2,$3,$4,$5,$6,'confirme','whatsapp',$7,$8,$9,1) RETURNING id`,[storeId,`WA-${randomUUID()}`,current.customer_name,current.customer_phone,current.customer_city,current.customer_address,total,p.name,pending.quantity])).rows[0];
    targetOrderId=created.id;
    // Keep the old thread/order for its delivery follow-up; route subsequent
    // sales replies to a new sender-scoped conversation for the new order.
    const createdConv=(await client.query(`INSERT INTO ai_conversations(store_id,order_id,meta_phone_number_id,customer_phone,customer_name,status,is_manual,conversation_step,collected_name,collected_phone,collected_city,collected_address,confirmed_at) VALUES($1,$2,$3,$4,$5,'confirmed',0,3,$5,$6,$7,$8,now()) RETURNING id`,[storeId,targetOrderId,lockedConv.meta_phone_number_id,lockedConv.customer_phone,current.customer_name,current.customer_phone,current.customer_city,current.customer_address])).rows[0];
    targetConversationId=createdConv.id;
   }
   await client.query(`INSERT INTO order_items(order_id,product_id,quantity,price,raw_product_name,sku,variant_info) VALUES($1,$2,$3,$4,$5,$6,$7)`,[targetOrderId,p.id,pending.quantity,price,p.name,variant?.sku || '',variant?.name || '']);
   const names=[...lines.map((i:any)=>i.raw_product_name).filter(Boolean),p.name].join(' + ');
   if(!separate)await client.query('UPDATE orders SET total_price=$1,raw_product_name=$2,raw_quantity=$3,up_sell=1,updated_at=now() WHERE id=$4 AND store_id=$5',[total,names,lines.reduce((n:number,i:any)=>n+i.quantity,0)+pending.quantity,order.id,storeId]);
   await client.query('INSERT INTO ai_order_change_audit(store_id,order_id,conversation_id,before_state,after_state) VALUES($1,$2,$3,$4::jsonb,$5::jsonb)',[storeId,order.id,conversationId,JSON.stringify({total:current.total_price,items:lines}),JSON.stringify({total,addedProductId:p.id,quantity:pending.quantity,sku:variant?.sku || '',mode:separate?'separate':'same',orderId:targetOrderId,conversationId:targetConversationId})]);
   await client.query('UPDATE ai_upsell_state SET pending=NULL,last_applied=true,result_order_id=$3,result_conversation_id=$4,updated_at=now() WHERE store_id=$1 AND conversation_id=$2',[storeId,conversationId,separate?targetOrderId:null,separate?targetConversationId:null]);
   await client.query('COMMIT');
   return {applied:true,appliedOrderId:targetOrderId,appliedConversationId:targetConversationId,reply:separate?`تسجل طلب جديد رقم ${targetOrderId} ديال ${p.name}${variant?` (${variant.name})`:''}، الكمية ${pending.quantity}، المجموع ${money(total)} ✅ الطلب الأول بقى كيف ما هو.`:`تزاد ${p.name}${variant?` (${variant.name})`:''}، الكمية ${pending.quantity}، فنفس الطلب ✅ المنتجات: ${names}. المجموع الجديد: ${money(total)}.`};
  }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
 }
 const variants=(await pool.query('SELECT * FROM product_variants WHERE product_id=$1 AND store_id=$2 ORDER BY id',[product.id,storeId])).rows;
 const selected=variants.filter((v:any)=>(` ${text} `).includes(` ${norm(v.name)} `));
 const variant=selected.length===1?selected[0]:!switched && state?.variant_id?variants.find((v:any)=>v.id===state.variant_id):variants.length===1?variants[0]:null;
 const stock=variants.length?(variant?.stock ?? null):product.stock;
 const unitPrice=variant?variant.selling_price:(product.whatsapp_price ?? product.selling_price);
 const quantity=requestedQuantity(message) || 1;
 const agreesToOffer=explicitConfirmation(message) && !!state && !state.pending && !state.last_applied && /(?:نزيد|نضيف|ajout|add|نديرو?.*طلب.*جديد|new order)/.test(norm(lastQuestion));
 // Attachment requests are enquiries, even when phrased as ‘بغيت صورة’.
 const attachment=mediaRequest(message);
 const requestedMedia=requestsVoiceReply(message)?null:attachment==='image'?attachment:(/(?:صيفط|صور|وريني|send|sift|sft|عندك.*(?:صورة|فيديو|تسجيل))/.test(text) || text.split(' ').length<=2)?attachment:null;
 const wantsAdd=!requestedMedia && (agreesToOffer || asksToAddProduct(message) || (!!state?.awaiting_variant && selected.length===1));
 let pending:any=null,reply:string|undefined;
 const moved=!!(await pool.query("SELECT 1 FROM stock_movements WHERE store_id=$1 AND order_id=$2 AND type IN ('shipped','delivered') LIMIT 1",[storeId,order.id])).rowCount;
 const separate=!editable(order) || moved;
 if(wantsAdd){
  if(separate && (!(departed(order)||moved) || !aiSourceMatches(settings.scopeMode,'whatsapp')))reply='ما نقدرش نبدل الطلب الأول أو نسجل طلب جديد أوتوماتيكياً بهاد الإعدادات. نخلي الفريق يراجع معاك.';
  else if(separate && !deliveryReady(order))reply='باش نديرو طلب جديد، خاص الفريق يراجع معاك معلومات التوصيل الناقصة. الطلب الأول بقى كيف ما هو.';
  else if(variants.length && !variant)reply=`شنو الاختيار اللي بغيتي من ${product.name}؟ ${variants.filter((v:any)=>v.stock>0).map((v:any)=>v.name).join('، ') || 'الاختيارات محتاجة مراجعة الستوك'}.`;
  else if(!Number.isSafeInteger(stock) || stock<quantity || !Number.isSafeInteger(unitPrice) || unitPrice<=0)reply='هاد الاختيار أو الكمية ما قدرناش نأكدو توفرهم وثمنهم دابا. نخلي الفريق يراجعهم قبل الإضافة.';
  else {
   const total=(separate?0:order.total_price)+unitPrice*quantity;
   reply=separate?`الطلب الأول دخل للتوصيل وغادي يبقى كيف ما هو. نديرو طلب جديد منفصل ديال ${product.name}${variant?` (${variant.name})`:''}، الكمية ${quantity}، المجموع ${money(total)}؟ التوصيل لنفس المعلومات: ${order.customer_name}، ${order.customer_phone}، ${order.customer_city}، ${order.customer_address}. جاوب بنعم باش نسجلوه، أو لا باش ما نزيدو والو.`:`نزيدو ${quantity} من ${product.name}${variant?` (${variant.name})`:''} بـ ${money(unitPrice*quantity)} مع المنتجات اللولين فنفس الطلب؟ المجموع كيولي ${money(total)}، وباقي معلومات التوصيل كتبقى كيف ما هي. جاوب بنعم باش نثبتو الإضافة، أو لا باش نخليو الطلب كيف كان.`;
   pending={mode:separate?'separate':'same',quantity,unitPrice,variantId:variant?.id || null,snapshot:snapshot(order,items),prompt:reply,createdAt:Date.now()};
  }
 }
 await pool.query(`INSERT INTO ai_upsell_state(store_id,conversation_id,order_id,product_id,variant_id,pending,awaiting_variant,updated_at) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,now())
 ON CONFLICT(store_id,conversation_id) DO UPDATE SET order_id=excluded.order_id,product_id=excluded.product_id,variant_id=excluded.variant_id,pending=excluded.pending,awaiting_variant=excluded.awaiting_variant,last_applied=false,result_order_id=NULL,result_conversation_id=NULL,updated_at=now()`,[storeId,conversationId,order.id,product.id,variant?.id || null,pending?JSON.stringify(pending):null,wantsAdd&&variants.length>1&&!variant]);
 return {reply,product:{...product,variants,stock,unitPrice,canCombine:!separate},media:requestedMedia};
}
