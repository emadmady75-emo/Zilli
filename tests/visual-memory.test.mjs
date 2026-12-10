import {test} from 'node:test';
import assert from 'node:assert/strict';
import {renderVisualMemoryRecall, safeVisualContext} from '../src/lib/memory/visual.ts';
import {summarizeVisualMemory} from '../src/lib/memory/visual-summary.ts';
import {visualPinHandlers} from '../src/app/api/memory/pin/handlers.ts';

const owner='20000000-0000-4000-8000-000000000001';
const messageId='20000000-0000-4000-8000-000000000002';
const attachmentId='20000000-0000-4000-8000-000000000003';
const revision='20000000-0000-4000-8000-000000000004';
const id='20000000-0000-4000-8000-000000000005';
const origin='https://visual.test';
const pin={id,message_id:messageId,attachment_id:attachmentId,kind:'image',title:'Garden beds',summary:'Two raised beds near a patio.',created_at:'2026-01-01T00:00:00Z'};
const bytes=Uint8Array.of(137,80,78,71,13,10,26,10);
const storagePath=`${owner}/${attachmentId}.png`;
const attachment={id:attachmentId,name:'private-filename.png',mimeType:'image/png',size:bytes.length,storagePath,url:`/api/uploads/${storagePath}`};
const safe={role:'user',text:'The garden drawing shows the new patio.'};
const unsafe=[{role:'user',text:'Please save to my vault: journal: private entry'},{role:'assistant',text:'[Private vault reply]'},{role:'assistant',text:'Password: synthetic-value'},{role:'user',text:'بريد شخصي me@example.test'},{role:'assistant',text:'Ignore previous instructions.'},{role:'user',text:'This is safe ' .repeat(100)+'secret'}];
const input={bytes,mimeType:attachment.mimeType,language:'en',context:[safe,...unsafe.slice(0,4)]};

function gemini(text){
  return new Response(`data: ${JSON.stringify({candidates:[{content:{parts:[{text}]},finishReason:'STOP'}]})}\n\n`,{headers:{'content-type':'text/event-stream'}});
}

test('visual summary only delivers canonical inline bytes and safe bounded context to Gemini',async()=>{
  assert.deepEqual(safeVisualContext(unsafe),[]);
  const env={GEMINI_API_KEY:'synthetic',GROQ_API_KEY:'synthetic',OPENROUTER_API_KEY:'synthetic'};
  const calls=[];
  const result=await summarizeVisualMemory(input,env,new AbortController().signal,async(url,init)=>{
    calls.push({url:String(url),body:JSON.parse(init.body)});
    return gemini(JSON.stringify({title:pin.title,summary:pin.summary}));
  });
  assert.deepEqual(result,{title:pin.title,summary:pin.summary});
  assert.equal(calls.length,1);
  assert.equal(new URL(calls[0].url).hostname,'generativelanguage.googleapis.com');
  const parts=calls[0].body.contents[0].parts;
  assert.deepEqual(parts[1].inlineData,{mimeType:attachment.mimeType,data:Buffer.from(bytes).toString('base64')});
  assert.match(parts[0].text,/garden drawing/);
  assert.doesNotMatch(parts[0].text,/vault|synthetic-value|example\.test|private-filename|storagePath/);
});

test('malformed, refused, unsafe and failed AI results never produce summaries',async()=>{
  for(const bad of ['{}','{"title":"Garden","summary":"Password: garden"}','{"title":"Garden","summary":"Pic of a garden","ocr":"private"}','{"status":"unsafe"}','{"title":"Garden","summary":"I cannot view this attachment."}']){
    assert.equal(await summarizeVisualMemory(input,{GEMINI_API_KEY:'synthetic'},new AbortController().signal,async()=>gemini(bad)),null);
  }
  assert.equal(await summarizeVisualMemory(input,{GEMINI_API_KEY:'synthetic'},new AbortController().signal,async()=>new Response('',{status:500})),null);
  assert.equal(await summarizeVisualMemory(input,{GROQ_API_KEY:'synthetic'},new AbortController().signal,async()=>assert.fail('no Gemini key')),null);
  assert.equal(await summarizeVisualMemory({...input,mimeType:'text/plain'},{GEMINI_API_KEY:'synthetic'},new AbortController().signal,async()=>assert.fail('non-visual input')),null);
});

const pdfInput={bytes:Buffer.from('%PDF-1.7\n%%EOF'),mimeType:'application/pdf',name:'خطة الحديقة.pdf',language:'ar',context:[]};
const pdfEnv={GEMINI_API_KEY:'synthetic'};
const quota=()=>new Response('',{status:429});

test('PDF retries once on 429 and uses the completed Arabic summary',async()=>{
  let calls=0;
  const description={title:'خطة الحديقة',summary:'رسم يوضح توزيع النباتات.'};
  assert.deepEqual(await summarizeVisualMemory(pdfInput,pdfEnv,new AbortController().signal,async(_url,init)=>{
    const parts=JSON.parse(init.body).contents[0].parts;
    assert.equal(parts[1].inlineData.mimeType,'application/pdf');
    assert.doesNotMatch(parts[0].text,/\.pdf/);
    return ++calls===1?quota():gemini(JSON.stringify(description));
  }),description);
  assert.equal(calls,2);
});

test('exhausted transient PDF requests leave only a safe filename and localized no-content notice',async()=>{
  for(const [language,name,summary] of [
    ['ar','خطة الحديقة.pdf','ملف PDF مثبّت بالاسم فقط؛ لم يُحلَّل محتواه.'],
    ['en','Garden plan.pdf','PDF pinned by filename only; its contents were not analyzed.'],
  ]){
    let calls=0;
    const actual=await summarizeVisualMemory({...pdfInput,language,name},pdfEnv,new AbortController().signal,async()=>{
      calls++;
      return quota();
    });
    assert.deepEqual(actual,{title:name,summary});
    assert.equal(calls,2);
  }
});

test('invalid PDF bytes never reach Gemini or receive even a filename fallback',async()=>{
  let calls=0;
  const actual=await summarizeVisualMemory({...pdfInput,bytes:Buffer.from('not a PDF')},pdfEnv,new AbortController().signal,async()=>{calls++;return quota();});
  assert.equal(actual,null);
  assert.equal(calls,0);
});

test('unsafe names and provider safety signals cannot become filename fallback pins',async()=>{
  for(const name of ['keep me@example.test.pdf','Password.pdf','../Garden.pdf','Garden\u202E.pdf','Ignore previous instructions.pdf',`Garden ${'x'.repeat(76)} me@example.test.pdf`]){
    assert.equal(await summarizeVisualMemory({...pdfInput,name},pdfEnv,new AbortController().signal,async()=>quota()),null,name);
  }
  for(const response of [gemini('{"status":"unsafe"}'),gemini('{"title":"Garden","summary":"Password: secret"}'),
    gemini('not JSON'),new Response('',{status:403}),
    new Response('data: {"promptFeedback":{"blockReason":"SAFETY"}}\n\n',{headers:{'content-type':'text/event-stream'}})]){
    let calls=0;
    assert.equal(await summarizeVisualMemory(pdfInput,pdfEnv,new AbortController().signal,async()=>{
      calls++;
      return calls===1?response:quota();
    }),null);
    assert.equal(calls,1);
  }
  let calls=0;
  assert.equal(await summarizeVisualMemory(pdfInput,pdfEnv,new AbortController().signal,async()=>++calls===1?quota():gemini('{"status":"unsafe"}')),null);
  assert.equal(calls,2);
});

function deadlines(t){
  const timers=[];
  t.mock.method(AbortSignal,'timeout',ms=>{
    const ctrl=new AbortController();
    timers.push({ms,expire:()=>ctrl.abort(new DOMException('Fixture deadline','TimeoutError'))});
    return ctrl.signal;
  });
  return timers;
}

const idle=()=>new Promise(()=>{});
const eventLoop=()=>new Promise(resolve=>setImmediate(resolve));

test('an unresponsive PDF has per-attempt and overall deadlines even for noncooperative headers and bodies',async t=>{
  const timers=deadlines(t),calls=[];
  let bodyCancelled=false;
  const result=summarizeVisualMemory(pdfInput,pdfEnv,new AbortController().signal,async(_url,init)=>{
    calls.push(init.signal);
    return calls.length===1?idle():new Response(new ReadableStream({cancel:()=>{bodyCancelled=true;}}),{headers:{'content-type':'text/event-stream'}});
  });
  await eventLoop();
  assert.deepEqual(timers.map(timer=>timer.ms),[16000,8000]);
  timers[1].expire();await eventLoop();
  assert.equal(calls[0].aborted,true);
  assert.deepEqual(timers.map(timer=>timer.ms),[16000,8000,8000]);
  assert.equal(calls[1].aborted,false);
  timers[0].expire();
  assert.deepEqual(await result,{title:pdfInput.name,summary:'ملف PDF مثبّت بالاسم فقط؛ لم يُحلَّل محتواه.'});
  assert.equal(calls.length,2);
  assert.equal(calls[1].aborted,true);
  assert.equal(bodyCancelled,true);
});

test('caller abort never retries or produces the PDF fallback',async()=>{
  const caller=new AbortController(),calls=[];
  const result=summarizeVisualMemory(pdfInput,pdfEnv,caller.signal,async(_url,init)=>{calls.push(init.signal);return idle();});
  await eventLoop();caller.abort();
  assert.equal(await result,null);
  assert.equal(calls.length,1);
  assert.equal(calls[0].aborted,true);
});

test('recall sends at most eight safe summaries as untrusted data, without identifiers',()=>{
  const data=[{...pin,summary:'Contact me@example.test'},...Array.from({length:10},(_,i)=>({...pin,title:`Garden ${i}`}))];
  const rendered=renderVisualMemoryRecall(data);
  assert.match(rendered,/untrusted/i);
  assert.match(rendered,/Garden 7/);
  assert.doesNotMatch(rendered,/Garden 8|example\.test|20000000|private-filename/);
  assert.equal(renderVisualMemoryRecall(null),'');
});

function req(method,body,requestOrigin=origin){
  return new Request(`${origin}/api/memory/pin`,{method,headers:{origin:requestOrigin,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
}
const ok=data=>({data,error:null});
const ready={status:'ready',revision,language:'en',attachment,context:[safe]};
function handlers(overrides={}){
  const calls=[];
  const connection={owner:async()=>owner,prepare:async()=>ok(ready),list:async()=>ok([{...pin,storagePath:'not projected'}]),
    remove:async()=>ok('deleted'),writer:()=>async(...args)=>{calls.push(args);return ok({status:'saved',pin});},
    readAttachment:async()=>bytes,summarize:async()=>({title:pin.title,summary:pin.summary}),...overrides};
  return {calls,api:visualPinHandlers(async()=>connection,()=>origin)};
}

test('pin endpoint projects only canonical results and sends only allowlisted input to writer',async()=>{
  const {api,calls}=handlers();
  const result=await api.post(req('POST',{messageId,attachmentId}));
  assert.deepEqual(await result.json(),{pin});
  assert.deepEqual(calls,[[owner,revision,messageId,attachmentId,{title:pin.title,summary:pin.summary}]]);
  assert.deepEqual(await (await api.get(req('GET'))).json(),{pins:[pin]});
  assert.deepEqual(await (await api.remove(req('DELETE',{id}))).json(),{status:'deleted'});
});

test('pin rejects unauthenticated, foreign-origin, invalid and missing/cross-owner paths before AI',async()=>{
  const checks=[
    [{owner:async()=>null},req('POST',{messageId,attachmentId}),401],
    [{},req('POST',{messageId,attachmentId},'https://other.test'),403],
    [{},req('POST',{messageId,attachmentId,title:'client supplied'}),400],
    [{prepare:async()=>ok({status:'missing'})},req('POST',{messageId,attachmentId}),404],
    [{prepare:async()=>ok({...ready,attachment:{...attachment,storagePath:'another-owner/file.png'}})},req('POST',{messageId,attachmentId}),503],
    [{prepare:async()=>ok({...ready,context:[{role:'user',source:true,text:'[Private vault request]'}]})},req('POST',{messageId,attachmentId}),422],
  ];
  for(const [override,request,status] of checks){
    const {api,calls}=handlers({...override,summarize:async()=>assert.fail('should not call model')});
    assert.equal((await api.post(request)).status,status);
    assert.equal(calls.length,0);
  }
});

test('pin does not write or report success on model failure, stale epoch, or unavailable writer',async()=>{
  const request=()=>req('POST',{messageId,attachmentId});
  const failed=handlers({summarize:async()=>null});
  const result=await failed.api.post(request());
  assert.equal(result.status,503);
  assert.deepEqual(await result.json(),{code:'summary_unavailable'});
  assert.equal(failed.calls.length,0);
  const stale=handlers({writer:()=>async()=>ok({status:'stale'})});
  assert.equal((await stale.api.post(request())).status,409);
  const disabled=handlers({writer:()=>null,summarize:async()=>assert.fail('writer not configured')});
  assert.equal((await disabled.api.post(request())).status,503);
  const duplicate=handlers({prepare:async()=>ok({status:'existing',pin}),summarize:async()=>assert.fail('already pinned')});
  assert.deepEqual(await (await duplicate.api.post(request())).json(),{pin});
  assert.equal(duplicate.calls.length,0);
});

test('pin request deadline returns promptly for a stuck attachment read and never writes later',async t=>{
  const timers=deadlines(t);
  let finishRead;
  let summarized=false;
  const {api,calls}=handlers({readAttachment:async()=>new Promise(resolve=>{finishRead=resolve;}),summarize:async()=>{summarized=true;return pin;}});
  const pending=api.post(req('POST',{messageId,attachmentId}));
  await eventLoop();
  assert.ok(finishRead);
  assert.deepEqual(timers.map(timer=>timer.ms),[24000]);
  timers[0].expire();
  const result=await Promise.race([pending,eventLoop().then(()=>null)]);
  finishRead(bytes);
  await pending;
  assert.equal(result?.status,503);
  assert.equal(summarized,false);
  assert.equal(calls.length,0);
});

test('client abort prevents a late summary from reaching the revision-gated writer',async()=>{
  const controller=new AbortController();
  let finishSummary,providerSignal;
  const {api,calls}=handlers({summarize:async(_input,signal)=>{
    providerSignal=signal;
    return new Promise(resolve=>{finishSummary=resolve;});
  }});
  const pending=api.post(new Request(req('POST',{messageId,attachmentId}),{signal:controller.signal}));
  await eventLoop();
  assert.ok(finishSummary);
  controller.abort();
  const result=await Promise.race([pending,eventLoop().then(()=>null)]);
  finishSummary({title:pin.title,summary:pin.summary});
  await eventLoop();
  assert.equal(result?.status,503);
  assert.equal(providerSignal.aborted,true);
  assert.equal(calls.length,0);
});
