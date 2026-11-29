/** Qualification is separate from answering: unmatched/private messages remain
 * visible in the inbox without creating orders or sending an AI greeting. */
export function salesProductText(value:string):string {
 return value.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f\u064b-\u065f\u0670\u0640]/g,'')
  .replace(/[أإآٱ]/g,'ا').replace(/ى/g,'ي').replace(new RegExp('[^\\p{L}\\p{N}]+','gu'),' ').trim().replace(/\s+/g,' ');
}
export function salesGreetingOnly(value:string):boolean {
 return /^(?:سلام|السلام عليكم|سلام عليكم|وعليكم السلام|مرحبا|اهلا|اهلا وسهلا|صباح الخير|مساء الخير|salam|slm|salut|bonjour|bonsoir|hello|hi|hey|cv|labas|لاباس|كيف داير|كيداير)$/.test(salesProductText(value));
}
export async function matchSalesEntryProduct<T extends {id:number;name:string|null}>(
 text:string,eligible:T[],classify:(names:string[])=>Promise<string|null>,
):Promise<T|null> {
 const normalized=salesProductText(text);
 if(!normalized || salesGreetingOnly(text))return null;
 const products=eligible.filter(p=>p.name && salesProductText(p.name).length>=3);
 // Use word boundaries and reject collisions rather than select an arbitrary
 // first match (e.g. two sizes of the same product or two named products).
 const exact=products.filter(p=>new RegExp(`(?:^| )و?${salesProductText(p.name!)}(?= |$)`,'u').test(normalized));
 if(exact.length===1)return exact[0];
 if(exact.length>1)return null;
 // Generic/personal short messages must not be promoted by a classifier.
 if(normalized.split(' ').length<2 || normalized.length<8)return null;
 const name=await classify(products.map(p=>p.name!));
 return products.find(p=>p.name===name) || null;
}

/** Historical orders are not permission to answer a new personal chat. Only
 * an explicit follow-up can reopen one; product enquiries start fresh. */
export function salesOrderFollowUp(value:string):boolean {
 const text=salesProductText(value);
 return /(?:طلب|طلبي|كوموند|commande|colis|order)/.test(text) &&
  /(?:فين|فاش|وقت|امتي|امتا|متي|وصل|تتبع|ديالي|ديالنا|الغ|لغ|تاكيد|اكد|بدل|عدل|where|when|track|cancel|confirm|modifi|suivi|quand|livr|ma commande|mon colis|my order)/.test(text);
}
