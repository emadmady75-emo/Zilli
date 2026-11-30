import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fixture } from './supabase-fixture.mjs';

const owner='20000000-0000-4000-8000-000000000001';
const other='20000000-0000-4000-8000-000000000002';
let db, f;
const as = async (uid, role='authenticated') => {
  await db.exec(`reset role; set role ${role};`);
  await db.query("select set_config('request.jwt.claim.sub',$1,false)",[uid]);
};
const value=async(sql,args=[]) => (await db.query(sql,args)).rows[0].v;
const onboard=() => value("select public.complete_onboarding('QA','Mared','male','mared_classic','#6366F1','ar','dark',null) v");
const hot=() => value('select public.get_hot_memory() v');
const apply=(rev,source,patch) => value('select public.apply_memory($1,$2,$3) v',[rev,source,JSON.stringify(patch)]);
const message=()=>value("insert into public.messages(role,content) values('user','synthetic') returning id v");
const begin=(id)=>value("select public.begin_chat($1,'message','[Vault request]') v",[id]);
const save=(rev,turn,title,content)=>value('select public.vault_save($1,$2,$3,$4) v',[rev,turn,title,content]);
const recall=(rev,turn,query)=>value('select public.vault_recall($1,$2,$3) v',[rev,turn,query]);

before(async()=>{
  f=await fixture(); db=f.db;
  await db.exec('reset role');
  await db.query('insert into auth.users values ($1)',[other]);
  await as(owner); await onboard();
  await as(other); await onboard();
});
after(async()=>await f?.close());

test('hot memory uses an owner epoch and applies strict incremental patches once per source',async()=>{
  await as(owner);
  const initial=await hot();
  assert.match(initial.revision,/^[0-9a-f-]{36}$/);
  assert.equal((await hot()).revision,initial.revision);
  const source=await message();
  await assert.rejects(apply(initial.revision,source,{bio_summary:'not persisted',secret:'no'}),{code:'22023'});
  await assert.rejects(apply(initial.revision,source,{core_traits:{focus:1}}),{code:'22023'});
  await assert.rejects(apply(initial.revision,source,{open_loops:[{topic:' '.repeat(1000)+'x'}]}),{code:'22023'});
  assert.equal((await hot()).bio_summary,'');
  assert.equal(await apply(initial.revision,source,{bio_summary:'  Builds\t tools  ',preferences:[' Quiet mornings '],core_traits:{focus:' Deep work '},open_loops:[{topic:' Ship beta ',context:' Friday '}],blind_spots:[{area:'Too many meetings',priority:4}]}),'applied');
  assert.equal(await apply(initial.revision,source,{bio_summary:'must not replace'}),'duplicate');
  assert.equal(await apply(initial.revision,await message(),{preferences:['quiet mornings','Walks'],core_traits:{style:'Direct'},open_loops:[{topic:'SHIP BETA',status:'resolved'}]}),'applied');
  const memory=await hot();
  assert.equal(memory.bio_summary,'Builds tools');
  assert.deepEqual(memory.preferences,['Quiet mornings','Walks']);
  assert.deepEqual(memory.core_traits,{focus:'Deep work',style:'Direct'});
  assert.deepEqual(memory.open_loops,[]);
  assert.deepEqual(memory.blind_spots,[{area:'Too many meetings',priority:4}]);
  await as(other);
  const otherMemory=await hot();
  assert.notEqual(otherMemory.revision,initial.revision);
  assert.equal(otherMemory.bio_summary,'');
  assert.equal(await apply(initial.revision,source,{bio_summary:'cross owner'}),'stale');
  assert.equal(await apply(otherMemory.revision,source,{bio_summary:'cross owner'}),'invalid_source');
  await as('', 'anon');
  await assert.rejects(hot(),{code:'42501'});
  await as(owner);
  await assert.rejects(db.query("insert into public.open_loops(topic) values ('bypass')"),{code:'42501'});
});

test('hot memory bounds legacy fields and ranks five active loops and two unresolved blind spots',async()=>{
  await as(owner); await value('select public.wipe_user_memory() v'); await hot();
  await db.exec('reset role');
  await db.query("update public.identity_profile set bio_summary=repeat('x',1800),core_traits=jsonb_build_object('nested',jsonb_build_object('x',1),'focus',repeat('a',900)) where user_id=$1",[owner]);
  await db.query("insert into public.open_loops(user_id,topic,context,follow_up_at) select $1,'loop '||i,repeat('v',900),now()+i*interval '1 day' from generate_series(1,9) i",[owner]);
  await db.query("insert into public.blind_spots(user_id,area,priority) select $1,'area '||i,i from generate_series(1,5) i",[owner]);
  await db.query("update mared_private.memory_state set preferences=array(select repeat('p',200)||i from generate_series(1,10) i) where user_id=$1",[owner]);
  await as(owner);
  const memory=await hot();
  assert.equal(memory.bio_summary.length,600);
  assert.deepEqual(Object.keys(memory.core_traits),['focus']);
  assert.equal(memory.core_traits.focus.length,120);
  assert.equal(memory.preferences.length,8);
  assert.equal(memory.preferences[0].length,120);
  assert.deepEqual(memory.open_loops.map(x=>x.topic),['loop 1','loop 2','loop 3','loop 4','loop 5']);
  assert.equal(memory.open_loops[0].context.length,280);
  assert.deepEqual(memory.blind_spots.map(x=>x.priority),[5,4]);
});

test('targeted vault respects revision, lease, ambiguity and owner boundaries across wipe',async()=>{
  await as(owner); await value('select public.wipe_user_memory() v');
  const {revision}=await hot();
  const turn=randomUUID();
  assert.equal((await begin(turn)).status,'ok');
  const source=await message();
  assert.equal((await save(revision,randomUUID(),'Synthetic Title','one')).status,'stale_turn');
  const saved=await save(revision,turn,' Synthetic   Title ','line 1\nline 2');
  assert.equal(saved.status,'saved');
  assert.match(saved.key,/^[0-9a-f-]{36}$/);
  assert.equal((await save(revision,turn,'synthetic title','no overwrite')).status,'exists');
  assert.deepEqual(await recall(revision,turn,'SYNTHETIC TITLE'),{status:'found',title:'Synthetic Title',content:'line 1\nline 2'});
  assert.equal((await recall(revision,turn,saved.key)).content,'line 1\nline 2');
  assert.equal((await recall(revision,turn,'synthetic')).status,'missing');
  assert.equal((await recall(revision,turn,'')).status,'invalid');
  assert.equal((await recall(revision,turn,'%')).status,'missing');
  await assert.rejects(db.query('select * from public.secrets_vault'),{code:'42501'});
  await as(other);
  const otherRev=(await hot()).revision;
  const otherTurn=randomUUID(); await begin(otherTurn);
  assert.equal((await recall(revision,turn,saved.key)).status,'stale');
  assert.equal((await recall(otherRev,turn,saved.key)).status,'stale_turn');
  assert.equal((await recall(otherRev,otherTurn,saved.key)).status,'missing');
  await as('', 'anon');
  await assert.rejects(recall(revision,turn,saved.key),{code:'42501'});
  await db.exec('reset role');
  await db.query("insert into public.secrets_vault(user_id,title,content) values($1,'synthetic title','legacy')",[owner]);
  await as(owner);
  assert.deepEqual(await recall(revision,turn,'synthetic title'),{status:'ambiguous'});
  await db.exec("reset role; update mared_private.chat_turns set expires_at=now()-interval '1 second'");
  await as(owner);
  assert.equal((await recall(revision,turn,saved.key)).status,'stale_turn');
  await value('select public.wipe_user_memory() v');
  const nextRev=(await hot()).revision;
  assert.notEqual(nextRev,revision);
  assert.equal(await apply(revision,source,{bio_summary:'stale'}),'stale');
  assert.equal(await apply(nextRev,source,{bio_summary:'rewrapped stale'}),'invalid_source');
  assert.equal((await save(revision,turn,'synthetic title','stale')).status,'stale');
  assert.equal((await save(nextRev,turn,'synthetic title','still stale')).status,'stale_turn');
  const newTurn=randomUUID(); await begin(newTurn);
  assert.equal((await recall(nextRev,newTurn,saved.key)).status,'missing');
  assert.equal((await hot()).bio_summary,'');
});

test('migration readback shows each RPC is authenticated-only and new state is private',async()=>{
  await db.exec('reset role');
  const migration=await readFile(new URL('../supabase/migrations/004_living_memory.sql',import.meta.url),'utf8');
  assert.match(migration,/pg_advisory_xact_lock\(pg_catalog\.hashtextextended\([^,]+,82\)\)/);
  for(const sig of ['get_hot_memory()','apply_memory(uuid,uuid,jsonb)','vault_save(uuid,uuid,text,text)','vault_recall(uuid,uuid,text)','wipe_user_memory()']){
    const {rows:[grants]}=await db.query("select has_function_privilege('anon',$1,'EXECUTE') anon,has_function_privilege('authenticated',$1,'EXECUTE') authenticated",[`public.${sig}`]);
    assert.deepEqual(grants,{anon:false,authenticated:true});
  }
  await as(owner);
  await assert.rejects(db.query('select * from mared_private.memory_state'),{code:'42501'});
});
