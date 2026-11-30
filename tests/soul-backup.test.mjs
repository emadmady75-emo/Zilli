import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './supabase-fixture.mjs';
import { encryptSoul, decryptSoul } from '../src/lib/backup/soulCrypto.ts';

const pwd='Synthetic only: 40 letters for this test';
const uid='20000000-0000-4000-8000-000000000001';
test('encrypted portable soul restores complete owner data after wipe and rejects a wrong passphrase',async()=>{
  const f=await fixture();
  try {
    const {db}=f;
    const value=async(sql,args=[]) => (await db.query(sql,args)).rows[0].value;
    await db.exec('reset role');

    await db.query("insert into public.user_profiles(user_id,nickname,onboarding_completed) values($1,'QA',true)",[uid]);
    for(const sql of [
      "insert into public.companion_settings(user_id,companion_name) values($1,'نور')",
      "insert into public.identity_profile(user_id,bio_summary) values($1,'Synthetic biography')",
      "insert into public.messages(user_id,role,content) values($1,'user','Synthetic message')",
      "insert into public.open_loops(user_id,topic) values($1,'Synthetic project')",
      "insert into public.blind_spots(user_id,area) values($1,'Synthetic goal')",
      "insert into public.secrets_vault(user_id,title,content) values($1,'Synthetic title','Synthetic private text')",
      "insert into mared_private.memory_state(user_id,preferences) values($1,array['mint tea'])"
    ]) await db.query(sql,[uid]);
    await db.exec('set role authenticated');
    const snapshot=await value('select public.soul_export(null) value');
    assert.equal(snapshot.status,'ok');
    const payload={schemaVersion:1,app:'Zilli',exportedAt:new Date().toISOString(),data:snapshot.data};
    const envelope=await encryptSoul(payload,pwd);
    assert.doesNotMatch(envelope,/Synthetic private text|Synthetic message/);
    await assert.rejects(decryptSoul(envelope,'totally wrong passphrase'));
    assert.notEqual(await encryptSoul(payload,pwd),envelope);
    const decrypted=await decryptSoul(envelope,pwd);
    await assert.rejects(value("select public.soul_import($1,null) value",[{...decrypted.data,messages:[{...decrypted.data.messages[0],role:'system'}]}]));
    assert.deepEqual((await value('select public.soul_export(null) value')).data,snapshot.data);
    await db.query('select public.wipe_user_memory()');
    assert.equal((await value('select public.soul_export(null) value')).data.messages.length,0);
    assert.equal(await value('select public.soul_import($1,null) value',[decrypted.data]),'ok');
    assert.deepEqual((await value('select public.soul_export(null) value')).data,snapshot.data);
    await db.exec('reset role');
    const other='20000000-0000-4000-8000-000000000002';
    await db.query('insert into auth.users(id) values($1)',[other]);
    await db.query("insert into public.user_profiles(user_id,nickname,onboarding_completed) values($1,'Another QA',true)",[other]);
    await db.exec('set role authenticated');
    await db.query("select set_config('request.jwt.claim.sub',$1,false)",[other]);
    const empty=(await value('select public.soul_export(null) value')).data;
    assert.deepEqual(empty.messages,[]);assert.deepEqual(empty.secrets_vault,[]);
    assert.equal(await value('select public.soul_import($1,null) value',[decrypted.data]),'ok');
    const moved=(await value('select public.soul_export(null) value')).data;
    assert.equal(moved.messages[0].content,snapshot.data.messages[0].content);
    assert.notEqual(moved.messages[0].id,snapshot.data.messages[0].id);
    await db.query("select set_config('request.jwt.claim.sub',$1,false)",[uid]);
    assert.deepEqual((await value('select public.soul_export(null) value')).data,snapshot.data);
    await value("select public.change_privacy_pin(null,'4921') value");
    assert.deepEqual(await value('select public.soul_export(null) value'),{status:'pin_required'});
    assert.deepEqual(await value("select public.soul_export('4922') value"),{status:'invalid'});
    assert.equal(await value('select public.soul_import($1,null) value',[decrypted.data]),'pin_required');
    assert.deepEqual((await value("select public.soul_export('4921') value")).data,snapshot.data);
    await db.exec('reset role; set role anon');
    await assert.rejects(value('select public.soul_export(null) value'),{code:'42501'});
  } finally {await f.close();}
});
