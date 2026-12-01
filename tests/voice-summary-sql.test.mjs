import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fixture,demoAccount} from './supabase-fixture.mjs';

const owner='20000000-0000-4000-8000-000000000001';
const other='20000000-0000-4000-8000-000000000002';
const scratch=process.env.LOCALAPPDATA?join(process.env.LOCALAPPDATA,'hermes','cache','scratch'):process.cwd();
const onboard="select public.complete_onboarding('QA','Nour','female','nour_echo','#10B981','en','dark',null)";
const card={version:1,title:'Workshop follow-up',bullets:['The venue was discussed.','A reminder was requested.'],durationMs:125000};
const args=(callId,userText,messageId=randomUUID())=>({p_id:randomUUID(),p_content:userText,p_call_id:callId,p_message_id:messageId});

async function harness(f) {
  const {access_token:token}=await (await fetch(`${f.url}/auth/v1/token?grant_type=password`,{method:'POST',headers:{apikey:f.apiKey},body:JSON.stringify(demoAccount)})).json();
  return async (name,body,service=false)=>{
    const response=await fetch(`${f.url}/rest/v1/rpc/${name}`,{method:'POST',headers:{apikey:service?f.serviceKey:f.apiKey,Authorization:`Bearer ${token}`},body:JSON.stringify(body)});
    const value=await response.json();
    assert.equal(response.status,200,JSON.stringify(value));
    return value;
  };
}

function queries(f) {
  const q=async (sql,values=[]) => (await f.db.query(sql,values)).rows[0]?.value;
  const as=async uid=>{await f.db.exec('set role authenticated');await q("select set_config('request.jwt.claim.sub',$1,false) value",[uid]);};
  const begin=({p_id,p_content,p_call_id,p_message_id})=>q('select public.begin_voice_chat($1,$2,$3,$4) value',[p_id,p_content,p_call_id,p_message_id]);
  const finish=(id,text)=>q("select public.finish_voice_chat($1,$2,case when $2::text is null then null else 'copilot' end) value",[id,text]);
  const prepare=id=>q('select public.prepare_voice_summary($1) value',[id]);
  const commit=async (id,capture,steps=[],uid=owner,payload=card)=>{
    await f.db.exec('set role service_role');
    try {return await q('select public.commit_voice_summary($1,$2,$3,$4,$5) value',[uid,id,capture,JSON.stringify(payload),JSON.stringify(steps)]);}
    finally {await f.db.exec('set role authenticated');}
  };
  const exchange=async (id,user,text)=>{const body=args(id,user);const start=await begin(body);assert.equal(start.status,'ok');const reply=await finish(body.p_id,text);assert.equal(reply.content,text);return {body,reply};};
  return {q,as,begin,finish,prepare,commit,exchange};
}

test('voice summary is owner-scoped, atomically idempotent and uses only explicit task evidence',async()=>{
  const f=await fixture();
  try {
    const {q,as,begin,finish,prepare,commit,exchange}=queries(f);
    await f.db.exec('reset role');
    assert.equal(await q("select to_regprocedure('public.begin_voice_chat(uuid,text,uuid,uuid)') is not null value"),true,'voice migration should be installed by the fixture');
    await f.db.query('insert into auth.users(id) values($1)',[other]);
    for (const id of [other,owner]) {await as(id);await f.db.exec(onboard);}
    assert.equal(await q("select has_function_privilege('authenticated','public.commit_voice_summary(uuid,uuid,uuid,jsonb,jsonb)','execute') value"),false);
    assert.equal(await q("select has_function_privilege('anon','public.prepare_voice_summary(uuid)','execute') value"),false);
    await assert.rejects(()=>q('select * from mared_private.voice_calls'),{code:'42501'});
    const call=randomUUID(),different=randomUUID();
    const dangling=args(call,'The hangup interrupted this thought.');
    assert.equal((await begin(dangling)).status,'ok');
    assert.equal(await finish(dangling.p_id,null),null);
    const first=await exchange(call,'I will send the workshop agenda by Friday.','We agreed on the venue.');
    assert.deepEqual(await prepare(call),{status:'insufficient'});
    const retransmit={...first.body,p_id:randomUUID()};
    const repeated=await begin(retransmit);
    assert.equal(repeated.status,'completed');assert.equal(repeated.reply.id,first.reply.id);
    assert.equal((await begin({...retransmit,p_call_id:different})).status,'nothing_to_retry');
    await exchange(call,'[Private vault request]','[Private vault reply]');
    await exchange(call,'Who won the final?','[Live search reply — shown in this session]');
    await exchange(different,'Text for another call.','Unrelated reply.');
    const second=await exchange(call,'Maybe the assistant can order snacks.','I could order supplies.');
    const source=await prepare(call);
    assert.equal(source.status,'ready');
    assert.equal(source.language,'en');
    assert.deepEqual(source.exchanges,[{id:first.body.p_message_id,user:first.body.p_content,assistant:first.reply.content},{id:second.body.p_message_id,user:second.body.p_content,assistant:second.reply.content}]);
    assert.equal((await begin(args(call,'A new turn.'))).status,'nothing_to_retry');
    await as(other);
    assert.deepEqual(await prepare(call),{status:'insufficient'});
    assert.equal((await commit(call,source.capture,[],other)).status,'stale');
    await as(owner);
    assert.equal((await commit(call,source.capture,[],owner,{...card,bullets:['Not enough']})).status,'invalid');
    const saved=await commit(call,source.capture,[first.body.p_message_id,second.body.p_message_id,randomUUID()]);
    assert.equal(saved.status,'saved');assert.equal(saved.message.mood_tag,'call_summary');
    assert.deepEqual(JSON.parse(saved.message.content),card);
    assert.deepEqual(await commit(call,source.capture),{status:'existing',message:saved.message});
    assert.deepEqual(await prepare(call),{status:'existing',message:saved.message});
    await f.db.exec('reset role');
    assert.deepEqual(await q('select jsonb_agg(topic) value from public.open_loops'),['send the workshop agenda by Friday']);
    await as(owner);
    await q('delete from public.messages where id=$1 returning id value',[saved.message.id]);
    assert.deepEqual(await prepare(call),{status:'insufficient'});
    assert.equal((await commit(call,source.capture)).status,'stale');
  } finally {await f.close();}
});

test('late summary writes cannot cross source edits, source deletions or wipe',async()=>{
  const f=await fixture();
  try {
    await f.db.exec(onboard);
    const {q,prepare,commit,exchange}=queries(f), call=randomUUID();
    const first=await exchange(call,'I will send the agenda.','We agreed on the venue.');
    const second=await exchange(call,'Keep the invite short.','Yes, draft it as one paragraph.');
    const source=await prepare(call);
    await q('update public.messages set content=$1 where id=$2 returning id value',['Replacement',second.reply.id]);
    assert.equal((await commit(call,source.capture)).status,'stale');
    await q('delete from public.messages where id=$1 returning id value',[first.body.p_message_id]);
    assert.equal((await commit(call,source.capture)).status,'stale');
    await q('select public.wipe_user_memory() value');
    assert.equal((await commit(call,source.capture)).status,'stale');
    await exchange(call,first.body.p_content,first.reply.content);
    await exchange(call,second.body.p_content,second.reply.content);
    assert.equal((await commit(call,source.capture)).status,'stale');
    assert.equal((await prepare(call)).status,'ready');
  } finally {await f.close();}
});

test('the local fixture upgrades a synthetic old snapshot and restores call receipts across restart',async()=>{
  const dir=await mkdtemp(join(scratch,'mared-voice-'));
  const jsonPath=join(dir,'local-db.json');
  let f;
  try {
    f=await fixture({jsonPath});
    await f.db.exec(onboard);
    const rpc=await harness(f), call=randomUUID();
    const existing=args(randomUUID(),'Existing regular message');
    await rpc('begin_chat',{p_id:existing.p_id,p_mode:'message',p_content:existing.p_content,p_message_id:existing.p_message_id});
    await rpc('finish_chat',{p_id:existing.p_id,p_content:'Regular reply',p_mood:'anchor'});
    await f.close();f=undefined;
    const old=JSON.parse(await readFile(jsonPath,'utf8'));
    delete old.tables['mared_private.voice_calls'];delete old.tables['mared_private.voice_call_exchanges'];
    await writeFile(jsonPath,JSON.stringify(old));
    f=await fixture({jsonPath});
    const upgraded=JSON.parse(await readFile(jsonPath,'utf8'));
    for (const key of Object.keys(old.tables)) assert.deepEqual(upgraded.tables[key],old.tables[key]);
    assert.deepEqual(upgraded.tables['mared_private.voice_calls'],[]);
    const after=await harness(f);
    for (const text of ['Review the agenda.','The lobby is available.']) {
      const body=args(call,text);
      assert.equal((await after('begin_voice_chat',body)).status,'ok');
      await after('finish_voice_chat',{p_id:body.p_id,p_content:'Sounds good.',p_mood:'copilot'});
    }
    const source=await after('prepare_voice_summary',{p_call_id:call});
    const commitArgs={p_user_id:owner,p_call_id:call,p_capture:source.capture,p_card:card,p_next_step_ids:[]};
    const saved=await after('commit_voice_summary',commitArgs,true);
    assert.equal(saved.status,'saved');
    const disk=JSON.parse(await readFile(jsonPath,'utf8'));
    assert.equal(disk.tables['mared_private.voice_call_exchanges'].length,2);
    assert.ok(disk.tables['public.messages'].some(m=>m.id===saved.message.id));
    await f.close();f=await fixture({jsonPath});
    const restarted=await harness(f);
    assert.deepEqual(await restarted('prepare_voice_summary',{p_call_id:call}),{status:'existing',message:saved.message});
    assert.deepEqual(await restarted('commit_voice_summary',commitArgs,true),{status:'existing',message:saved.message});
  } finally {await f?.close();await rm(dir,{recursive:true,force:true});}
});
