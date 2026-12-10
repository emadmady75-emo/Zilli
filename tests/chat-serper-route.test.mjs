import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';

const sse=(...parts)=>new Response(`data: ${JSON.stringify({candidates:[{content:{parts},finishReason:'STOP'}]})}\n\n`,{headers:{'content-type':'text/event-stream'}});

test('POST /api/chat isolates the current query and returns Serper source pills in the completed SSE frame',async t=>{
  const calls=[],persisted=[],jobs=[];
  const uid='offline-user',origin='https://zilli.example.com';
  const msg={id:'a71e664a-b7e1-4bc8-9605-6733d8c869ca',role:'user',content:'سعر الدولار كام؟',reply_to_message_id:'ff005a12-18b9-40d8-9c0f-ff82f0079149'};
  const companion={companion_name:'private nickname fixture',companion_gender:'female'};
  const quote={id:msg.reply_to_message_id,content:'private quote fixture',role:'assistant',mood_tag:'copilot'};
  const profile={nickname:'private profile fixture',user_gender:'male',preferred_language:'ar',onboarding_completed:true};
  const item={title:'Report',snippet:'Reported price',link:'https://example.com/report',date:'Dec 4, 2026'};
  const source={title:item.title,url:item.link};
  const answer='ده سعر الدولار حسب المصدر.';
  const db={
    auth:{getClaims:async()=>({data:{claims:{sub:uid}}})},
    from(table){
      return {select(){return this;},eq(){return this;},is(column,value){assert.equal(column,'space_id');assert.equal(value,null);return this;},order(){return this;},
        async maybeSingle(){return {data:table==='companion_settings'?companion:quote};},
        async limit(){return {data:[msg,...persisted.slice().reverse().map((a,i)=>({id:`prior-${i}`,role:'assistant',content:a.p_content,search_sources:a.p_search_sources})),quote,{id:'past-fixture',content:'my address: private history fixture',role:'user'}]};},
      };
    },
    rpc(name,args){
      if(name==='begin_chat_reply') return {data:{status:'ok',message:msg}};
      if(name==='get_hot_memory') return {data:{revision:'offline-revision',bio_summary:'private memory fixture'}};
      if(name==='finish_chat_note') {persisted.push(args);return {data:{id:'reply-fixture',content:args.p_content,search_sources:args.p_search_sources}};}
      if(name==='list_visual_memories') return {data:[]};
      if(name==='list_spaces') return {data:[],abortSignal(){return this;}};
      if(name==='finish_chat') return {data:{id:'text-reply',content:args.p_content}};
      assert.fail(`unexpected RPC ${name}`);
    },
  };
  const bridge='__zilliOfflineSearchFixture';
  globalThis[bridge]={db,profile,jobs};
  t.after(()=>{delete globalThis[bridge];});
  const env=Object.getOwnPropertyDescriptor(process,'env');
  Object.defineProperty(process,'env',{...env,value:{
    MARED_APP_URL:origin,GEMINI_API_KEY:'offline-gemini',SERPER_API_KEY:'offline-serper',MEMORY_AI_PROVIDER:'off',
  }});
  t.after(()=>Object.defineProperty(process,'env',env));
  const mocks={
    'next/server':`export const after=(job)=>globalThis.${bridge}.jobs.push(job);`,
    '@/lib/supabase/server':`export const createSupabase=async()=>globalThis.${bridge}.db;`,
    '@/lib/session':`export const loadProfile=async()=>({data:globalThis.${bridge}.profile});`,
  };
  const hooks=registerHooks({resolve(specifier,context,next){
    if(Object.hasOwn(mocks,specifier)) return {url:'data:text/javascript,'+encodeURIComponent(mocks[specifier]),shortCircuit:true};
    if(specifier.startsWith('@/')) return next(new URL(`../src/${specifier.slice(2)}.ts`,import.meta.url).href,context);
    if(specifier==='./request-body' && context.parentURL?.endsWith('/src/app/api/chat/route.ts')) return next('./request-body.ts',context);
    return next(specifier,context);
  }});
  t.after(()=>hooks.deregister());
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const host=new URL(url).hostname;
    if(!['generativelanguage.googleapis.com','google.serper.dev'].includes(host)) assert.fail(`unexpected transport ${host}`);
    const payload=JSON.parse(init.body);
    calls.push({host,payload});
    if(host==='google.serper.dev') return Response.json({organic:[item]});
    const declaration=payload.tools?.[0]?.functionDeclarations?.[0];
    assert.equal(declaration?.name,'web_search');
    assert.equal(payload.tools.some(tool=>tool.googleSearch),false);
    const parts=payload.contents.flatMap(entry=>entry.parts);
    if(parts.some(part=>part.functionResponse)) return sse({text:`[[MOOD:copilot]][[VOICE_NOTE]]\n${answer}`});
    if(msg.content==='عاملة إيه؟') return sse({text:'[[MOOD:copilot]]\nتمام'});
    if(msg.content.includes('بنك مصر')) assert.ok(parts.some(part=>part.text===answer));
    return sse({text:'pre-tool text is discarded'},{functionCall:{name:'web_search',args:{query:msg.content.includes('بنك مصر')?'سعر الدولار اليوم في بنك مصر':'سعر الدولار اليوم في مصر'}}});
  });
  const {POST}=await import('../src/app/api/chat/route.ts');
  const send=async()=>{
    const response=await POST(new Request(`${origin}/api/chat`,{method:'POST',headers:{origin,'content-type':'application/json'},
      body:JSON.stringify({mode:'message',content:msg.content,messageId:msg.id,replyToMessageId:msg.reply_to_message_id}),
    }));
    assert.equal(response.status,200);
    const wire=await response.text();
    assert.doesNotMatch(wire,/pre-tool text|VOICE_NOTE|رد بحث مباشر/);
    return wire.split('\n\n').filter(Boolean).map(frame=>JSON.parse(frame.split('\ndata: ')[1])).at(-1);
  };
  for (const [content,q] of [['سعر الدولار كام؟','سعر الدولار اليوم في مصر'],['طيب عايز سعره في بنك مصر بس','سعر الدولار اليوم في بنك مصر']]) {
    msg.content=content;
    calls.length=0;
    const done=await send();
    assert.equal(done.type,'done');
    assert.equal(done.data.content,answer);
    assert.equal(done.data.sessionText,undefined);
    assert.deepEqual(done.data.search_sources,[source]);
    assert.deepEqual(calls.map(({host})=>host),['generativelanguage.googleapis.com','google.serper.dev','generativelanguage.googleapis.com']);
    assert.deepEqual(calls[1].payload,{q,gl:'eg',hl:'ar',num:5});
    assert.match(calls[0].payload.systemInstruction.parts[0].text,/^CAPABILITY OVERRIDE: LIVE WEB SEARCH IS ALWAYS AVAILABLE/);
    assert.doesNotMatch(JSON.stringify(calls),/private (?:nickname|profile|history|memory|quote) fixture/);
    assert.deepEqual(persisted.at(-1).p_search_sources,[source]);
    assert.equal(persisted.at(-1).p_content,answer);
    assert.equal(persisted.at(-1).p_voice_note,false);
  }
  msg.content='عاملة إيه؟';
  calls.length=0;
  assert.equal((await send()).data.content,'تمام');
  assert.equal(calls.length,1);
  assert.equal(calls[0].payload.toolConfig.functionCallingConfig.mode,'AUTO');
  assert.match(calls[0].payload.systemInstruction.parts[0].text,/^CAPABILITY OVERRIDE: LIVE WEB SEARCH IS ALWAYS AVAILABLE/);
  assert.deepEqual(jobs,[]);
});
