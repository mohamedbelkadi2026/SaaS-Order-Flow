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
 const pg=new PGlite();await pg.exec('CREATE TABLE stores(id int PRIMARY KEY);CREATE TABLE orders(id int PRIMARY KEY);INSERT INTO stores VALUES(37),(99);CREATE TABLE ai_conversations(id int,store_id int,order_id int,customer_phone text,status text,is_manual int);INSERT INTO ai_conversations VALUES(1,37,501,\'212601687137\',\'active\',0);');await pg.exec(schema.META_WHATSAPP_SCHEMA_SQL);await pg.exec(schema.META_WHATSAPP_SCHEMA_SQL);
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

test('audio is transcribed with the store keys and previewed; text approval releases it exactly once',async()=>{const f=await fixture();try{
 const audio=await f.job('[AUDIO]',true);assert.equal((await f.api.processMetaAudioJob(audio,f.c)).consumed,true);
 assert.equal(f.sent.length,1);assert.match(f.sent[0].payload.text.body,/سمعت فالتسجيل/);assert.match(f.sent[0].payload.text.body,/باقي ما تبدل/);
 assert.equal((await f.pool.query('SELECT state FROM meta_whatsapp_inbox WHERE message_id=$1',[audio.message_id])).rows[0].state,'awaiting_audio_approval');
 assert.equal(f.requests[0].endpoint,'999999?phone_number_id=111111');assert.equal(f.requests[0].token,'store37-meta');
 const provider=f.requests.find(r=>r.url?.includes('openrouter'));assert.equal(provider.options.headers.Authorization,'Bearer store37-or-key');const payload=JSON.parse(provider.options.body);assert.equal(provider.url,'https://openrouter.ai/api/v1/responses');assert.equal(payload.model,'google/gemini-3.1-flash-lite');assert.equal(payload.input[0].content[1].input_audio.format,'wav');assert.equal(payload.store,false);assert.match(payload.instructions,/never guess/);
 assert.equal(f.removed.length,1);
 const approval=await f.job('نعم');const result=await f.api.processMetaAudioJob(approval,f.c);assert.equal(result.body,'بغيت نبدل المدينة لكازا');assert.equal(result.consumed,false);
 const second=await f.job('نعم');assert.equal((await f.api.processMetaAudioJob(second,f.c)).body,undefined);
 assert.equal((await f.pool.query('SELECT status FROM ai_conversations')).rows[0].status,'active','voice module cannot confirm orders itself');
 }finally{await f.pg.close();}});

test('rejection does not cancel the order; written corrections replace the transcript',async()=>{const f=await fixture();try{
 await f.api.processMetaAudioJob(await f.job('[AUDIO]',true),f.c);
 assert.equal((await f.api.processMetaAudioJob(await f.job('لا'),f.c)).consumed,true);
 assert.equal((await f.pool.query('SELECT status FROM ai_conversations')).rows[0].status,'active');
 await f.api.processMetaAudioJob(await f.job('[AUDIO]',true),f.c);
 assert.equal((await f.api.processMetaAudioJob(await f.job('العنوان: الحي المحمدي'),f.c)).consumed,false);
 assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM meta_whatsapp_inbox WHERE state='awaiting_audio_approval'")).rows[0].n,0);
 }finally{await f.pg.close();}});

test('another store/phone, changed conversation, expiry or an earlier text cannot approve a transcript',async()=>{
 for(const mode of ['store','phone','context','expired','earlier']){const f=await fixture();try{
  await f.api.processMetaAudioJob(await f.job('[AUDIO]',true),f.c);
  if(mode==='context')await f.pg.exec('UPDATE ai_conversations SET order_id=502');
  if(mode==='expired')await f.pg.exec("UPDATE meta_whatsapp_inbox SET audio_prompted_at=now()-interval '16 minutes'");
  const approval=await f.job('نعم',false,mode==='store'?99:37,mode==='phone'?'212699999999':'212601687137');
  if(mode==='earlier')approval.created_at=new Date(0);
  const result=await f.api.processMetaAudioJob(approval,{...f.c,store_id:approval.store_id});
  assert.equal(result.body,undefined,mode);if(['context','expired','earlier'].includes(mode))assert.equal(result.consumed,true);
 }finally{await f.pg.close();}}
});

test('long/empty/provider-failed audio never reaches the order pipeline; temporary files are removed',async()=>{
 for(const mode of ['long','empty','provider','send']){const f=await fixture();try{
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
 assert.match(routes,/ON CONFLICT\(message_id\) DO NOTHING/);
 const start=routes.indexOf('     const audio='),end=routes.indexOf('\n    }',start),calls=[];
 const run=(message,c)=>vm.runInNewContext(stripTypeScriptTypes('(async()=>{'+routes.slice(start,end)+'})()'),{message,c,phone:'212601687137',incomingAudio:m=>m.type==='audio'?{id:'999999',mime:'audio/ogg'}:null,pool:{query:async(...args)=>calls.push(args)}});
 await run({id:'wamid.one',type:'audio'},{store_id:37});assert.deepEqual(JSON.parse(JSON.stringify(calls[0][1])),['wamid.one',37,'212601687137','999999','audio/ogg']);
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
