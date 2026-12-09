const norm=(s:string)=>s.normalize('NFKD').replace(/[\u0300-\u036f\u064b-\u065f]/g,'').toLowerCase().replace(new RegExp("[^\\p{L}\\p{N}]+","gu"),' ').trim();
/** Reply format is not a request for a prerecorded product attachment. */
export function requestsVoiceReply(message:string):boolean {
 const s=norm(message);
 if(/(?:ما|مات|بلا|لا)\s*(?:تجاوب|ترد|جاوب|رد).*?(?:صوت|اوديو|فوكال)/.test(s) || /(?:بلا صوت|no audio|pas de vocal)/i.test(s))return false;
 return /(?:جاوب|جواب|جوب|رد|هضر|دوي|تجاوب|ترد|repond|répond|answer|reply|jawb|jawab|r[dé]pond).{0,45}(?:اوديو|audio|vocal|voice|صوت|فوكال)/i.test(s)
  || /(?:ما كن?عرفش نقرا|ماكنعرفش نقرا|ما كنعرفش نقرا|مك?نعرفش نقرا|لا اعرف القراءة)/.test(s);
}
export function mediaRequest(message:string):'image'|'video'|'audio'|null {
 const s=norm(message);
 if(new RegExp("(?:^| )(?:video|videos|فيديو|الفيديو)(?: |$)","u").test(s))return 'video';
 if(new RegExp("(?:^| )(?:audio|vocal|vocale|voice|sawt|sout|صوت|الصوت|صوتي|صوتية|فوكال|اوديو)(?: |$)","u").test(s))return 'audio';
 if(new RegExp("(?:^| )(?:tswira|tswra|taswira|swira|tsawer|tsawr|soura|photo|photos|pic|pics|picture|pictures|image|images|صور|الصور|صورة|الصورة|تصويرة|التصويرة|تصويره|التصويره|تصاور|التصاور|صورتها|صورته|تصويرتها)(?: |$)","u").test(s))return 'image';
 return null;
}
export function explicitConfirmation(message:string):boolean {
 const s=norm(message);
 if(s.length>180 || mediaRequest(message) || /[?؟]/.test(message) || /(?:^| )(?:لا|ماشي|non|not|no|pas|machi|wach|واش|شنو|كيفاش|فين)(?: |$)/u.test(s))return false;
 // Greetings and thanks may surround a clear approval, but do not authorize
 // an order on their own. Match the entire reply to exclude conditions,
 // questions, cancellations and changes to the order.
 const courtesy='(?:marhba|mar7ba|merhba|mrhba|مرحبا|اهلا|salam|slm|سلام|السلام عليكم|bonjour|bonsoir|salut|شكرا|merci|svp|oui|ok|واخا|نعم)';
 const approval=[
  'تأكيد الطلب|تاكيد الطلب|نعم|اه|آه|واخا|واخا اكد|صافي اكد|اكد الطلب|اكد ليا الطلب',
  '(?:صافي )?(?:غير )?(?:اكد|أكد|اكدلي|اكد ليا) (?:الطلب|الطلبية|طلبية|طلبيه|طلبلي)',
  'موافق|اوافق|كنأكد الطلب|كناكد الطلب|الطلب مؤكد|صيفطوه|صيفطوها|صيفطها|صيفطو ليا|سيفطوه|سيفطوها',
  'oui|yes|ok|okay|ah|wakha|waxxa|d accord|c est bon|c bon',
  'confirm|confirmer|confirme|confirmee|(?:c|c est) confirm(?:e|ee|er)',
  'je confirme(?: (?:la|ma|cette) commande)?|commande confirmee',
  'sifto|siftou|siftoh|siftouh|sftoh|sftoha|siftoha|siftouha',
  'بغيتها|بغيتو|بغيتوه|ناخدها|ناخدو|bghitha|bghito|britha|brito',
 ].join('|');
 return new RegExp(`^(?:${courtesy} )*(?:${approval})(?: ${courtesy})*$`,'u').test(s);
}
/** Darija acknowledgments apply only to the latest complete delivery review. */
export function deliveryReviewAcknowledgment(message:string):boolean {
 return !/[?؟]/.test(message) && /^(?:الله (?:ي)?سخر|(?:lah|llah|allah) (?:y|i)?s(?:e|a)?(?:kh|5)(?:a|e)?r)$/u.test(norm(message));
}
export function deliveryReviewButtonId(message: unknown): message is string {
 return typeof message==='string' && /^delivery_review_confirm:[0-9a-f-]{36}$/.test(message);
}
/** Only the transactional upsell handler may acknowledge a saved addition. */
export function unverifiedAdditionClaim(reply:string):boolean {
 const s=norm(reply);
 return /(?:تم|راه|راها|لقد)\s*(?:اضافة|ضاف|تزاد|ضفنا)|(?:تزاد|اضفنا|ضفنا|زدنا|زدتها|زدناها|زدته|ضفتها|ضفتو|تمت اضافة)|تسجل.{0,12}طلب جديد|طلب جديد.{0,12}تسجل|(?:added|ajout[eé])/.test(s)
  && !/(?:ما|لم|لن|مش|مانا|ماشي)\s*(?:تزاد|تسجل|اضفنا|ضفنا|زدنا|زدتها|زدناها|زدته|ضفتها|ضفتو|تمت|تم)|(?:ما تزاد|ما تسجل)/.test(s);
}
export function unverifiedConfirmationClaim(reply:string):boolean {
 return /(?:تأكدات|تاكدات|(?:الطلب|طلبك|الكوموند|الطلبية).{0,25}(?:تأكد|تاكد)|تم تأكيد|commande.*confirm[eé])/i.test(reply);
}
export function explicitProductSwitch(message:string,target?:string|null):boolean {
 if(mediaRequest(message))return false;
 const text=norm(message);
 if(target && !text.includes(norm(target)))return false;
 return /(?:بدل المنتج|نبدل المنتج|تغيير المنتج|بغيت نطلب|بغيت ناخد|changer le produit|remplacer le produit|je veux commander)/i.test(text)
   || (!!target && /(?:بدل|نبدل|changer|remplacer|bdel|bdl)/i.test(text));
}
type Info={name:string|null;city:string|null;address:string|null;phone:string|null};
/** Model proposals are untrusted. Only exact values from the current customer
 * message may become delivery fields; existing site data needs an explicit edit. */
export function validatedDeliveryInfo(message:string,proposed:Info,current:Info,knownCities:string[],lastQuestion=''):Info {
 const empty:Info={name:null,city:null,address:null,phone:null};
 if(mediaRequest(message) || message.length>600)return empty;
 const text=norm(message),question=norm(lastQuestion);
 const requestedEdit=/(?:بدل|نبدل|تغيير|تصحيح|صحح|changer|modifier|corriger|bdel|bdl)/i.test(text);
 const isQuestion=/[?؟]/.test(message) || /(?:^| )(?:واش|wach|هل|شنو|فين|quelle|quel|comment|combien)(?: |$)/i.test(text);
 if(isQuestion && !requestedEdit)return empty;
 const citySet=new Set(knownCities.map(norm));
 const labels:Record<keyof Info,RegExp>={name:new RegExp("(?:الاسم|السمية|سميتي|nom|name)","u"),city:new RegExp("(?:المدينة|مدينتي|مدينة|ville|city)","u"),address:new RegExp("(?:العنوان|عنواني|عنوان|adresse|address|حي|شارع)","u"),phone:new RegExp("(?:الهاتف|رقمي|تليفون|telephone|phone|numero)","u")};
 const result={...empty};
 for(const field of ['name','city','address','phone'] as const){
  const raw=proposed[field];if(typeof raw!=='string')continue;
  const value=raw.trim(),key=norm(value);if(!key || value.length>(field==='address'?250:80))continue;
  if(field!=='phone' && !(` ${text} `).includes(` ${key} `))continue;
  if(field==='city' && !citySet.has(key))continue;
  if(field==='name' && !new RegExp("^[\\p{L}\\s'-]{2,80}$","u").test(value))continue;
  if(current[field] && (!labels[field].test(text) || (!requestedEdit && !/[:：=]/.test(message))))continue;
  if(!current[field] && field!=='city' && !labels[field].test(text) && !labels[field].test(question))continue;
  if(field==='phone'){
   const phone=(s:string)=>{const n=s.replace(/\D/g,'');return /^0[67]\d{8}$/.test(n)?'212'+n.slice(1):n;};
   const numbers=message.match(/(?:\+?212|00212|0)[67](?:[\s.-]*\d){8}\b/g)||[];
   if(!/^212[67]\d{8}$/.test(phone(value)) || !numbers.some(n=>phone(n.replace(/^00212/,'212'))===phone(value)))continue;
  }
  result[field]=value;
 }
 return result;
}
