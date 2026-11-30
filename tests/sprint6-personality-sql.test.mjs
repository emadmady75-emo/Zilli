import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {fixture} from './supabase-fixture.mjs';

const owner='20000000-0000-4000-8000-000000000001';
const other='20000000-0000-4000-8000-000000000002';
const defaults={mood:45,honesty:65,replyLength:45};
const custom={mood:100,honesty:0,replyLength:80};

test('personality and motion persist atomically only for the caller, and restore with old backup defaults', async()=>{
  const {db,close}=await fixture();
  try {
    const sql=async(q,args=[]) => (await db.query(q,args)).rows[0];
    const as=uid=>sql("select set_config('request.jwt.claim.sub',$1,false)",[uid]);
    const settings=()=>sql('select personality_tuner,reduced_motion from public.companion_settings');
    const onboard=()=>sql("select public.complete_onboarding('QA','Synthetic','male','mared_classic','#6366F1','en','dark',null)");
    const save=(tuner,motion)=>sql("select public.save_companion('Updated QA','Synthetic','male','mared_classic','#6366F1','female',$1,$2)",[tuner,motion]);
    const backup=async()=>(await sql('select public.soul_export() value')).value.data;
    const restore=async data=>(await sql('select public.soul_import($1,null) value',[data])).value;
    await onboard();
    await db.exec('reset role');
    await sql('insert into auth.users(id) values($1)',[other]);
    const {ready}=await sql("select to_regprocedure('public.save_companion(text,text,text,text,text,text,jsonb,boolean)') is not null ready");
    if(!ready){
      const migration=await readFile(new URL('../supabase/migrations/013_personality_tuner.sql',import.meta.url),'utf8').catch(error=>{if(error.code!=='ENOENT')throw error;return '';});
      assert.ok(migration,'Sprint 6 settings migration is missing');
      await db.exec(migration);
    }
    await db.exec('set role authenticated');
    assert.deepEqual(await settings(),{personality_tuner:defaults,reduced_motion:false});
    for(const bad of [{...custom,mood:'100'},{...custom,mood:101},{...custom,honesty:12.5},{...custom,extra:1},{mood:7},[],null]){
      await assert.rejects(()=>save(bad,false),{code:'22023'});
    }
    await assert.rejects(()=>save(custom,null),{code:'22023'});
    assert.equal((await sql('select nickname from public.user_profiles')).nickname,'QA');
    await save(custom,true);
    assert.deepEqual(await settings(),{personality_tuner:custom,reduced_motion:true});
    await sql("select public.save_companion('Legacy QA','Synthetic','male','mared_classic','#6366F1','female')");
    assert.deepEqual(await settings(),{personality_tuner:custom,reduced_motion:true});
    await as(other);
    await onboard();
    assert.deepEqual(await settings(),{personality_tuner:defaults,reduced_motion:false});
    await as(owner);
    const data=await backup();
    assert.deepEqual(data.companion_settings.personality_tuner,custom);
    assert.equal(data.companion_settings.reduced_motion,true);
    await save(defaults,false);
    assert.equal(await restore(data),'ok');
    assert.deepEqual(await settings(),{personality_tuner:custom,reduced_motion:true});
    assert.equal(await restore({...data,companion_settings:{...data.companion_settings,reduced_motion:'true'}}),'invalid');
    assert.deepEqual(await settings(),{personality_tuner:custom,reduced_motion:true});
    delete data.companion_settings.personality_tuner;
    delete data.companion_settings.reduced_motion;
    assert.equal(await restore(data),'ok');
    assert.deepEqual(await settings(),{personality_tuner:defaults,reduced_motion:false});
    await db.exec('reset role; set role anon');
    await assert.rejects(()=>save(custom,true),{code:'42501'});
  } finally {await close();}
});
