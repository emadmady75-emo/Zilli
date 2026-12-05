import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fixture } from './supabase-fixture.mjs';
import { decryptSoul, encryptSoul } from '../src/lib/backup/soulCrypto.ts';

const value = async (db, sql, args = []) => (await db.query(sql, args)).rows[0].value;
const prepare = db => db.exec("select public.complete_onboarding('QA','Nour','female','nour_echo','#10B981','ar','dark',null)");
const note = (db, lease, id = randomUUID(), mode = 'message', voice = true) => value(db,
  "select public.begin_chat_note($1,$2,$3,$4,null,$5,'[]') value", [lease, mode, mode === 'message' ? 'Synthetic transcript' : null, id, voice]);
const finish = (db, lease, { text = 'Nice work!', mood = 'anchor', reaction = null, voice = false, sources = [] } = {}) => value(db,
  'select public.finish_chat_note($1,$2,$3,$4,$5,$6) value', [lease, text, mood, reaction, voice, sources]);
const save = (db, surprise) => db.query("select public.save_companion('QA','Nour','female','nour_echo','#10B981','female','{\"mood\":45,\"honesty\":65,\"replyLength\":45}',false,null,$1)", [surprise]);
const pref = db => value(db, 'select surprise_voice_notes value from public.companion_settings');
const sources = [{title:'Synthetic publication',url:'https://example.test/news'}];

async function withDb(run) {
  const f = await fixture();
  try { await prepare(f.db); await run(f.db); } finally { await f.close(); }
}

test('voice marker is written on the canonical transcript and cannot be changed by retry', () => withDb(async db => {
  const lease = randomUUID(), messageId = randomUUID();
  const begun = await note(db, lease, messageId);
  assert.equal(begun.status, 'ok');
  assert.equal(begun.message.voice_note, true);
  assert.equal(begun.message.content, 'Synthetic transcript');
  await finish(db, lease, {text:null,mood:null});
  const retry = randomUUID();
  assert.equal((await note(db, retry, messageId, 'retry', false)).message.voice_note, true);
  await finish(db, retry, {text:null,mood:null});
  const next = randomUUID(), textId = randomUUID();
  assert.equal((await note(db, next, textId, 'message', false)).message.voice_note, false);
  await finish(db, next, {text:null,mood:null});
  assert.equal((await note(db, randomUUID(), textId)).message.voice_note, false);
}));

test('sources and reaction commit with the full response, and invalid sources do not mutate the lease or reaction', () => withDb(async db => {
  const lease = randomUUID(), {message} = await note(db, lease);
  await assert.rejects(finish(db, lease, {reaction:'👍',sources:[{title:'Unsafe',url:'javascript:alert(1)'}]}), {code:'22023'});
  assert.equal(await value(db, 'select companion_reaction value from public.messages where id=$1', [message.id]), null);
  const full = 'The synthetic result is 42.';
  const saved = await finish(db, lease, {text:full,reaction:'👍',voice:true,sources});
  assert.equal(saved.content, full);
  assert.equal(saved.voice_note, false);
  assert.deepEqual(saved.search_sources, sources);
  assert.equal(saved.reacted_message_id, message.id);
  assert.equal(saved.companion_reaction_applied, '👍');
  const page = await value(db,'select public.list_messages() value');
  assert.deepEqual(page.messages.map(m => [m.voice_note,m.search_sources]), [[true,[]],[false,sources]]);
  assert.equal(await finish(db, lease, {sources}), null);
}));

test('owner preference, nine intervening assistant replies and content safeguards gate surprise notes', () => withDb(async db => {
  assert.equal(await pref(db), true);
  await save(db, false);
  const reply = async (opts = {}) => {
    const id = randomUUID();
    assert.equal((await note(db,id,randomUUID(),'message',false)).status,'ok');
    return (await finish(db,id,{voice:true,...opts})).voice_note;
  };
  assert.equal(await reply(), false);
  await db.exec("select public.save_companion('QA','Nour','female','nour_echo','#10B981','female')");
  assert.equal(await pref(db), false);
  await save(db, true);
  for (let i = 0; i < 8; i++) assert.equal(await reply(), false);
  for (const text of ['a'.repeat(241),'- list item','```code```','https://example.test','[Live search reply — shown in this session]']) {
    assert.equal(await reply({text}), false);
  }
  assert.equal(await reply(), true);
  for (let i = 0; i < 9; i++) assert.equal(await reply(), false);
  assert.equal(await reply(), true);
}));

test('new metadata RPCs are owner-scoped and cannot be written directly', () => withDb(async db => {
  const lease = randomUUID(), {message} = await note(db, lease);
  await assert.rejects(db.query('update public.messages set voice_note=false where id=$1',[message.id]),{code:'42501'});
  const other = randomUUID();
  await db.exec(`reset role; insert into auth.users values ('${other}'); set role authenticated; select set_config('request.jwt.claim.sub','${other}',false)`);
  await prepare(db);
  assert.equal(await finish(db,lease,{sources}),null);
  assert.deepEqual((await value(db,'select public.list_messages() value')).messages,[]);
  await db.exec('set role anon');
  await assert.rejects(note(db,randomUUID()),{code:'42501'});
  await assert.rejects(finish(db,lease,{sources}),{code:'42501'});
  await assert.rejects(save(db,false),{code:'42501'});
}));

test('encrypted Soul round-trips metadata and defaults older backups', () => withDb(async db => {
  const lease = randomUUID();
  await note(db,lease);
  await finish(db,lease,{sources});
  await save(db,false);
  const {data} = await value(db,'select public.soul_export(null) value');
  const wrap = data => ({schemaVersion:1,app:'Zilli',exportedAt:new Date().toISOString(),data});
  const pass = 'offline synthetic passphrase';
  const restore = data => value(db,'select public.soul_import($1,null) value',[data]);
  const invalid = structuredClone(data);
  invalid.messages[1].search_sources[0].url = 'data:text/plain,unsafe';
  await assert.rejects(encryptSoul(wrap(invalid),pass),/Invalid Soul data/);
  assert.equal(await restore(invalid),'invalid');
  assert.equal(await pref(db),false);
  await save(db,true);
  assert.equal(await restore((await decryptSoul(await encryptSoul(wrap(data),pass),pass)).data),'ok');
  assert.equal(await pref(db),false);
  assert.deepEqual((await value(db,'select public.list_messages() value')).messages.map(m=>[m.voice_note,m.search_sources]),[[true,[]],[false,sources]]);
  delete data.companion_settings.surprise_voice_notes;
  for (const m of data.messages) { delete m.voice_note; delete m.search_sources; }
  assert.equal(await restore((await decryptSoul(await encryptSoul(wrap(data),pass),pass)).data),'ok');
  assert.equal(await pref(db),true);
  assert.deepEqual((await value(db,'select public.list_messages() value')).messages.map(m=>[m.voice_note,m.search_sources]),[[false,[]],[false,[]]]);
}));
