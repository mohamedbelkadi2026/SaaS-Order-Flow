import {pool} from './db';
import {normalizeCityKey,resolveCityAlias} from './services/city-aliases';
import {MOROCCAN_CITIES} from '../client/src/lib/carrier-cities';

type Account={id:number;provider:string;is_default:number;magasin_id:number|null;assignment_rule?:string;assignment_data?:string|null;cities?:unknown};
export type AiCityContext={provider:string|null;accountId:number|null;cities:{name:string;id:string|null}[];issue?:string};
const providerKey=(s:string)=>s.toLowerCase().replace(/[\s._-]+/g,'').replace(/^waselexma$/,'waselex').replace(/^olivraison$/,'expresscoursier');
const cityKey=(s:string)=>resolveCityAlias(normalizeCityKey(s).replace(/[أإآٱ]/g,'ا')).replace(/^اغادير$/,'agadir').replace(/^كازا$/,'casablanca');
export function matchAiCarrierCity(raw:string,context:AiCityContext):{name:string;id:string|null}|null {
 const key=cityKey(raw);if(!key)return null;
 const found=context.cities.filter(c=>cityKey(c.name)===key);
 const distinct=new Map(found.map(c=>[`${c.name}\0${c.id || ''}`,c]));
 return distinct.size===1?Array.from(distinct.values())[0]:null;
}
/** Read only: use this tenant's explicit account/provider, then routing/default.
 * Never call carrier APIs, resync data or change shipping configuration here. */
export async function getAiCityContext(storeId:number,orderId:number,rawCity=''):Promise<AiCityContext> {
 const empty=(issue:string):AiCityContext=>({provider:null,accountId:null,cities:[],issue});
 const order=(await pool.query(`SELECT carrier_id,carrier_name,shipping_provider,magasin_id FROM orders WHERE id=$1 AND store_id=$2`,[orderId,storeId])).rows[0];
 if(!order)return empty('order_missing');
 const accounts:Account[]=(await pool.query(`SELECT id,carrier_name AS provider,is_default,magasin_id,assignment_rule,assignment_data FROM carrier_accounts WHERE store_id=$1 AND is_active=1 AND ($2::integer IS NULL OR magasin_id IS NULL OR magasin_id=$2) ORDER BY id`,[storeId,order.magasin_id])).rows;
 const named=providerKey(order.carrier_name || order.shipping_provider || '');
 let candidates=order.carrier_id?accounts.filter(a=>a.id===order.carrier_id):named?accounts.filter(a=>providerKey(a.provider)===named):accounts;
 if(order.carrier_id && !candidates.length)return empty('account_unavailable');
 let account:Account|undefined;
 if(candidates.length){
  const routed=rawCity?candidates.filter(a=>{if(a.assignment_rule!=='city')return false;try{return JSON.parse(a.assignment_data || '[]').some((c:unknown)=>typeof c==='string'&&cityKey(c)===cityKey(rawCity));}catch{return false;}}):[];
  if(routed.length>1)return empty('ambiguous_account');
  const defaults=candidates.filter(a=>a.is_default===1);
  account=routed[0] || (defaults.length===1?defaults[0]:candidates.length===1?candidates[0]:undefined);
  if(!account)return empty('ambiguous_account');
 }
 let legacy:any;
 if(!account){
  const legacyRows=(await pool.query(`SELECT provider,credentials::jsonb->'cityList' AS cities FROM store_integrations WHERE store_id=$1 AND type='shipping' AND is_active=1 AND ($2::integer IS NULL OR magasin_id IS NULL OR magasin_id=$2)`,[storeId,order.magasin_id])).rows;
  const matches=named?legacyRows.filter(r=>providerKey(r.provider)===named):legacyRows;
  if(matches.length>1)return empty('ambiguous_account');legacy=matches[0];
  if(!legacy && named)return empty('account_unavailable');
  if(!legacy)return {provider:null,accountId:null,cities:MOROCCAN_CITIES.map(name=>({name,id:null}))};
 }
 const provider=providerKey(account?.provider || legacy.provider),accountId=account?.id || null;
 // Official local ID maps take precedence over name-only caches.
 const tables:Record<string,string>={ameex:'ameex_cities',ozonexpress:'ozon_express_cities',expresscoursier:'express_coursier_cities',vitipsexpress:'vitips_cities',waselex:'waselex_cities',nearya:'nearya_regions',nearyaexpress:'nearya_regions'};
 const table=tables[provider];let cities:{name:string;id:string|null}[]=[];
 if(table){const shared=['waselex_cities','nearya_regions'].includes(table);
  cities=(await pool.query(`SELECT name,external_id::text AS id FROM ${table}${shared?'':' WHERE store_id=$1'}`,shared?[]:[storeId])).rows;
 }
 if(!cities.length){
  const rows=(await pool.query(`SELECT cities FROM carrier_cities WHERE store_id=$1 AND lower(carrier_name)=lower($2) AND (account_id=$3 OR account_id IS NULL) ORDER BY (account_id=$3) DESC NULLS LAST LIMIT 1`,[storeId,account?.provider || legacy.provider,accountId])).rows;
  const names=rows[0]?.cities || legacy?.cities;
  if(Array.isArray(names))cities=names.filter(n=>typeof n==='string').map(name=>({name,id:null}));
 }
 return {provider,accountId,cities,...(!cities.length?{issue:'cities_missing'}:{})};
}
export function aiCityValues(raw:string,context:AiCityContext):Record<string,unknown>|null {
 if(context.issue)return null;
 const city=matchAiCarrierCity(raw,context);if(!city)return null;
 return {customerCity:city.name,waselexCityId:context.provider==='waselex'&&city.id?Number(city.id):null,
  nearyaRegionId:['nearya','nearyaexpress'].includes(context.provider || '')?city.id:null,
  ...(context.accountId?{carrierId:context.accountId,carrierName:context.provider,shippingProvider:context.provider}:{})};
}
export async function resolveAiCityValues(storeId:number,orderId:number,raw:string) {
 return aiCityValues(raw,await getAiCityContext(storeId,orderId,raw));
}
