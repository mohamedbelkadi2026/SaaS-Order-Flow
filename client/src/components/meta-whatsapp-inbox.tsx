import {useMetaNumbers} from './meta-whatsapp-numbers';
import {useEffect,useRef,useState} from 'react';
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {ArrowLeft,Loader2,MessageCircle,RefreshCw,Send} from 'lucide-react';

type Chat={id:string;name:string;lastAt:string;preview:string;unreadCount:number;origin:'direct'|'order';orderId:number|null;orderNumber:string|null;orderSource:string|null;confirmationError:string|null;manualPaused:boolean};
type Message={id:string;at:string;outgoing:boolean;type:string;text:string;senderName:string|null;status:string;errorCode:number|null;role:string;mediaUrl:string|null};
type History={messages:Message[];hasMore:boolean;before:string|null;beforeId:string|null;readThrough:string|null;windowOpen:boolean};
async function request<T>(url:string,options?:RequestInit):Promise<T>{
 const r=await fetch(url,{credentials:'include',...options});const body=await r.json().catch(()=>({message:'Messagerie indisponible. Réessayez.'}));
 if(!r.ok)throw new Error(body.message || 'Opération impossible.');return body;
}
const post=(url:string,body:unknown)=>request(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
const time=(at:string)=>new Date(at).toLocaleString('fr-MA',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'});
export default function MetaWhatsappInbox({onConnect}: {onConnect: () => void}){
 const {data:numberList}=useMetaNumbers();const [selectedId,setSelectedId]=useState('');const senderId=selectedId||numberList?.numbers.find(n=>n.isDefault)?.phoneNumberId||numberList?.numbers[0]?.phoneNumberId||'';
 const qc=useQueryClient();const [phone,setPhone]=useState<string|null>(null),[search,setSearch]=useState(''),[searchQuery,setSearchQuery]=useState('');
 const [filter,setFilter]=useState<'all'|'unread'|'direct'|'order'>('all');const [draft,setDraft]=useState('');
 const [older,setOlder]=useState<Message[]>([]),[cursor,setCursor]=useState<{before:string;beforeId:string}|null>(null);
 const [oldError,setOldError]=useState(''),[loadingOlder,setLoadingOlder]=useState(false);
 const threadKey=senderId+':'+phone;const selectedRef=useRef(threadKey);selectedRef.current=threadKey;const key=useRef(crypto.randomUUID());const bottom=useRef<HTMLDivElement>(null);
 useEffect(()=>{const timer=setTimeout(()=>setSearchQuery(search),250);return()=>clearTimeout(timer);},[search]);
 const chats=useQuery({enabled:!!senderId,queryKey:['/api/automation/meta/inbox/chats',senderId,searchQuery],queryFn:()=>request<{chats:Chat[];connected:boolean;limit:number}>(`/api/automation/meta/inbox/chats?senderId=${senderId}&search=${encodeURIComponent(searchQuery)}`),refetchInterval:10000});
 const history=useQuery({queryKey:['/api/automation/meta/inbox/messages',senderId,phone],queryFn:()=>request<History>(`/api/automation/meta/inbox/messages?senderId=${senderId}&phone=${phone}`),enabled:!!phone,refetchInterval:5000});
 const refresh=()=>{qc.invalidateQueries({queryKey:['/api/automation/meta/inbox/chats']});qc.invalidateQueries({queryKey:['/api/automation/meta/inbox/messages']});};
 useEffect(()=>{
  const events=new EventSource('/api/automation/events',{withCredentials:true});
  const update=()=>refresh();events.addEventListener('whatsapp_inbox',update);events.addEventListener('meta_message_status',update);events.addEventListener('ai_error',update);events.onopen=update;
  return()=>events.close();
 },[]);
 const send=useMutation({mutationFn:(input:{phone:string;message:string;requestId:string;senderId:string})=>post('/api/automation/meta/inbox/messages',input),retry:false,
  onSuccess:(_,input)=>{if(selectedRef.current===input.senderId+':'+input.phone){setDraft(current=>current===input.message?'':current);key.current=crypto.randomUUID();}refresh();},onSettled:()=>refresh()});
 useEffect(()=>{setDraft('');setOlder([]);setCursor(null);setOldError('');key.current=crypto.randomUUID();send.reset();},[phone,senderId]);
 useEffect(()=>{if(phone && history.data?.readThrough)post('/api/automation/meta/inbox/read',{phone,senderId,through:history.data.readThrough}).then(()=>qc.invalidateQueries({queryKey:['/api/automation/meta/inbox/chats']})).catch(()=>{});},[phone,senderId,history.data?.readThrough]);
 useEffect(()=>{bottom.current?.scrollIntoView({block:'nearest'});},[phone,history.data?.messages.at(-1)?.id]);
 const current=chats.data?.chats.find(c=>c.id===phone);
 const list=(chats.data?.chats || []).filter(c=>filter==='all' || filter==='unread'&&c.unreadCount>0 || c.origin===filter);
 const merged=Array.from(new Map([...older,...(history.data?.messages || [])].map(m=>[m.id,m])).values()).sort((a,b)=>Date.parse(a.at)-Date.parse(b.at)||a.id.localeCompare(b.id));
 const loadOlder=async()=>{
  if(!phone || loadingOlder)return;const selected=phone,selectedThread=threadKey;
  const before=cursor || (history.data?.before&&history.data?.beforeId?{before:history.data.before,beforeId:history.data.beforeId}:null);if(!before)return;
  setLoadingOlder(true);setOldError('');try{
   const page=await request<History>(`/api/automation/meta/inbox/messages?senderId=${senderId}&phone=${selected}&before=${encodeURIComponent(before.before)}&beforeId=${encodeURIComponent(before.beforeId)}`);
   if(selectedRef.current===selectedThread){setOlder(old=>[...page.messages,...old]);setCursor(page.hasMore&&page.before&&page.beforeId?{before:page.before,beforeId:page.beforeId}:{before:'',beforeId:''});}
  }catch(e){if(selectedRef.current===selectedThread)setOldError((e as Error).message);}finally{setLoadingOlder(false);}
 };
 return <div className="space-y-3">
  <div className="flex flex-wrap items-center justify-between gap-2"><div><h2 className="font-bold text-zinc-800">Messages WhatsApp</h2><p className="text-xs text-zinc-500">Commandes du site et conversations directes sur vos numéros officiels.</p></div><button type="button" aria-label="Actualiser la messagerie" onClick={refresh} className="rounded-lg border bg-white p-2"><RefreshCw className={`h-4 w-4 ${chats.isFetching?'animate-spin':''}`}/></button></div>
  {!!numberList?.numbers.length&&<label className="block text-sm font-medium">Boîte de réception<select aria-label="Numéro de la boîte WhatsApp" value={senderId} onChange={e=>{setSelectedId(e.target.value);setPhone(null);}} className="ml-3 rounded-lg border bg-white p-2">{numberList.numbers.map(n=><option key={n.phoneNumberId} value={n.phoneNumberId}>{n.displayPhone||n.phoneNumberId}{n.isDefault?' · Par défaut':''}{!n.active?' · Déconnecté':''}</option>)}</select></label>}
  {numberList && !numberList.numbers.length&&<p role="status" className="rounded-xl bg-amber-50 p-3 text-sm text-amber-800"><button type="button" onClick={onConnect} className="font-semibold underline">Connectez un numéro WhatsApp officiel</button> pour recevoir et envoyer des messages.</p>}
  {chats.data && !chats.data.connected&&<p role="status" className="rounded-xl bg-amber-50 p-3 text-sm text-amber-800">Connectez votre numéro dans Connexion WhatsApp pour recevoir les nouveaux messages et répondre. L’historique déjà reçu reste consultable.</p>}
  <div className="grid h-[74vh] min-h-[500px] grid-cols-1 overflow-hidden rounded-2xl border bg-white md:grid-cols-[340px_minmax(0,1fr)]">
   <aside className={`${phone?'hidden md:flex':'flex'} min-h-0 flex-col border-r`}>
    <div className="space-y-3 border-b bg-emerald-50 p-3"><input aria-label="Rechercher un message WhatsApp" placeholder="Nom, téléphone ou commande…" value={search} onChange={e=>setSearch(e.target.value)} className="w-full rounded-xl border bg-white p-2 text-sm"/>
     <div className="flex flex-wrap gap-1">{([['all','Tous'],['unread','Non lus'],['direct','WhatsApp direct'],['order','Commandes site']] as const).map(([value,label])=><button type="button" key={value} aria-pressed={filter===value} onClick={()=>setFilter(value)} className={`rounded-lg px-2 py-1 text-xs font-semibold ${filter===value?'bg-emerald-700 text-white':'bg-white text-emerald-800'}`}>{label}</button>)}</div>
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto">
     {chats.isLoading&&<Loader2 className="m-6 animate-spin"/>}{chats.isError&&<p role="alert" className="p-4 text-sm text-red-600">{chats.error.message}</p>}
     {!chats.isLoading&&!chats.isError&&!list.length&&<p className="p-6 text-center text-sm text-zinc-500">Aucun message dans cette vue. Les discussions apparaissent dès le premier envoi ou message reçu.</p>}
     {list.map(chat=><button type="button" key={chat.id} onClick={()=>setPhone(chat.id)} className={`block w-full border-b p-4 text-left ${chat.id===phone?'bg-emerald-50':'hover:bg-zinc-50'}`}>
      <div className="flex items-center justify-between gap-2"><span className="truncate text-sm font-bold">{chat.name}</span><span className="shrink-0 text-[10px] text-zinc-400">{time(chat.lastAt)}</span></div>
      <div className="my-1 flex items-center gap-2"><span className={`rounded px-1.5 py-0.5 text-[10px] ${chat.origin==='order'?'bg-indigo-50 text-indigo-700':'bg-emerald-100 text-emerald-800'}`}>{chat.origin==='order'?`Commande site · ${chat.orderNumber || '#'+chat.orderId}`:`WhatsApp direct${chat.orderNumber ? ' · '+chat.orderNumber : ''}`}</span>{chat.confirmationError&&<span className="text-[10px] font-semibold text-red-700">Échec de confirmation</span>}{chat.unreadCount>0&&<span className="rounded-full bg-emerald-600 px-2 text-xs text-white">{chat.unreadCount}</span>}</div>
      <p dir="auto" className="truncate text-xs text-zinc-500">{chat.preview}</p><p className="mt-1 text-[10px] text-zinc-400">+{chat.id}</p>
     </button>)}
     {chats.data&&chats.data.chats.length===chats.data.limit&&<p className="p-3 text-xs text-zinc-500">Les 300 discussions les plus récentes sont affichées. Recherchez un nom ou numéro pour retrouver les autres.</p>}
    </div>
   </aside>
   <section className={`${phone?'flex':'hidden md:flex'} min-h-0 min-w-0 flex-col bg-[#f0f2ef]`}>
    {!phone?<div className="m-auto p-8 text-center text-zinc-400"><MessageCircle className="mx-auto mb-3 h-12 w-12"/>Sélectionnez une discussion pour lire et répondre.</div>:<>
     <header className="flex items-center gap-3 border-b bg-white p-4"><button type="button" aria-label="Retour aux messages" onClick={()=>setPhone(null)} className="md:hidden"><ArrowLeft className="h-5 w-5"/></button><div className="min-w-0 flex-1"><p className="truncate font-bold">{current?.name || '+'+phone}</p><p className="text-xs text-zinc-500">+{phone}{current?.orderId?` · ${current.orderSource || 'Commande'} · ${current.orderNumber || '#'+current.orderId}`:' · WhatsApp direct'}</p></div></header>
     {current?.confirmationError&&<p role="status" className="bg-red-50 px-4 py-2 text-sm text-red-700">{current.confirmationError}</p>}
     {current?.manualPaused&&<p className="bg-amber-50 px-4 py-2 text-xs text-amber-800">Les réponses automatiques sont en pause après votre intervention.</p>}
     <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
      {(cursor?!!cursor.before:history.data?.hasMore)&&<button type="button" onClick={loadOlder} disabled={loadingOlder} className="mx-auto block rounded-lg bg-white px-3 py-2 text-xs">{loadingOlder?'Chargement…':'Messages précédents'}</button>}
      {oldError&&<p role="alert" className="text-sm text-red-600">{oldError}</p>}{history.isLoading&&<Loader2 className="mx-auto animate-spin"/>}{history.isError&&<p role="alert" className="text-sm text-red-600">{history.error.message}</p>}
      {merged.map(message=><div key={message.id} className={`flex ${message.outgoing?'justify-end':'justify-start'}`}><div className={`max-w-[88%] rounded-2xl px-4 py-3 shadow-sm sm:max-w-[78%] ${message.outgoing?'bg-[#d9fdd3]':'bg-white'}`}>
       {message.role==='agent'&&<p className="mb-1 text-[10px] font-bold text-emerald-800">Vous</p>}
       {message.mediaUrl&&<div className="mb-2">{message.type==='audio'?<audio controls preload="none" src={message.mediaUrl} className="max-w-full"/>:['image','sticker'].includes(message.type)?<a href={message.mediaUrl} target="_blank" rel="noreferrer"><img src={message.mediaUrl} alt="Image WhatsApp" loading="lazy" className="max-h-64 rounded-lg"/></a>:message.type==='video'?<video controls preload="none" src={message.mediaUrl} className="max-h-64 rounded-lg"/>:<a href={message.mediaUrl} target="_blank" rel="noreferrer" className="text-sm underline">Ouvrir le document</a>}</div>}
       {(!message.mediaUrl||!/^\[[^\]]+\]$/.test(message.text))&&<p dir="auto" className="whitespace-pre-wrap break-words text-sm">{message.text}</p>}
       <p className="mt-1 text-right text-[10px] text-zinc-500">{time(message.at)} {message.outgoing&&(message.status==='failed'?`Échec${message.errorCode?' · '+message.errorCode:''}`:message.status==='uncertain'?'Envoi à vérifier':message.status==='sending'?'En cours…':message.status==='read'?'Lu ✓✓':message.status==='delivered'?'Livré ✓✓':'Envoyé ✓')}</p>
      </div></div>)}<div ref={bottom}/>
     </div>
     {history.data&&!history.data.windowOpen&&<p className="bg-amber-50 px-4 py-2 text-xs text-amber-800">La fenêtre de réponse de 24 h est fermée. Attendez un nouveau message du client ou utilisez un modèle approuvé.</p>}
     {send.isError&&<p role="alert" className="bg-red-50 px-4 py-2 text-sm text-red-700">{send.error.message}</p>}
     <form className="flex items-end gap-2 border-t bg-white p-3" onSubmit={e=>{e.preventDefault();if(draft.trim()&&!send.isPending)send.mutate({phone,senderId,message:draft,requestId:key.current});}}>
      <textarea aria-label="Réponse WhatsApp" placeholder="Répondre au client… (pause IA de 10 min)" value={draft} onChange={e=>{setDraft(e.target.value);key.current=crypto.randomUUID();send.reset();}} maxLength={4096} rows={2} disabled={!chats.data?.connected||!history.data?.windowOpen||send.isPending} className="min-w-0 flex-1 resize-none rounded-xl border p-3 text-sm disabled:opacity-50"/>
      <button type="submit" aria-label="Envoyer la réponse WhatsApp" disabled={!draft.trim()||send.isPending||!chats.data?.connected||!history.data?.windowOpen} className="rounded-xl bg-emerald-700 p-3 text-white disabled:opacity-50">{send.isPending?<Loader2 className="h-5 w-5 animate-spin"/>:<Send className="h-5 w-5"/>}</button>
     </form>
    </>}
   </section>
  </div>
  <p className="text-xs text-zinc-500">« Commandes site » indique une commande associée à la discussion. Les messages sont affichés depuis leur réception par TajerGrow ; Meta ne fournit pas l’ancien historique du téléphone.</p>
 </div>;
}
