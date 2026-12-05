import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';

const sse=text=>new Response(`data: ${JSON.stringify({candidates:[{content:{parts:[{text} ]},finishReason:'STOP'}]})}\n\n`,{headers:{'content-type':'text/event-stream'}});

test('POST /api/chat isolates the current query and returns Serper source pills in the completed SSE frame',async t=>{
  const calls=[],persisted=[],jobs=[];
  const uid='offline-user',origin='https://zilli.example.com';
  const msg={id:'a71e664a-b7e1-4bc8-9605-6733d8c869ca',role:'user',content:'What is the latest gold price in Cairo?',reply_to_message_id:'ff005a12-18b9-40d8-9c0f-ff82f0079149'};
  const companion={companion_name:'private nickname fixture',companion_gender:'female'};
  const quote={id:msg.reply_to_message_id,content:'private quote fixture',role:'assistant',mood_tag:'copilot'};
  const profile={nickname:'private profile fixture',user_gender:'male',preferred_language:'en',onboarding_completed:true};
  const item={title:'Report',snippet:'Reported price',link:'https://example.com/report',date:'Dec 4, 2026'};
  const db={
    auth:{getClaims:async()=>({data:{claims:{sub:uid}}})},
    from(table){
      return {select(){return this;},eq(){return this;},order(){return this;},
        async maybeSingle(){return {data:table==='companion_settings'?companion:quote};},
        async limit(){return {data:[msg,quote,{id:'past-fixture',content:'private history fixture',role:'user'}]};},
      };
    },
    async rpc(name,args){
      if(name==='begin_chat_reply') return {data:{status:'ok',message:msg}};
      if(name==='get_hot_memory') return {data:{revision:'offline-revision',bio_summary:'private memory fixture'}};
      if(name==='finish_chat') {persisted.push(args.p_content);return {data:{id:'reply-fixture',content:args.p_content}};}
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
    if(payload.tools) return new Response(null,{status:429});
    return sse('[[MOOD:copilot]]\nResult');
  });
  const {POST}=await import('../src/app/api/chat/route.ts');
  const response=await POST(new Request(`${origin}/api/chat`,{method:'POST',headers:{origin,'content-type':'application/json'},
    body:JSON.stringify({mode:'message',content:msg.content,messageId:msg.id,replyToMessageId:msg.reply_to_message_id}),
  }));
  assert.equal(response.status,200);
  const frames=(await response.text()).split('\n\n').filter(Boolean).map(frame=>JSON.parse(frame.split('\ndata: ')[1]));
  assert.deepEqual(calls.map(({host})=>host),['generativelanguage.googleapis.com','google.serper.dev','generativelanguage.googleapis.com']);
  assert.deepEqual(calls[0].payload.contents,[{role:'user',parts:[{text:msg.content}]}]);
  assert.deepEqual(calls[1].payload,{q:msg.content,num:5});
  assert.match(calls[2].payload.systemInstruction.parts[0].text,/CAPABILITY OVERRIDE/);
  assert.match(calls[2].payload.contents[0].parts[0].text,/<live_web_search_results/);
  assert.doesNotMatch(JSON.stringify(calls),/private (?:nickname|profile|history|memory|quote) fixture/);
  assert.equal(frames.at(-1).type,'done');
  assert.equal(frames.at(-1).data.sessionText,'Result');
  assert.deepEqual(frames.at(-1).data.sources,[{title:item.title,url:item.link}]);
  assert.equal(persisted.length,1);
  assert.notEqual(persisted[0],'Result');
  assert.deepEqual(jobs,[]);
});
