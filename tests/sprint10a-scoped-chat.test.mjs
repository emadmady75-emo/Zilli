import assert from 'node:assert/strict';
import test from 'node:test';
import {registerHooks} from 'node:module';

const origin='https://zilli.example.test';
const uid='synthetic-owner';
const space='79367edf-4ad3-4395-b83e-cb92de9734fd';
const other='79367edf-4ad3-4395-b83e-cb92de9734fc';
const messageId='79367edf-4ad3-4395-b83e-cb92de9734fe';

test('POST /api/chat chooses an owner-bound Space lease and sends only that timeline and shared identity to the model',async t=>{
  const calls=[],prompts=[],writes=[];
  let active=null,current,tool,duplicate=false;
  const profile={nickname:'Test owner',preferred_language:'en',user_gender:'male',onboarding_completed:true};
  const previous=[{id:'space-history',role:'assistant',content:'FROST project context',space_id:space},{id:'other-history',role:'assistant',content:'OTHER PROJECT EXCLUDED',space_id:other},{id:'main-history',role:'assistant',content:'MAIN ROOM EXCLUDED',space_id:null}];
  const db={
    auth:{getClaims:async()=>({data:{claims:{sub:uid}}})},
    from(table){
      const where={};
      return {select(){return this;},eq(key,value){where[key]=value;return this;},is(key,value){where[key]=value;return this;},order(){return this;},in(key,value){where[key]=value;return this;},abortSignal(){return this;},
        async maybeSingle(){
          if(table==='companion_settings')return {data:{companion_name:'Nour',companion_gender:'female',personality_tuner:{mood:52,honesty:62,replyLength:44},surprise_voice_notes:false}};
          assert.deepEqual({owner:where.user_id,archived:where.is_archived},{owner:uid,archived:false});
          return {data:where.id===space?{title:'Frost plan',goal:'Decide an MVP'}:null};
        },
        limit(){assert.equal(where.user_id,uid);assert.ok(Object.hasOwn(where,'space_id'));if(table==='space_tasks')return {data:[{id:other,space_id:space,title:'BOARD TODO',due_date:null,status:'todo'}],abortSignal(){return this;}};assert.equal(table,'messages');return {data:[current,...previous].filter(row=>row.space_id===where.space_id)};},
      };
    },
    rpc(name,args){
      calls.push({name,args});
      if(name==='begin_scoped_chat'||name==='begin_chat_reply'){
        active=args.p_space_id??null;
        current={id:messageId,role:'user',content:args.p_content,space_id:active,voice_note:args.p_voice_note??false};
        return {data:{status:'ok',message:current}};
      }
      if(name==='get_hot_memory')return {data:{revision:'r1',bio_summary:'SHARED IDENTITY',open_loops:[{topic:'GLOBAL LOOP EXCLUDED'}]}};
      if(name==='list_visual_memories')return {data:[]};
      if(name==='list_spaces')return {data:[{id:space,title:'Frost plan',user_id:uid,is_archived:false}],abortSignal(){return this;}};
      if(name==='list_space_visual_memories')return {data:[{title:'Pinned forecast',summary:'Expected milestones',created_at:'2026-01-01'}],abortSignal(){return this;}};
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
  globalThis[bridge].run=(...args)=>{writes.push(args.slice(1));return {status:'created',alreadyExists:duplicate,space:{id:space,title:'Frost plan'},task:{id:other,title:'review the numbers'}};};
  const mocks={'next/server':'export const after=()=>{};', '@/lib/supabase/server':`export const createSupabase=async()=>globalThis.${bridge}.db;`, '@/lib/session':`export const loadProfile=async()=>({data:globalThis.${bridge}.profile});`,'@/lib/spaces/tasks':`export const executeSpaceAction=(...args)=>globalThis.${bridge}.run(...args); export const spaceActionOptionsForChat=id=>({requestId:id,sourceMessageId:id});`};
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
    const parts=tool?[{functionCall:{id:'a1',name:'create_space_task',args:tool}}]:[{text:'[[MOOD:copilot]]\nLet’s pick one deliverable.'}];tool=undefined;
    return new Response(`data: ${JSON.stringify({candidates:[{content:{parts},finishReason:'STOP'}]})}\n\n`,{headers:{'content-type':'text/event-stream'}});
  });
  const {POST}=await import('../src/app/api/chat/route.ts');
  const send=(spaceId,voiceNote=false,content='Let’s plan the deliverable.')=>POST(new Request(`${origin}/api/chat`,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({mode:'message',content,messageId,spaceId,voiceNote})}));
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
  assert.equal(prompts[0].tools,undefined,'a private board prompt does not attach automatic public search');
  assert.doesNotMatch(scopedPrompt,/MAIN ROOM EXCLUDED|OTHER PROJECT EXCLUDED|GLOBAL LOOP EXCLUDED/);
  const main=await send('main');
  assert.equal(main.status,200);
  assert.match(await main.text(),/event: done/);
  assert.match(JSON.stringify(prompts[1]),/MAIN ROOM EXCLUDED/);
  assert.doesNotMatch(JSON.stringify(prompts[1]),/FROST project context|OTHER PROJECT EXCLUDED|active_space/);
  assert.match(JSON.stringify(prompts[1]),/workspace_snapshot.*BOARD TODO.*Pinned forecast/);
  assert.equal(prompts[1].tools,undefined,'a snapshot must not share an automatic public search round');
  assert.doesNotMatch(scopedPrompt,/workspace_snapshot/);
  assert.match(scopedPrompt,/BOARD TODO/);
  tool={title:'review the numbers'};
  const frames=await (await send(space,true,'Add a task: review the numbers')).text();
  assert.match(frames,/event: space_action/);
  assert.match(frames,/event: done/);
  assert.deepEqual(writes,[[uid,space,{action:'create_task',title:'review the numbers'},{requestId:messageId,sourceMessageId:messageId}]]);
  tool={space_name:'Frost plan',title:'forged task'};
  assert.doesNotMatch(await (await send('main',false,'Add a task in Frost plan: review the numbers')).text(),/event: space_action/);
  assert.equal(writes.length,1);
  tool={space_name:'Frost plan',title:'review the numbers'};
  assert.match(await (await send('main',false,'Add a task in Frost plan: review the numbers')).text(),/event: space_action/);
  assert.equal(writes.at(-1)[1],null);
  tool={title:'Check the weather in Cairo'};
  await (await send(space,false,'Add a task: Check the weather in Cairo')).text();
  assert.equal(writes.at(-1)[2].title,'Check the weather in Cairo');
  duplicate=true;
  tool={title:'review the numbers'};
  const repeated=await (await send(space,false,'Add a task: review the numbers')).text();
  assert.match(repeated,/event: done/);
  assert.doesNotMatch(repeated,/event: space_action/);
  assert.match(JSON.stringify(prompts.at(-1).contents),/"alreadyExists":true/);
  const workspaceRead=await send('main',false,'Show me the latest project tasks and prices on the board');
  assert.match(await workspaceRead.text(),/event: done/);
  const call=prompts.at(-1);
  assert.match(call.systemInstruction.parts[0].text,/<workspace_snapshot>/);
  assert.equal(call.tools,undefined,'a clearly private board read must not become a public search round');
});
