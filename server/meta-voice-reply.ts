import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {storage} from './storage';
import {pool} from './db';
import {decrypt} from './crypto';
import {metaAiAllowed,metaGraph,metaPhone} from './meta-whatsapp-core';
import {getMetaConnection,metaInboxPaused,metaWindowOpen,sendMetaMessage,type MetaOutcome} from './meta-whatsapp-service';

const run=promisify(execFile);
const MAX_BYTES=8*1024*1024;
export const VOICE_TEST_TEXT='السلام عليكم، معاك المساعدة ديال المتجر. إلا صيفطتي لينا فوكال، نجاوبوك بفوكال حتى حنا. شنو بغيتي تعرف على الطلب ديالك؟';

/** Synthesis reads the validated reply verbatim; it cannot decide or change orders. */
export async function createVoiceAudio(text:string,key:string):Promise<Buffer> {
 const spoken=text.replace(/https?:\/\/\S+/g,'').replace(/[*_`#]/g,'').trim();
 if(!key.trim() || !spoken || spoken.length>1500)throw Error('voice_configuration');
 const response=await fetch('https://openrouter.ai/api/v1/audio/speech',{
  method:'POST',headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json','HTTP-Referer':'https://tajergrow.com','X-Title':'TajerGrow'},
  body:JSON.stringify({model:'google/gemini-2.5-flash-tts',voice:'Aoede',response_format:'wav',input:spoken,
   instructions:'Read only the supplied text as a relaxed voice note spoken by an adult Moroccan woman from Casablanca. Dialect: Moroccan Darija (ar-MA). هضري بدارجة مغربية يومية، بحال شي فوكال قصير فواتساب. قولي واش، دابا، ديالك، جوج، درهم بالنطق المغربي الطبيعي. النبرة هانية، السرعة متوسطة، والوقفات قصار. Avoid formal Arabic vowels and endings or Levantine and Gulf pronunciation. Follow the local cadence even in short replies. Keep the supplied words, names, numbers, prices and addresses exactly, and read any French brand names naturally. No narrator tone, added greetings, repetition, or instructions read aloud.' }),
  signal:AbortSignal.timeout(45000),
 });
 if(!response.ok)throw Error(`voice_provider_${response.status}`);
 if(!response.body || Number(response.headers.get('content-length') || 0)>MAX_BYTES)throw Error('voice_size');
 const reader=response.body.getReader(),chunks:Uint8Array[]=[];let size=0;
 try {for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>MAX_BYTES)throw Error('voice_size');chunks.push(value);}}
 catch(error){await reader.cancel().catch(()=>{});throw error;}
 const wav=Buffer.concat(chunks);
 if(wav.length<44 || wav.subarray(0,4).toString()!=='RIFF' || wav.subarray(8,12).toString()!=='WAVE')throw Error('voice_format');
 const dir=await mkdtemp(path.join(tmpdir(),'tajergrow-reply-'));
 try {
  const input=path.join(dir,'reply.wav'),output=path.join(dir,'reply.ogg');
  await writeFile(input,wav,{mode:0o600});
  await run('ffmpeg',['-nostdin','-hide_banner','-loglevel','error','-protocol_whitelist','file,pipe','-i',input,'-vn','-ac','1','-ar','48000','-c:a','libopus','-b:a','32k','-application','voip','-threads','1',output],{timeout:20000,maxBuffer:65536});
  const ogg=await readFile(output);
  if(ogg.length<32 || ogg.length>MAX_BYTES || ogg.subarray(0,4).toString()!=='OggS' || !ogg.includes(Buffer.from('OpusHead')))throw Error('voice_encoding');
  return ogg;
 }finally{await rm(dir,{recursive:true,force:true});}
}

type VoiceOutcome = MetaOutcome & {suppressTextFallback?:boolean};
/** Called only for an audio-origin turn (or the explicit owner test).
 * Never retry a send; stop text fallback after a takeover or ambiguous send. */
export async function sendMetaVoiceReply(storeId:number,phone:string,text:string,outcome:VoiceOutcome={}):Promise<boolean> {
 let stage='voice_configuration';
 try {
  const recipient=metaPhone(phone),c=await getMetaConnection(storeId);
  const settings=await storage.getAiSettings(storeId);
  if(!c?.active || (!outcome.manual && !metaAiAllowed(c)) || !settings?.enabled || !await metaWindowOpen(storeId,recipient)){outcome.suppressTextFallback=true;return false;}
  if(!c.voice_replies || !settings.openrouterApiKey?.trim())return false;
  const manual=async()=>await metaInboxPaused(storeId,recipient) || !!(await pool.query(`SELECT is_manual FROM ai_conversations WHERE store_id=$1
    AND regexp_replace(regexp_replace(customer_phone,'[^0-9]','','g'),'^0','212')=$2
    AND meta_phone_number_id=$3 AND status IN ('active','manual','confirmed') ORDER BY id DESC LIMIT 1`,[storeId,recipient,c.phone_number_id])).rows[0]?.is_manual;
  if(!outcome.manual && await manual()){outcome.suppressTextFallback=true;return false;}
  stage='voice_synthesis';
  const bytes=await createVoiceAudio(text,settings.openrouterApiKey.trim());
  // Honour a disconnect, sender change, toggle-off or manual takeover during TTS.
  const current=await getMetaConnection(storeId);
  if(!current?.active || (!outcome.manual && !metaAiAllowed(current)) || !current.voice_replies || current.phone_number_id!==c.phone_number_id || !(await storage.getAiSettings(storeId))?.enabled || (!outcome.manual && await manual()) || !await metaWindowOpen(storeId,recipient)){outcome.suppressTextFallback=true;return false;}
  stage='voice_upload';
  const form=new FormData();form.set('messaging_product','whatsapp');form.set('type','audio/ogg');
  form.set('file',new Blob([new Uint8Array(bytes)],{type:'audio/ogg'}),'reply.ogg');
  const upload=await metaGraph(decrypt(current.token_cipher),`${current.phone_number_id}/media`,{method:'POST',form});
  if(!/^\d{5,25}$/.test(String(upload?.id || '')))throw Error('voice_upload');
  stage='voice_send';
  const accepted=await sendMetaMessage(storeId,recipient,{type:'audio',audio:{id:String(upload.id),voice:true}},outcome);
  if(accepted)await storage.createAiLog({storeId,customerPhone:recipient,role:'system',message:'[Réponse vocale envoyée] Aucun doublon écrit envoyé au client.'}).catch(()=>{});
  return accepted;
 }catch(error){
  // Keep credentials, provider bodies, media data and customer details out of logs.
  const code=error instanceof Error && /^voice_(?:provider_\d{3}|configuration|size|format|encoding|upload)$/.test(error.message)?error.message:stage;
  console.warn('[META-VOICE-FAILED]',JSON.stringify({storeId,stage,code}));
  outcome.error='Le vocal n’a pas pu être envoyé.';
  return false;
 }
}
