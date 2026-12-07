import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
const source = await readFile('server/whatsapp-service.ts','utf8');
const clean = stripTypeScriptTypes(source.split('\n').filter(l=>!l.startsWith('import ')).join('\n'),{mode:'transform'}).replaceAll('export ','');
test('product media is forwarded to Meta with the authenticated store',async()=>{
 const requests=[];
 const api=vm.runInNewContext(clean+'\n({sendWhatsAppFile})',{
  sendMetaFile:async(...args)=>{requests.push(args);return true;},
 });
 assert.equal(await api.sendWhatsAppFile('0661112233','/uploads/whatsapp/91/file.mp4','video.mp4','caption',91),true);
 assert.deepEqual(requests[0].slice(0,5),[91,'0661112233','/uploads/whatsapp/91/file.mp4','video.mp4','caption']);
});

test('requested media failures cannot create an assistant image log',async()=>{
 const agent=await readFile('server/ai-agent.ts','utf8');
 const start=agent.indexOf('    if (intent === "image" && conv.orderId)');
 const end=agent.indexOf('    if (intent === "confirm"',start);
 const block=stripTypeScriptTypes('(async()=>{'+agent.slice(start,end)+'})()',{mode:'transform'});
 for(const intent of ['image','video','audio']) for(const success of [false,true]) {
  const logs=[];
  await vm.runInNewContext(block,{
   intent,conv:{id:1,orderId:1},storeId:91,customerPhone:'test',
   getOrderContext:async()=>({productImageUrls:['image'],productVideoUrls:['video'],productAudioUrls:['audio']}),
   sendWhatsAppImage:async()=>success,sendWhatsAppFile:async()=>success,
   storage:{createAiLog:async v=>logs.push(v)},broadcastToStore(){},Date,
  });
  assert.equal(logs.length,1);assert.equal(logs[0].role,success?'assistant':'system');
 }
});
