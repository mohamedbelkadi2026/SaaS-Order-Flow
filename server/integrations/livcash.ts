/** Official contract: https://clients.livcash.ma/api.html
 * Fixed HTTPS endpoint, multipart form token, add/track only. Never retry add.
 */
export const LIVCASH_ENDPOINT = 'https://clients.livcash.ma/api-parcels';
export class LivcashError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
export class LivcashClient {
  constructor(private token: string) {
    this.token = token.trim();
    if (!this.token) throw new LivcashError(400, 'Token Livcash manquant.');
  }
  async request(action: 'add' | 'track', values: Record<string,string|number>): Promise<any> {
    const body = new FormData();
    body.set('token',this.token); body.set('action',action);
    for (const [key,value] of Object.entries(values)) body.set(key,String(value));
    const controller=new AbortController(), timer=setTimeout(()=>controller.abort(),20000);
    try {
      const response=await fetch(LIVCASH_ENDPOINT,{method:'POST',headers:{Accept:'application/json'},body,signal:controller.signal,redirect:'error'});
      let data: any;
      try { data=await response.json(); } catch { throw new LivcashError(502,'Livcash : réponse non JSON. Vérifiez le colis avant de réessayer.'); }
      if (!response.ok) throw new LivcashError(response.status,`Livcash HTTP ${response.status}.`);
      return data;
    } catch(error) {
      if(error instanceof LivcashError) throw error;
      throw new LivcashError(502,'Livcash indisponible. Vérifiez le colis avant de réessayer.');
    } finally {clearTimeout(timer);}
  }
  track(tracking: string) { return this.request('track',{tracking}); }
  create(fields: Record<string,string|number>) { return this.request('add',fields); }
}
export function mapLivcashStatus(raw: string): string|null {
  const key=raw.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[_-]+/g,' ').replace(/\s*\*+$/,'').replace(/\s+/g,' ').trim();
  const map: Record<string,string>={
    'livre':'delivered','livree':'delivered','livraison effectuee':'delivered','livraison reussie':'delivered','colis livre':'delivered','colis livree':'delivered','delivered':'delivered',
    'refuse':'refused','refusee':'refused','refuse par le client':'refused','refused':'refused',
    'retourne':'retourné','retournee':'retourné','returned':'retourné','retour recu':'retourné','retour receptionne':'retourné',
    'en cours de retour':'RETOUR READY','retour en cours':'RETOUR READY','retour pret':'RETOUR READY','retour ready':'RETOUR READY','return pending':'RETOUR READY',
    'attente de ramassage':'Attente De Ramassage','en attente de ramassage':'Attente De Ramassage','pending pickup':'Attente De Ramassage','en attente':'Attente De Ramassage','pending':'Attente De Ramassage',
    'ramasse':'in_progress','ramassee':'in_progress','expedie':'in_progress','expediee':'in_progress','shipped':'in_progress','picked up':'in_progress','en cours':'in_progress','en transit':'transit','transit':'transit',
    'en cours de livraison':'transit','mise en distribution':'transit','mis en distribution':'transit','sorti pour livraison':'transit','out for delivery':'transit',
    'reporte':'in_progress','reportee':'in_progress','programme':'in_progress','postponed':'in_progress',
    'injoignable':'unreachable','unreachable':'unreachable','annule':'refused','annulee':'refused','cancelled':'refused','canceled':'refused',
  };
  return Object.hasOwn(map, key) ? map[key] : null;
}
/** Only explicit parcel stages are actionable; API acknowledgements are not statuses. */
export function readLivcashTracking(response:any, tracking:string): {raw:string;status:string|null}|null {
  const failure = (node:any) => [node?.status, node?.success].some(value => value === false || value === 'false');
  const fields = ['statut', 'etat', 'etat_livraison', 'parcel_status', 'status_text', 'status_label',
    'current_status', 'delivery_status', 'status_name', 'statut_livraison', 'status'];
  const stage = (value:any):string|null => {
    if (typeof value !== 'string') return null;
    const label = value.trim();
    return label && label.length <= 120 && !/^(true|false|success|ok|error|failed|[0-9]+)$/i.test(label)
      ? label : null;
  };
  function visit(node:any, depth=0, scoped=false, requireReference=false):string|null {
    if (!node || typeof node !== 'object' || depth > 6 || failure(node)) return null;
    if (Array.isArray(node)) {
      // A successful single-parcel track request may wrap its result in a
      // singleton array. Multiple records must identify the requested parcel.
      for (const item of node) {
        const raw = visit(item, depth+1, scoped && node.length === 1, !scoped || node.length !== 1);
        if (raw) return raw;
      }
      return null;
    }
    const reference = node.tracking ?? node.tracking_number ?? node.sku ?? node.trackingNumber
      ?? node.tracking_code ?? node.code_suivi;
    if (reference != null && String(reference).trim() !== tracking) return null;
    const matched = reference != null;
    const trusted = !requireReference || matched;
    const acknowledged = scoped || matched || (trusted && (node.status === true || node.success === true));
    // Only inspect current parcel containers, never a history/event list.
    const containers = ['data','parcel','result','colis','parcels','msg','message'];
    for (const key of containers) {
      const value = node[key];
      const raw = visit(value, depth+1, acknowledged, !trusted);
      if (raw) return raw;
    }
    if (!trusted) return null;
    let unknown:string|null = null;
    for (const key of fields) {
      const value = node[key];
      const labels = typeof value === 'object' && value && !Array.isArray(value)
        ? [value.label, value.name, value.libelle, value.title, value.text]
        : [value];
      for (const label of labels) {
        const raw = stage(label);
        if (!raw) continue;
        if (mapLivcashStatus(raw)) return raw;
        if (!unknown) unknown = raw;
      }
    }
    // Some endpoints expose the current stage as a string in the envelope.
    // Require an exact known label rather than treating arbitrary messages as states.
    if (containers.some(key => node[key] && typeof node[key] === 'object')) return unknown;
    for (const key of containers) {
      const raw = stage(node[key]);
      if (raw && mapLivcashStatus(raw)) return raw;
    }
    return unknown;
  }
  const raw = visit(response);
  return raw ? {raw, status:mapLivcashStatus(raw)} : null;
}
export function livcashTrackingCode(storeId:number,orderId:number): string {
  if(!Number.isSafeInteger(storeId)||storeId<=0||!Number.isSafeInteger(orderId)||orderId<=0)throw new LivcashError(400,'Référence Livcash invalide.');
  return `TG${storeId}-${orderId}`;
}
