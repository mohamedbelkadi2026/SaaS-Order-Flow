import {migrateMetaFixture} from './meta-multi-number-fixture.mjs';
import {currentMetaSender,withMetaSender,withoutMetaSender} from '../server/meta-sender-context.ts';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
import {createHash} from 'node:crypto';
import vm from 'node:vm';
import {PGlite} from '@electric-sql/pglite';
const read=p=>readFile(new URL('../'+p,import.meta.url),'utf8');
const clean=s=>stripTypeScriptTypes(s.replace(/^import .*;\n/gm,''),{mode:'transform'}).replace(/^export /gm,'');
const guards=vm.runInNewContext(clean(await read('server/ai-order-guards.ts'))+';({explicitConfirmation})');
const source=await read('server/meta-incoming-audio.ts');
const schema=await import('data:text/javascript;base64,'+Buffer.from(stripTypeScriptTypes(await read('server/meta-whatsapp-schema.ts'))).toString('base64'));
async function fixture(){
 const pg=new PGlite();await pg.exec('CREATE TABLE stores(id int PRIMARY KEY);CREATE TABLE orders(id int PRIMARY KEY);INSERT INTO stores VALUES(37),(99);CREATE TABLE ai_conversations(id int,store_id int,order_id int,customer_phone text,status text,is_manual int);INSERT INTO ai_conversations VALUES(1,37,501,\'212601687137\',\'active\',0);');await pg.exec(schema.META_WHATSAPP_SCHEMA_SQL);await pg.exec(schema.META_WHATSAPP_SCHEMA_SQL);await migrateMetaFixture(pg);await pg.exec("UPDATE ai_conversations SET meta_phone_number_id='111111';ALTER TABLE meta_whatsapp_inbox ALTER COLUMN phone_number_id SET DEFAULT '111111'");
 const pool={query:async(sql,args)=>{const r=await pg.query(sql,args);return {...r,rowCount:r.affectedRows || r.rows.length};}};
 const requests=[],sent=[],logs=[],removed=[];const audio=Buffer.from('fixture audio');
 const settings={enabled:1,openrouterApiKey:'store37-or-key'};
 const c={store_id:37,phone_number_id:'111111',token_cipher:'store37-meta',active:true};
 let duration=3,transcript='بغيت نبدل المدينة لكازا',providerError=false,sendError=false;
 const context={...guards,pool,storage:{getAiSettings:async id=>{assert.equal(id,37);return settings;},createAiLog:async l=>logs.push(l)},
  decrypt:t=>t,metaPhone:p=>p.replace(/\D/g,'').replace(/^0/,'212'),
  metaGraph:async(token,endpoint)=>{requests.push({token,endpoint});return {id:'999999',url:'https://lookaside.fbsbx.com/whatsapp/media',mime_type:'audio/ogg',file_size:audio.length,sha256:createHash('sha256').update(audio).digest('hex')};},
  sendMetaVoiceReply:async()=>false,
  sendMetaMessage:async(store,phone,payload)=>{sent.push({store,phone,payload});return !sendError;},
  promisify:()=>async(command,args)=>command==='ffprobe'?{stdout:JSON.stringify({format:{duration}})}:{stdout:''},execFile(){},
  mkdtemp:async()=>'/tmp/private-voice-test',writeFile:async()=>{},readFile:async()=>Buffer.from('converted wav'),rm:async p=>removed.push(p),tmpdir:()=>'/tmp',path:await import('node:path'),createHash,
  fetch:async(url,options)=>{requests.push({url:String(url),options});if(String(url).includes('lookaside'))return new Response(audio);return providerError?new Response('',{status:403}):Response.json({status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:transcript}]}]});},
  URL,Buffer,AbortSignal,Response,Date,console:{warn(){}},
 };
 const api=vm.runInNewContext(clean(source)+';({incomingAudio,metaAudioUrl,limitedAudioBytes,transcribeMetaAudio,processMetaAudioJob,geminiTranscript,audioFailure,previewLatestMetaAudio})',context);
 let seq=0;
 const job=async(body='',media=false,store=37,phone='212601687137')=>(await pool.query(`INSERT INTO meta_whatsapp_inbox(message_id,store_id,phone,body,media_id,media_mime) VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,['msg-'+(++seq),store,phone,body,media?'999999':null,media?'audio/ogg':null])).rows[0];
 return {pg,pool,api,c,job,requests,sent,logs,settings,removed,context,setDuration:n=>duration=n,setTranscript:s=>transcript=s,setProviderError:b=>providerError=b,setSendError:b=>sendError=b};
}

test('audio envelope and authenticated download destination are bounded',async()=>{const f=await fixture();try{
 assert.deepEqual(JSON.parse(JSON.stringify(f.api.incomingAudio({type:'audio',audio:{id:'999999',mime_type:'audio/ogg; codecs=opus'}}))),{id:'999999',mime:'audio/ogg'});
 for(const m of [{type:'text'},{type:'audio',audio:{id:'https://bad',mime_type:'audio/ogg'}},{type:'audio',audio:{id:'999999',mime_type:'text/html'}}])assert.equal(f.api.incomingAudio(m),null);
 for(const url of ['http://lookaside.fbsbx.com/x','https://lookaside.fbsbx.com.evil.test/x','https://evil.test/x','https://user:secret@lookaside.fbsbx.com/x','https://lookaside.fbsbx.com:444/x'])assert.throws(()=>f.api.metaAudioUrl(url));
 await assert.rejects(f.api.limitedAudioBytes(new Response(new Uint8Array(8*1024*1024+1))));
 await assert.rejects(f.api.limitedAudioBytes(new Response('')));
 }finally{await f.pg.close();}});

test('clear audio reaches the normal handler immediately with voice origin and no transcript echo',async()=>{const f=await fixture();try{
 f.setTranscript('المدة ديال التوصيل شحال هي؟');
 const audio=await f.job('[AUDIO]',true);const result=await f.api.processMetaAudioJob(audio,f.c);
 assert.equal(result.consumed,false);assert.equal(result.body,'المدة ديال التوصيل شحال هي؟');assert.equal(result.voiceReply,true);
 assert.equal(f.sent.length,0,'the audio decoder must not send a recap or ask for approval');
 const saved=(await f.pool.query('SELECT * FROM meta_whatsapp_inbox WHERE message_id=$1',[audio.message_id])).rows[0];
 assert.equal(saved.body,result.body);assert.notEqual(saved.state,'awaiting_audio_approval');assert.equal(saved.audio_prompted_at,null);
 assert.equal(f.requests[0].endpoint,'999999?phone_number_id=111111');assert.equal(f.requests[0].token,'store37-meta');
 const provider=f.requests.find(r=>r.url?.includes('openrouter'));assert.equal(provider.options.headers.Authorization,'Bearer store37-or-key');
 assert.equal(JSON.parse(provider.options.body).input[0].content[1].input_audio.format,'wav');assert.equal(f.removed.length,1);
 assert.equal((await f.pool.query('SELECT status FROM ai_conversations')).rows[0].status,'active','the recognizer cannot confirm orders itself');
 const written=await f.api.processMetaAudioJob(await f.job('شكرا'),f.c);assert.equal(written.consumed,false);assert.equal(written.voiceReply,undefined,'voice mode must not carry into the next typed turn');
 }finally{await f.pg.close();}});

test('audio changes still pass through the ordinary order workflow; stale reviews are retired',async()=>{const f=await fixture();try{
 const stale=await f.job('old voice',true);await f.pool.query("UPDATE meta_whatsapp_inbox SET state='awaiting_audio_approval' WHERE message_id=$1",[stale.message_id]);
 const current=await f.job('[AUDIO]',true),result=await f.api.processMetaAudioJob(current,f.c);
 assert.equal(result.body,'بغيت نبدل المدينة لكازا');assert.equal(result.consumed,false);assert.equal(result.voiceReply,true);assert.equal(f.sent.length,0);
 assert.equal((await f.pool.query('SELECT state FROM meta_whatsapp_inbox WHERE message_id=$1',[stale.message_id])).rows[0].state,'superseded');
 assert.equal((await f.pool.query('SELECT order_id FROM ai_conversations')).rows[0].order_id,501);
 assert.equal((await f.pool.query('SELECT status FROM ai_conversations')).rows[0].status,'active');
 }finally{await f.pg.close();}});

test('conversation changes during recognition discard the result without customer replies',async()=>{const f=await fixture();try{
 const fetch=f.context.fetch;
 f.context.fetch=async(url,options)=>{const r=await fetch(url,options);if(String(url).includes('openrouter'))await f.pg.exec('UPDATE ai_conversations SET order_id=502');return r;};
 const result=await f.api.processMetaAudioJob(await f.job('[AUDIO]',true),f.c);
 assert.equal(result.consumed,true);assert.equal(result.body,undefined);assert.equal(f.sent.length,0);
 assert.equal((await f.pool.query('SELECT state FROM meta_whatsapp_inbox')).rows[0].state,'paused');
 }finally{await f.pg.close();}});

test('long/empty/provider-failed audio never reaches the order pipeline; temporary files are removed',async()=>{
 for(const mode of ['long','empty','provider']){const f=await fixture();try{
  if(mode==='long')f.setDuration(181);if(mode==='empty')f.setTranscript('');if(mode==='provider')f.setProviderError(true);if(mode==='send')f.setSendError(true);
  const result=await f.api.processMetaAudioJob(await f.job('[AUDIO]',true),f.c);assert.equal(result.consumed,true);
  assert.equal((await f.pool.query('SELECT state FROM meta_whatsapp_inbox')).rows[0].state,'audio_failed');assert.equal(f.removed.length,1);
  f.setSendError(false);
  assert.equal((await f.api.processMetaAudioJob(await f.job('نعم'),f.c)).consumed,true,'a yes after failed recognition must not confirm an order');
 }finally{await f.pg.close();}}
});

test('disabled AI/manual takeover do not incur transcription requests',async()=>{
 for(const manual of [false,true]){const f=await fixture();try{
 if(manual)await f.pg.exec("UPDATE ai_conversations SET is_manual=1,status='manual'");else f.settings.enabled=0;
 await f.api.processMetaAudioJob(await f.job('[AUDIO]',true),f.c);assert.equal(f.requests.length,0);assert.equal(f.sent.length,0);
 }finally{await f.pg.close();}}
});

test('the production webhook durably stores voice metadata only after signature and tenant resolution',async()=>{
 const routes=await read('server/meta-whatsapp-routes.ts');
 assert.ok(routes.indexOf('validMetaSignature(raw')<routes.indexOf('const audio='));
 assert.ok(routes.indexOf('phone_number_id=$1 AND waba_id=$2')<routes.indexOf('const audio='));
 const inbox=await read('server/meta-whatsapp-inbox.ts');
 assert.match(inbox,/ON CONFLICT\(message_id\) DO NOTHING/);
 assert.match(routes,/await recordMetaInboxMessage\(c,message,body,audio,/);

});

test('a different connection cannot use the job store keys or send a preview',async()=>{const f=await fixture();try{
 await assert.rejects(f.api.processMetaAudioJob(await f.job('[AUDIO]',true),{...f.c,store_id:99}));
 assert.equal(f.requests.length,0);assert.equal(f.sent.length,0);
 }finally{await f.pg.close();}});


test('Gemini responses accept assistant text only and reject incomplete, failed and silent audio',async()=>{const f=await fixture();try{
 const reply=text=>({status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text}]}]});
 assert.equal(f.api.geminiTranscript(reply('أنا فكازا، الحي المحمدي')),'أنا فكازا، الحي المحمدي');
 for(const data of [{status:'incomplete',output:reply('yes').output},{status:'failed',error:{message:'secret'}},reply('[NO_SPEECH]'),reply(''),reply('x'.repeat(1501)),{status:'completed',output:[{type:'reasoning',content:[{type:'output_text',text:'must not use reasoning'}]}]}])assert.throws(()=>f.api.geminiTranscript(data));
 const unknown=f.api.audioFailure(new Error('Bearer secret-key https://private-media-url'));
 assert.equal(JSON.stringify(unknown),'{"stage":"preview_or_storage"}');
 f.setProviderError(true);
 await assert.rejects(f.api.transcribeMetaAudio(f.c,'999999','store-key'),e=>{assert.equal(f.api.audioFailure(e).stage,'recognition_request');assert.equal(f.api.audioFailure(e).status,403);return true;});
 }finally{await f.pg.close();}});


test('the audio preview diagnoses the latest own voice without sending or consuming it',async()=>{const f=await fixture();try{
 const audio=await f.job('[AUDIO]',true);
 const before=(await f.pool.query('SELECT state FROM meta_whatsapp_inbox')).rows[0].state;
 const result=await f.api.previewLatestMetaAudio(37,f.c);
 assert.equal(result.transcript,'بغيت نبدل المدينة لكازا');assert.equal(result.model,'google/gemini-3.1-flash-lite');
 assert.equal(f.sent.length,0);assert.equal(f.logs.length,0);
 assert.equal((await f.pool.query('SELECT state FROM meta_whatsapp_inbox')).rows[0].state,before);
 await assert.rejects(f.api.previewLatestMetaAudio(99,f.c));
 await assert.rejects(f.api.previewLatestMetaAudio(99,{...f.c,store_id:99}),e=>{assert.equal(f.api.audioFailure(e).stage,'no_recent_audio');return true;});
 await f.pg.exec("UPDATE meta_whatsapp_inbox SET created_at=now()-interval '25 hours'");
 await assert.rejects(f.api.previewLatestMetaAudio(37,f.c),e=>{assert.equal(f.api.audioFailure(e).stage,'no_recent_audio');return true;});
 }finally{await f.pg.close();}});

test('provider and local diagnostics never include key, media URLs or raw error text',async()=>{const f=await fixture();try{
 f.context.metaGraph=async()=>{throw Object.assign(new Error('secret-token https://private.example/audio'),{code:'ENOENT'});};
 await assert.rejects(f.api.transcribeMetaAudio(f.c,'999999','secret-store-key'),e=>{
  const diagnostic=JSON.stringify(f.api.audioFailure(e));assert.match(diagnostic,/media_metadata/);assert.match(diagnostic,/ENOENT/);assert.doesNotMatch(diagnostic,/secret|private/);return true;
 });
 }finally{await f.pg.close();}});

 test('unrecognized private audio stays visible without sending a bot reply',async()=>{const f=await fixture();try{
 await f.pg.exec('DELETE FROM ai_conversations');f.setProviderError(true);
 const result=await f.api.processMetaAudioJob(await f.job('[AUDIO]',true),f.c);
 assert.equal(result.consumed,true);assert.equal(f.sent.length,0);
 assert.equal((await f.pool.query('SELECT state FROM meta_whatsapp_inbox')).rows[0].state,'audio_failed');
 }finally{await f.pg.close();}});
