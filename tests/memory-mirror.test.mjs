import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fixture } from './supabase-fixture.mjs';

const owner='20000000-0000-4000-8000-000000000001';
const other='20000000-0000-4000-8000-000000000002';
const newcomer='20000000-0000-4000-8000-000000000003';
let f, db;
const as=async(uid,role='authenticated')=>{
  await db.exec(`reset role; set role ${role}`);
  await db.query("select set_config('request.jwt.claim.sub',$1,false)",[uid]);
};
const val=async(sql,args=[]) => (await db.query(sql,args)).rows[0].v;
const mirror=()=>val('select public.get_memory_mirror() v');
const update=(revision,change)=>val('select public.update_memory_mirror($1,$2) v',[revision,JSON.stringify(change)]);
const titles=pin=>val('select public.get_memory_vault_titles($1) v',[pin]);
const hot=()=>val('select public.get_hot_memory() v');
const apply=(rev,source,patch)=>val('select public.apply_memory($1,$2,$3) v',[rev,source,JSON.stringify(patch)]);
const message=()=>val("insert into public.messages(role,content) values('user','synthetic') returning id v");

before(async()=>{
  f=await fixture(); db=f.db;
  await db.exec('reset role');
  await db.query('insert into auth.users values ($1),($2)',[other,newcomer]);
  for (const [uid,pin] of [[owner,null],[other,'2468']]) {
    await as(uid);
    await val("select public.complete_onboarding('QA','Mared','male','mared_classic','#6366F1','ar','dark',$1) v",[pin]);
  }
  await as(owner);
  const {revision}=await hot();
  await apply(revision,await message(),{bio_summary:'Builds tools',life_pace:'calm',preferences:['Quiet mornings','Walks'],core_traits:{focus:'Deep work',style:'Direct'},open_loops:[{topic:'Ship beta',context:'Friday'},{topic:'Bring books'}],blind_spots:[{area:'private unrelated'}]});
  await db.exec('reset role');
  await db.query("insert into public.secrets_vault(user_id,title,content,tags) values($1,'Owner title','Owner content',array['Owner tag']),($2,'Other title','Other content',array['Other tag'])",[owner,other]);
  await db.query("insert into public.open_loops(user_id,topic,status) values($1,'Historical','resolved'),($2,'Other loop','open')",[owner,other]);
  // Apply explicitly on baselines whose fixture does not yet load this migration.
  if (!await val("select to_regprocedure('public.get_memory_mirror()') is not null v")) {
    await db.exec(await readFile(new URL('../supabase/migrations/007_memory_mirror.sql',import.meta.url),'utf8'));
  }
});
after(async()=>await f?.close());

test('owner projection shows real facts, active loop IDs and only the vault count',async()=>{
  await as(owner);
  const state=await mirror();
  assert.deepEqual(Object.keys(state).sort(),['bio_summary','core_traits','life_pace','open_loops','preferences','revision','vault_count'].sort());
  assert.equal(state.revision,(await hot()).revision);
  assert.equal(state.bio_summary,'Builds tools');
  assert.equal(state.life_pace,'calm');
  assert.deepEqual(state.core_traits,{focus:'Deep work',style:'Direct'});
  assert.deepEqual(state.preferences,[{position:1,value:'Quiet mornings'},{position:2,value:'Walks'}]);
  assert.deepEqual(new Set(state.open_loops.map(loop=>loop.topic)),new Set(['Ship beta','Bring books']));
  assert.deepEqual(Object.keys(state.open_loops[0]).sort(),['context','id','topic']);
  assert.equal(state.open_loops.find(loop=>loop.topic==='Ship beta').context,'Friday');
  assert.equal(state.vault_count,1);
  assert.doesNotMatch(JSON.stringify(state),/Owner title|Owner content|Owner tag|Other|Historical|private unrelated/);
  await as(other);
  const otherState=await mirror();
  assert.equal(otherState.revision,null);
  assert.equal(otherState.bio_summary,'');
  assert.deepEqual(otherState.preferences,[]);
  assert.deepEqual(otherState.open_loops.map(x=>x.topic),['Other loop']);
  await db.exec('reset role');
  assert.equal(await val('select count(*)::int v from mared_private.memory_state where user_id=$1',[other]),0);
});

test('manual changes are narrow, preserve unrelated fields and fence a queued extractor',async()=>{
  await as(owner);
  const initial=await mirror(), source=await message();
  assert.equal(await update(initial.revision,{kind:'trait',key:'focus',expected:'Deep work',value:'  Even focus  '}),'applied');
  const edited=await mirror();
  assert.notEqual(edited.revision,initial.revision);
  assert.equal(await apply(initial.revision,source,{core_traits:{focus:'Stale extraction'}}),'stale');
  assert.equal(await update(initial.revision,{kind:'trait',key:'style',expected:'Direct',value:null}),'stale');
  assert.equal(await update(edited.revision,{kind:'trait',key:'style',expected:'not Direct',value:null}),'stale');
  assert.equal((await mirror()).revision,edited.revision);
  assert.equal(await update(edited.revision,{kind:'trait',key:'style',expected:'Direct',value:null}),'applied');
  assert.deepEqual((await mirror()).core_traits,{focus:'Even focus'});
  assert.equal(await update((await mirror()).revision,{kind:'preference',position:1,expected:'Quiet mornings',value:'walks'}),'duplicate');
  assert.equal(await update((await mirror()).revision,{kind:'preference',position:2,expected:'Walks',value:'Swims'}),'applied');
  assert.equal(await update((await mirror()).revision,{kind:'preference',position:1,expected:'Quiet mornings',value:null}),'applied');
  assert.deepEqual((await mirror()).preferences,[{position:1,value:'Swims'}]);
  assert.equal(await update((await mirror()).revision,{kind:'bio',expected:'Builds tools',value:'Writes code'}),'applied');
  assert.equal(await update((await mirror()).revision,{kind:'pace',expected:'calm',value:'fast'}),'applied');
  assert.equal(await update((await mirror()).revision,{kind:'bio',expected:'Writes code',value:null}),'applied');
  const later=await mirror();
  assert.equal(later.bio_summary,'');
  assert.equal(later.life_pace,'fast');
  assert.equal(later.vault_count,1);
  assert.deepEqual((await hot()).blind_spots,[{area:'private unrelated',priority:1}]);
});

test('loop changes require an active loop belonging to the caller',async()=>{
  await as(other);
  const foreign=(await mirror()).open_loops[0].id;
  await as(owner);
  const before=await mirror(), ship=before.open_loops.find(x=>x.topic==='Ship beta'), books=before.open_loops.find(x=>x.topic==='Bring books');
  assert.equal(await update(before.revision,{kind:'loop',id:foreign,action:'delete'}),'missing');
  assert.equal((await mirror()).revision,before.revision);
  assert.equal(await update(before.revision,{kind:'loop',id:ship.id,action:'resolve'}),'applied');
  assert.equal(await update((await mirror()).revision,{kind:'loop',id:ship.id,action:'delete'}),'missing');
  assert.equal(await update((await mirror()).revision,{kind:'loop',id:books.id,action:'delete'}),'applied');
  assert.deepEqual((await mirror()).open_loops,[]);
  await db.exec('reset role');
  assert.equal(await val('select status v from public.open_loops where id=$1',[ship.id]),'resolved');
  assert.equal(await val('select count(*)::int v from public.open_loops where id=$1',[books.id]),0);
  assert.equal(await val('select status v from public.open_loops where id=$1',[foreign]),'open');
});

test('vault title RPC verifies the current PIN and shares its attempt budget without sending content',async()=>{
  await as(owner);
  assert.deepEqual(await titles(null),{status:'ok',titles:['Owner title']});
  await as(other);
  assert.deepEqual(await titles(null),{status:'pin_required'});
  assert.deepEqual(await titles('2468'),{status:'ok',titles:['Other title']});
  for(let attempt=0;attempt<4;attempt++) assert.deepEqual(await titles('0000'),{status:'invalid'});
  assert.equal(await val("select public.verify_privacy_pin('0000') v"),'invalid');
  assert.deepEqual(await titles('2468'),{status:'blocked'});
  assert.equal((await mirror()).vault_count,1);
  await db.exec('reset role');
  await db.query("update mared_private.privacy_locks set blocked_until=now()-interval '1 minute' where user_id=$1",[other]);
  await as(other);
  assert.deepEqual(await titles('2468'),{status:'ok',titles:['Other title']});
});

test('all mirror RPCs fail closed for anonymous or non-onboarded callers and reject malformed changes',async()=>{
  const change={kind:'bio',expected:'',value:'bye'};
  for(const [uid,role,code] of [['','anon','42501'],['','authenticated','28000'],[newcomer,'authenticated','28000']]) {
    await as(uid,role);
    await assert.rejects(mirror(),{code});
    await assert.rejects(titles(null),{code});
    await assert.rejects(update(null,change),{code});
  }
  await as(owner);
  const {revision}=await mirror();
  for(const bad of [{...change,user_id:other},{kind:'trait',key:'constructor',expected:'x',value:null},{kind:'bio',expected:''},{kind:'bio',expected:'',value:'x'.repeat(601)},{kind:'preference',position:0,expected:'x',value:null},{kind:'pace',expected:'fast',value:'relaxed'}]) {
    await assert.rejects(update(revision,bad),{code:'22023'});
  }
  assert.equal((await mirror()).revision,revision);
});

test('legacy projections are bounded while counts and unrelated rows stay intact',async()=>{
  await db.exec('reset role');
  await db.query("update public.identity_profile set bio_summary=repeat('x',1200),core_traits=(select jsonb_object_agg('key_'||i,repeat('t',150)) from generate_series(1,10)i) where user_id=$1",[owner]);
  await db.query("update mared_private.memory_state set preferences=array(select repeat('p',150)||i from generate_series(1,10)i) where user_id=$1",[owner]);
  await db.query("insert into public.open_loops(user_id,topic,context) select $1,repeat('o',150)||i,repeat('c',300) from generate_series(1,22)i",[owner]);
  await db.query("insert into public.secrets_vault(user_id,title,content) select $1,repeat('v',150)||i,'content stays private' from generate_series(1,22)i",[owner]);
  await as(owner);
  const view=await mirror();
  assert.equal(view.bio_summary.length,600);
  assert.equal(Object.keys(view.core_traits).length,8);
  assert.ok(Object.values(view.core_traits).every(x=>x.length===120));
  assert.equal(view.preferences.length,8);
  assert.ok(view.preferences.every(x=>x.value.length===120));
  assert.equal(view.open_loops.length,20);
  assert.ok(view.open_loops.every(x=>x.topic.length===120&&x.context.length===280));
  assert.equal(view.vault_count,23);
  const reveal=await titles(null);
  assert.equal(reveal.titles.length,20);
  assert.ok(reveal.titles.every(x=>x.length<=120));
  assert.doesNotMatch(JSON.stringify(reveal),/content stays private/);
  await db.exec('reset role');
  assert.equal(await val('select length(bio_summary) v from public.identity_profile where user_id=$1',[owner]),1200);
  assert.equal(await val("select count(*)::int v from public.open_loops where user_id=$1 and status='open'",[owner]),22);
});

test('a first legitimate edit creates an epoch without altering other account data',async()=>{
  await as(newcomer);
  await val("select public.complete_onboarding('QA','Mared','male','mared_classic','#6366F1','ar','light',null) v");
  assert.equal((await mirror()).revision,null);
  assert.equal(await update(null,{kind:'pace',expected:'balanced',value:'balanced'}),'unchanged');
  assert.equal((await mirror()).revision,null);
  assert.equal(await update(null,{kind:'pace',expected:'balanced',value:'calm'}),'applied');
  assert.match((await mirror()).revision,/^[0-9a-f-]{36}$/);
  assert.equal((await mirror()).life_pace,'calm');
  await as(other);
  assert.equal((await mirror()).life_pace,'balanced');
});
