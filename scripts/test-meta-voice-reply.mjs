import {currentMetaSender,withMetaSender,withoutMetaSender} from '../server/meta-sender-context.ts';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
import vm from 'node:vm';
const source=await readFile(new URL('../server/meta-voice-reply.ts',import.meta.url),'utf8');
const clean=stripTypeScriptTypes(source.replace(/^import .*;\n/gm,''),{mode:'transform'}).replace(/^export /gm,'');
const core=await readFile(new URL('../server/meta-whatsapp-core.ts',import.meta.url),'utf8');
const metaAiAllowed=vm.runInNewContext(stripTypeScriptTypes(core.slice(core.indexOf('export function metaAiAllowed')).replace('export ',''),{mode:'transform'})+';metaAiAllowed');
async function fixture(){
 const wav=Buffer.alloc(64);wav.write('RIFF');wav.write('WAVE',8);
 const ogg=Buffer.alloc(64);ogg.write('OggS');ogg.write('OpusHead',28);
 const settings={enabled:1,openrouterApiKey:'own-store-key'},connection={store_id:37,active:true,is_default:true,voice_replies:true,phone_number_id:'111111',token_cipher:'own-meta'};
 const calls=[],sent=[],deleted=[],logs=[];let manual=false,window=true,httpStatus=200,badAudio=false,sendAccepted=true,providerHook=()=>{};
 const context={metaAiAllowed,Buffer,Response,AbortSignal,FormData,Blob,URL,Date,
  storage:{getAiSettings:async store=>{assert.equal(store,37);return settings;},createAiLog:async log=>logs.push(log)},
  pool:{query:async(sql,args)=>{assert.equal(args[0],37);assert.equal(args[1],'212632595440');return {rows:[{is_manual:manual?1:0}]};}},
  decrypt:v=>{assert.equal(v,'own-meta');return 'own-meta-token';},metaPhone:p=>p.replace(/\D/g,''),
  getMetaConnection:async store=>{assert.equal(store,37);return connection;},metaInboxPaused:async()=>false,metaWindowOpen:async()=>window,
  sendMetaMessage:async(store,phone,payload,outcome)=>{sent.push({store,phone,payload});if(!sendAccepted)outcome.uncertain=true;return sendAccepted;},
  metaGraph:async(token,endpoint,options)=>{assert.equal(token,'own-meta-token');assert.equal(endpoint,'111111/media');assert.equal(options.form.get('file').type,'audio/ogg');calls.push({upload:true});return {id:'999999'};},
  fetch:async(url,options)=>{calls.push({url,options});providerHook();return new Response(badAudio?'not audio':wav,{status:httpStatus});},
  promisify:()=>async(command,args)=>{assert.equal(command,'ffmpeg');assert.ok(args.includes('libopus'));assert.ok(args.includes('1'));},execFile(){},
  mkdtemp:async()=>'/tmp/private-voice-test',writeFile:async()=>{},readFile:async()=>ogg,rm:async path=>deleted.push(path),tmpdir:()=>'/tmp',path:await import('node:path'),console:{warn:(...args)=>logs.push(args)},
 };
 const api=vm.runInNewContext(clean+';({createVoiceAudio,sendMetaVoiceReply})',context);
 return {api,settings,connection,calls,sent,deleted,logs,setManual:v=>manual=v,setWindow:v=>window=v,setStatus:v=>httpStatus=v,setBadAudio:v=>badAudio=v,setAccepted:v=>sendAccepted=v,setHook:v=>providerHook=v};
}
test('generated replies use the own key, convert WAV to mono Opus, upload and send a native voice note once',async()=>{
 const f=await fixture();assert.equal(await f.api.sendMetaVoiceReply(37,'+212632595440','مرحبا، التوصيل لكازا.'),true);
 const request=f.calls.find(c=>c.url);assert.equal(request.url,'https://openrouter.ai/api/v1/audio/speech');assert.equal(request.options.headers.Authorization,'Bearer own-store-key');
 const payload=JSON.parse(request.options.body);assert.equal(payload.model,'google/gemini-2.5-flash-tts');assert.equal(payload.response_format,'wav');assert.equal(payload.voice,'Aoede');assert.equal(payload.input,'مرحبا، التوصيل لكازا.');assert.match(payload.instructions,/ar-MA/);
 assert.equal(f.sent.length,1);assert.equal(f.sent[0].store,37);assert.equal(f.sent[0].payload.audio.voice,true);assert.equal(f.sent[0].payload.audio.id,'999999');assert.equal(f.deleted.length,1);
});
test('disabled mode, manual takeover, closed service window, missing key and disabled AI do not call TTS',async()=>{
 for(const mode of ['off','manual','window','key','ai']){const f=await fixture();if(mode==='off')f.connection.voice_replies=false;if(mode==='manual')f.setManual(true);if(mode==='window')f.setWindow(false);if(mode==='key')f.settings.openrouterApiKey='';if(mode==='ai')f.settings.enabled=0;
 assert.equal(await f.api.sendMetaVoiceReply(37,'212632595440','مرحبا'),false);assert.equal(f.calls.length,0);assert.equal(f.sent.length,0);}
});
test('a toggle-off, disconnect or manual takeover while generating cancels the voice upload',async()=>{
 for(const mode of ['off','disconnected','manual']){const f=await fixture();f.setHook(()=>{if(mode==='off')f.connection.voice_replies=false;if(mode==='disconnected')f.connection.active=false;if(mode==='manual')f.setManual(true);});
 assert.equal(await f.api.sendMetaVoiceReply(37,'212632595440','مرحبا'),false);assert.equal(f.calls.length,1);assert.equal(f.sent.length,0);assert.equal(f.deleted.length,1);}
});
test('provider and invalid-format failures send no message and do not leak credentials',async()=>{
 for(const mode of ['provider','format']){const f=await fixture();if(mode==='provider')f.setStatus(403);else f.setBadAudio(true);
 assert.equal(await f.api.sendMetaVoiceReply(37,'212632595440','مرحبا'),false);assert.equal(f.sent.length,0);assert.equal(f.calls.length,1);assert.doesNotMatch(JSON.stringify(f.logs),/own-store-key|own-meta-token|212632595440/);}
});
test('uncertain voice sends are never retried or replaced by an extra text message',async()=>{
 const f=await fixture();f.setAccepted(false);const outcome={};assert.equal(await f.api.sendMetaVoiceReply(37,'212632595440','مرحبا',outcome),false);assert.equal(outcome.uncertain,true);assert.equal(f.sent.length,1);assert.equal(f.calls.filter(c=>c.upload).length,1);
});
test('audio response eligibility stays attached to the original voice turn, not future typed messages',async()=>{
 const incoming=await readFile(new URL('../server/meta-incoming-audio.ts',import.meta.url),'utf8');
 assert.match(incoming,/return \{consumed:false,body:pending.body,voiceReply:true\}/);
 const routes=await readFile(new URL('../server/meta-whatsapp-routes.ts',import.meta.url),'utf8');
 assert.match(routes,/handleIncomingMessage\(job.store_id,job.phone,job.body,audioResult.voiceReply===true,job.referral_text/);
 assert.match(routes,/voice-replies',requireAuth,requireAdmin,sameOrigin/);
});


test('the real send queue speaks only flagged replies and leaves subsequent text and notifications text-only',async()=>{
 const agent=await readFile(new URL('../server/ai-agent.ts',import.meta.url),'utf8');
 const queueSource=agent.slice(agent.indexOf('const VOICE_DARIJA_STYLE ='),agent.indexOf('/* ── Data helpers'));
 const sent=[],voices=[];
 const api=vm.runInNewContext(stripTypeScriptTypes(queueSource,{mode:'transform'}).replace(/^export /gm,'')+';({queueWhatsApp})',{
  currentMetaSender,withMetaSender,withoutMetaSender,getMetaConnection:async()=>null,storeCanAutoConfirm:async()=>true,sendWhatsAppMessage:async(phone,text,store)=>{sent.push({phone,text,store});return true;},sendMetaVoiceReply:async(...args)=>{voices.push(args);return true;},setTimeout,console,
 });
 await api.queueWhatsApp(37,'212632595440','جواب على الصوت',true);await new Promise(setImmediate);
 await api.queueWhatsApp(37,'212632595440','جواب على الكتابة');await new Promise(setImmediate);
 await api.queueWhatsApp(99,'212600000000','إشعار طلب جديد');await new Promise(setImmediate);
 assert.equal(sent.length,2);assert.equal(voices.length,1);assert.deepEqual(sent.map(s=>s.text),['جواب على الكتابة','إشعار طلب جديد']);assert.equal(voices[0][0],37);assert.equal(voices[0][2],'جواب على الصوت');
});


test('voice delivery uses audio alone and falls back to text only after a definite failure',async()=>{
 const agent=await readFile(new URL('../server/ai-agent.ts',import.meta.url),'utf8');
 const queueSource=agent.slice(agent.indexOf('const VOICE_DARIJA_STYLE ='),agent.indexOf('/* ── Data helpers'));
 for(const mode of ['success','failed','uncertain','blocked','text']){
  const events=[];
  const api=vm.runInNewContext(stripTypeScriptTypes(queueSource,{mode:'transform'}).replace(/^export /gm,'')+';({deliverWhatsAppReply})',{
   sendMetaVoiceReply:async(store,phone,text,outcome)=>{events.push('audio');if(mode==='uncertain')outcome.uncertain=true;if(mode==='blocked')outcome.suppressTextFallback=true;return mode==='success';},
   sendWhatsAppMessage:async()=>{events.push('text');return true;},console,
  });
  const result=await api.deliverWhatsAppReply(37,'212632595440','واخا، شنو بغيتي تعرف؟',mode!=='text');
  assert.deepEqual(events,mode==='success'?['audio']:mode==='failed'?['audio','text']:mode==='text'?['text']:['audio']);
  assert.equal(result,!['uncertain','blocked'].includes(mode));
 }
});

test('a guard stopping audio also suppresses text fallback after takeover, disconnect or window closure',async()=>{
 for(const mode of ['manual','window','ai','numberOff','numberOffDuringTts','offDuringTts','disconnectDuringTts']){
  const f=await fixture(),outcome={};
  if(mode==='manual')f.setManual(true);if(mode==='window')f.setWindow(false);if(mode==='ai')f.settings.enabled=0;
  if(mode==='numberOff')f.connection.ai_enabled=false;
  if(mode==='numberOffDuringTts')f.setHook(()=>{f.connection.ai_enabled=false;});
  if(mode==='offDuringTts')f.setHook(()=>{f.connection.voice_replies=false;});
  if(mode==='disconnectDuringTts')f.setHook(()=>{f.connection.active=false;});
  assert.equal(await f.api.sendMetaVoiceReply(37,'212632595440','مرحبا',outcome),false);
  assert.equal(outcome.suppressTextFallback,true);assert.equal(f.sent.length,0);
 }
});
