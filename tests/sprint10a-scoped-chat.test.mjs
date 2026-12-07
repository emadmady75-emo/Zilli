import assert from 'node:assert/strict';
import test from 'node:test';
import {registerHooks} from 'node:module';

const origin='https://zilli.example.test';
const uid='synthetic-owner';
const space='79367edf-4ad3-4395-b83e-cb92de9734fd';
const other='79367edf-4ad3-4395-b83e-cb92de9734fc';
const messageId='79367edf-4ad3-4395-b83e-cb92de9734fe';

test('POST /api/chat chooses an owner-bound Space lease and sends only that timeline and shared identity to the model',async t=>{
  const calls=[],prompts=[];
  let active=null,current;
  const profile={nickname:'Test owner',preferred_language:'en',user_gender:'male',onboarding_completed:true};
  const previous=[{id:'space-history',role:'assistant',content:'FROST project context',space_id:space},{id:'other-history',role:'assistant',content:'OTHER PROJECT EXCLUDED',space_id:other},{id:'main-history',role:'assistant',content:'MAIN ROOM EXCLUDED',space_id:null}];
  const db={
    auth:{getClaims:async()=>({data:{claims:{sub:uid}}})},
    from(table){
      const where={};
      return {select(){return this;},eq(key,value){where[key]=value;return this;},is(key,value){where[key]=value;return this;},order(){return this;},
        async maybeSingle(){
          if(table==='companion_settings')return {data:{companion_name:'Nour',companion_gender:'female',personality_tuner:{mood:52,honesty:62,replyLength:44},surprise_voice_notes:false}};
          assert.deepEqual({owner:where.user_id,archived:where.is_archived},{owner:uid,archived:false});
          return {data:where.id===space?{title:'Frost plan',goal:'Decide an MVP'}:null};
        },
        async limit(){assert.equal(table,'messages');assert.equal(where.user_id,uid);assert.ok(Object.hasOwn(where,'space_id'));return {data:[current,...previous].filter(row=>row.space_id===where.space_id)};},
      };
    },
    async rpc(name,args){
      calls.push({name,args});
      if(name==='begin_scoped_chat'||name==='begin_chat_reply'){
        active=args.p_space_id??null;
        current={id:messageId,role:'user',content:args.p_content,space_id:active,voice_note:args.p_voice_note??false};
        return {data:{status:'ok',message:current}};
      }
      if(name==='get_hot_memory')return {data:{revision:'r1',bio_summary:'SHARED IDENTITY',open_loops:[{topic:'GLOBAL LOOP EXCLUDED'}]}};
      if(name==='list_visual_memories')return {data:[]};
      if(name==='finish_chat')return {data:{id:'reply',content:args.p_content,role:'assistant',space_id:active}};
      assert.fail(`unexpected RPC ${name}`);
    },
  };
  const bridge='__zilliSpacesChatTest';
  globalThis[bridge]={db,profile};
  t.after(()=>delete globalThis[bridge]);
  const env=Object.getOwnPropertyDescriptor(process,'env');
  Object.defineProperty(process,'env',{...env,value:{MARED_APP_URL:origin,GEMINI_API_KEY:'synthetic',SERPER_API_KEY:'synthetic',MEMORY_AI_PROVIDER:'off'}});
  t.after(()=>Object.defineProperty(process,'env',env));
  const mocks={'next/server':'export const after=()=>{};', '@/lib/supabase/server':`export const createSupabase=async()=>globalThis.${bridge}.db;`, '@/lib/session':`export const loadProfile=async()=>({data:globalThis.${bridge}.profile});`};
  const hooks=registerHooks({resolve(specifier,context,next){
    if(Object.hasOwn(mocks,specifier))return {url:'data:text/javascript,'+encodeURIComponent(mocks[specifier]),shortCircuit:true};
    if(specifier.startsWith('@/'))return next(new URL(`../src/${specifier.slice(2)}.ts`,import.meta.url).href,context);
    if(specifier==='./request-body'&&context.parentURL?.endsWith('/src/app/api/chat/route.ts'))return next('./request-body.ts',context);
    return next(specifier,context);
  }});
  t.after(()=>hooks.deregister());
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    assert.equal(new URL(url).hostname,'generativelanguage.googleapis.com');
    prompts.push(JSON.parse(init.body));
    return new Response(`data: ${JSON.stringify({candidates:[{content:{parts:[{text:'[[MOOD:copilot]]\nLet’s pick one deliverable.'}]},finishReason:'STOP'}]})}\n\n`,{headers:{'content-type':'text/event-stream'}});
  });
  const {POST}=await import('../src/app/api/chat/route.ts');
  const send=(spaceId,voiceNote=false)=>POST(new Request(`${origin}/api/chat`,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({mode:'message',content:'Let’s plan the deliverable.',messageId,spaceId,voiceNote})}));
  assert.equal((await send(other)).status,404);
  assert.equal(calls.length,0);
  const scoped=await send(space,true);
  assert.equal(scoped.status,200);
  assert.match(await scoped.text(),/event: done/);
  assert.equal(calls[0].name,'begin_scoped_chat');
  assert.equal(calls[0].args.p_space_id,space);
  assert.equal(calls[0].args.p_voice_note,true);
  const scopedPrompt=JSON.stringify(prompts[0]);
  assert.match(scopedPrompt,/active_space/);
  assert.match(scopedPrompt,/Frost plan/);
  assert.match(scopedPrompt,/FROST project context/);
  assert.match(scopedPrompt,/SHARED IDENTITY/);
  assert.match(scopedPrompt,/web_search/);
  assert.doesNotMatch(scopedPrompt,/MAIN ROOM EXCLUDED|OTHER PROJECT EXCLUDED|GLOBAL LOOP EXCLUDED/);
  const main=await send('main');
  assert.equal(main.status,200);
  assert.match(await main.text(),/event: done/);
  assert.match(JSON.stringify(prompts[1]),/MAIN ROOM EXCLUDED/);
  assert.doesNotMatch(JSON.stringify(prompts[1]),/FROST project context|OTHER PROJECT EXCLUDED|active_space/);
});
