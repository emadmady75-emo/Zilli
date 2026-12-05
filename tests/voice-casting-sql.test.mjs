import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fixture } from './supabase-fixture.mjs';
import { encryptSoul, decryptSoul } from '../src/lib/backup/soulCrypto.ts';

const tuner = {mood:20,honesty:50,replyLength:80};
const passphrase = 'synthetic fixture passphrase';

function prepare(db) {
  return db.exec("select public.complete_onboarding('QA','Nour','female','nour_echo','#10B981','ar','dark',null)");
}
function save(db, preset, gender = 'female', name = 'Nour') {
  return db.query('select public.save_companion($1,$2,$3,$4,$5,$6,$7,$8,$9)',[
    'QA',name,gender,gender==='female'?'nour_echo':'mared_classic','#10B981','female',tuner,true,preset,
  ]);
}
async function row(db) {
  return (await db.query('select companion_name,companion_gender,voice_preset,personality_tuner,reduced_motion from public.companion_settings')).rows[0];
}

test('casting adds a nullable column, saves atomically, and remains compatible with legacy settings clients',async () => {
  const f = await fixture();
  try {
    const {db} = f;
    await prepare(db);
    assert.equal((await row(db)).voice_preset,null);
    await save(db,'kore');
    assert.deepEqual(await row(db),{companion_name:'Nour',companion_gender:'female',voice_preset:'kore',personality_tuner:tuner,reduced_motion:true});
    await assert.rejects(save(db,'charon','female','Invalid overwrite'),{code:'22023'});
    assert.equal((await row(db)).companion_name,'Nour');
    assert.equal((await row(db)).voice_preset,'kore');
    await db.exec("select public.save_companion('QA','Nour','female','nour_echo','#10B981','female')");
    assert.equal((await row(db)).voice_preset,'kore');
    await db.exec("select public.save_companion('QA','Adam','male','mared_classic','#10B981','female')");
    assert.equal((await row(db)).voice_preset,null);
    await save(db,'fenrir','male','Adam');
    assert.equal((await row(db)).voice_preset,'fenrir');
    await save(db,'leda','female');
    assert.equal((await row(db)).voice_preset,'leda');
    await db.exec('reset role');
    await assert.rejects(db.query("update public.companion_settings set voice_preset='puck'"),{code:'23514'});
    await db.exec(await readFile(new URL('../supabase/migrations/017_voice_casting.sql',import.meta.url),'utf8'));
    assert.equal((await row(db)).voice_preset,'leda');
    await db.exec('set role anon');
    await assert.rejects(save(db,'kore'),{code:'42501'});
  } finally {await f.close();}
});

test('portable Soul round-trips the saved voice and still imports a legacy backup without a voice',async () => {
  const f = await fixture();
  try {
    const {db} = f;
    await prepare(db);
    await save(db,'kore');
    const {data} = (await db.query('select public.soul_export(null) value')).rows[0].value;
    const payload = {schemaVersion:1,app:'Zilli',exportedAt:new Date().toISOString(),data};
    assert.equal(data.companion_settings.voice_preset,'kore');
    const bad = {...data,companion_settings:{...data.companion_settings,voice_preset:'puck'}};
    await assert.rejects(encryptSoul({...payload,data:bad},passphrase),/Invalid Soul data/);
    const restore = async data => (await db.query('select public.soul_import($1,null) value',[data])).rows[0].value;
    assert.equal(await restore(bad),'invalid');
    assert.equal((await row(db)).voice_preset,'kore');
    await save(db,'leda');
    assert.equal(await restore((await decryptSoul(await encryptSoul(payload,passphrase),passphrase)).data),'ok');
    assert.equal((await row(db)).voice_preset,'kore');
    delete data.companion_settings.voice_preset;
    assert.equal(await restore((await decryptSoul(await encryptSoul(payload,passphrase),passphrase)).data),'ok');
    assert.equal((await row(db)).voice_preset,null);
  } finally {await f.close();}
});
