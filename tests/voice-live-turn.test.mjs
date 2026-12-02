import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fixture} from './supabase-fixture.mjs';
import {liveTurnHandler} from '../src/lib/voice/live-turn-handler.ts';

const origin='https://zilli.example.test';
const onboard="select public.complete_onboarding('QA','Nour','female','nour_echo','#10B981','en','dark',null)";
const turn=(callId=randomUUID(),userText='I will send the workshop agenda by Friday.',assistantText='I can help draft it.')=>({callId,turnId:randomUUID(),userText,assistantText});
const request=(body,options={})=>new Request(`${origin}/api/voice/live-turn`,{
  method:'POST',body:JSON.stringify(body),...options,headers:{origin,'content-type':'application/json',...options.headers},
});

function harness(db) {
  const q=async (sql,args=[]) => (await db.query(sql,args)).rows[0]?.value;
  const jobs=[], prompts=[], applications=[];
  const connection={
    begin:({p_id,p_content,p_call_id,p_message_id})=>q('select public.begin_voice_chat($1,$2,$3,$4) value',[p_id,p_content,p_call_id,p_message_id]),
    finish:({p_id,p_content,p_mood})=>q('select public.finish_voice_chat($1,$2,$3) value',[p_id,p_content,p_mood]),
    memory:{
      capture:async()=>({hotMemory:await q('select public.get_hot_memory() value'),language:'en'}),
      model:async({prompt})=>{prompts.push(JSON.parse(prompt));return {preferences:['Mint tea']};},
      apply:async ({p_revision,p_source_message_id,p_patch})=>{
        const outcome=await q('select public.apply_memory($1,$2,$3) value',[p_revision,p_source_message_id,JSON.stringify(p_patch)]);
        applications.push({p_revision,p_source_message_id,outcome});
      },
    },
  };
  const makePost=(connect=async()=>connection)=>liveTurnHandler({connect,env:{MARED_APP_URL:origin},after:job=>jobs.push(job)});
  return {q,jobs,prompts,applications,connection,makePost,post:makePost()};
}

test('stores an owner-bound voice pair exactly once, replays canonical messages, and hands the same call to the summary SQL',async()=>{
  const f=await fixture();
  try {
    await f.db.exec(onboard);
    const {q,post,jobs,prompts,applications}=harness(f.db);
    const first=turn();
    const response=await post(request(first));
    assert.equal(response.status,200);
    assert.equal(response.headers.get('cache-control'),'private, no-store');
    const saved=await response.json();
    assert.equal(saved.replay,false);
    assert.equal(saved.user.id,first.turnId);
    assert.equal(saved.user.role,'user');
    assert.equal(saved.user.mood_tag,'voice_call');
    assert.equal(saved.user.content,first.userText);
    assert.equal(saved.assistant.role,'assistant');
    assert.equal(saved.assistant.mood_tag,'voice_copilot');
    assert.equal(saved.assistant.content,first.assistantText);
    assert.ok(saved.assistant.id);
    assert.equal('user_id' in saved.user || 'user_id' in saved.assistant,false);
    assert.equal(jobs.length,1);
    assert.deepEqual(prompts,[]);
    assert.deepEqual(applications,[]);
    const replay=await post(request(first));
    assert.equal(replay.status,200);
    assert.deepEqual(await replay.json(),{...saved,replay:true});
    assert.equal(jobs.length,1);
    for (const change of [{callId:randomUUID()},{assistantText:'Edited reply'},{userText:'Edited request'}]) {
      assert.equal((await post(request({...first,...change}))).status,409);
    }
    assert.equal(await q('select count(*)::int value from public.messages'),2);
    const prepare=()=>q('select public.prepare_voice_summary($1) value',[first.callId]);
    assert.deepEqual(await prepare(),{status:'insufficient'});
    await jobs.shift()();
    assert.equal(prompts[0].user_text,first.userText);
    assert.equal(prompts[0].assistant_text,first.assistantText);
    assert.equal(prompts[0].preferred_language,'en');
    assert.equal(applications[0].p_source_message_id,first.turnId);
    assert.equal(applications[0].outcome,'applied');
    assert.ok(applications[0].p_revision);
    const second=turn(first.callId,'The invite should fit on one page.','I’ll keep it short.');
    assert.equal((await post(request(second))).status,200);
    const ready=await prepare();
    assert.equal(ready.status,'ready');
    assert.deepEqual(ready.exchanges,[first,second].map(({turnId,userText,assistantText})=>({id:turnId,user:userText,assistant:assistantText})));
    assert.deepEqual(await (await post(request(first))).json(),{...saved,replay:true});
    assert.equal((await post(request(turn(first.callId)))).status,409);
    const other=randomUUID();
    await f.db.exec('reset role');
    await f.db.query('insert into auth.users(id) values($1)',[other]);
    await f.db.exec('set role authenticated');
    await q("select set_config('request.jwt.claim.sub',$1,false) value",[other]);
    await f.db.exec(onboard);
    const unauthorizedReplay=await post(request(first));
    assert.equal(unauthorizedReplay.status,409);
    assert.deepEqual(await unauthorizedReplay.json(),{code:'nothing_to_retry'});
    assert.equal(await q('select count(*)::int value from public.messages'),0);
    assert.deepEqual(await prepare(),{status:'insufficient'});
  } finally {await f.close();}
});

test('fails closed before storage for wrong-origin, invalid, over-limit and private transcripts',async()=>{
  let connections=0;
  const post=liveTurnHandler({env:{MARED_APP_URL:origin},connect:async()=>{connections++;return null;},after:()=>assert.fail('must not schedule')});
  for (const headers of [{origin:'https://other.example.test'},{'sec-fetch-site':'same-site'}]) {
    assert.equal((await post(request(turn(),{headers}))).status,403);
  }
  const cases=[
    {...turn(),unexpected:true}, {...turn(),turnId:'not-a-uuid'}, {...turn(),callId:`${randomUUID()}\n`}, {...turn(),assistantText:' '},
    {...turn(),userText:'bad\0text'}, {...turn(),assistantText:'\ud800'}, {...turn(),assistantText:'ن'.repeat(4001)},
    {...turn(),assistantText:'[Live search reply — shown in this session]'},
  ];
  for (const value of cases) assert.equal((await post(request(value))).status,400);
  assert.equal((await post(request(turn(),{headers:{'content-type':'text/plain'}}))).status,400);
  for (const raw of ['{',Uint8Array.of(0x7b,0xc0,0x7d)]) assert.equal((await post(request(null,{body:raw}))).status,400);
  const large=new ReadableStream({start(controller){for(let index=0;index<8;index++)controller.enqueue(new Uint8Array(8192));controller.close();}});
  assert.equal((await post(request(null,{body:large,duplex:'half'}))).status,413);
  for (const value of [
    turn(undefined,'Can you open my vault?','Protected value.'),
    turn(undefined,'احفظ السر ده، رمز تجريبي','تمام.'),
    turn(undefined,'Please save this secret, example value.','Got it.'),
    turn(undefined,'فكّرني كان إيه اللي في خزنتي؟','محتوى خاص.'),
    turn(undefined,'Sure.','I found it in your vault:\nProtected value.'),
    turn(undefined,'تمام','[رد خاص بالخزنة]'),
  ]) {
    const response=await post(request(value));
    assert.equal(response.status,400);
    assert.deepEqual(await response.json(),{code:'voice_vault'});
  }
  assert.equal(connections,0);
  assert.equal((await post(request(turn()))).status,401);
  assert.equal(connections,1);
});

test('releases aborted or failed SQL leases and recovers through the same stable turn ID',async()=>{
  const f=await fixture();
  try {
    await f.db.exec(onboard);
    const {q,jobs,connection,makePost,post}=harness(f.db);
    const input=turn();
    const abort=new AbortController();
    const interrupted=makePost(async()=>({...connection,begin:async args=>{
      const grant=await connection.begin(args);abort.abort();return grant;
    }}));
    assert.equal((await interrupted(request(input,{signal:abort.signal}))).status,408);
    assert.equal(await q('select count(*)::int value from public.messages'),1);
    assert.equal(jobs.length,0);
    const failed=makePost(async()=>({...connection,finish:async args=>{
      if (args.p_content) throw new Error('Synthetic transport failure before finish');
      return connection.finish(args);
    }}));
    assert.equal((await failed(request(input))).status,503);
    assert.equal(jobs.length,0);
    const retried=await post(request(input));
    assert.equal(retried.status,200);
    assert.equal((await retried.json()).user.id,input.turnId);
    assert.equal(await q('select count(*)::int value from public.messages'),2);
    assert.equal(jobs.length,1);
    // Finish may commit even if its HTTP receipt is lost. Cleanup does not undo it.
    const lost=makePost(async()=>({...connection,finish:async args=>{
      const row=await connection.finish(args);
      if (args.p_content) throw new Error('Synthetic transport failure after finish');
      return row;
    }}));
    const next=turn(input.callId,'Another turn','Reply number two.');
    assert.equal((await lost(request(next))).status,503);
    const replay=await post(request(next));
    assert.equal(replay.status,200);
    assert.equal((await replay.json()).replay,true);
    assert.equal(await q('select count(*)::int value from public.messages'),4);
    assert.equal(jobs.length,1);
  } finally {await f.close();}
});

test('a delayed memory job cannot cross a wipe even if its source UUID is restored',async()=>{
  const f=await fixture();
  try {
    await f.db.exec(onboard);
    const {q,post,jobs,applications}=harness(f.db);
    const input=turn();
    assert.equal((await post(request(input))).status,200);
    const oldRevision=(await q('select public.get_hot_memory() value')).revision;
    await f.db.exec('select public.wipe_user_memory()');
    assert.equal((await post(request(input))).status,200);
    assert.notEqual((await q('select public.get_hot_memory() value')).revision,oldRevision);
    await jobs.shift()();
    assert.deepEqual(applications,[{p_source_message_id:input.turnId,p_revision:oldRevision,outcome:'stale'}]);
    assert.deepEqual((await q('select public.get_hot_memory() value')).preferences,[]);
  } finally {await f.close();}
});
