import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

const a = '10000000-0000-4000-8000-000000000001';
const b = '10000000-0000-4000-8000-000000000002';
const sid = '10000000-0000-4000-8000-000000000003';
let db;
const as = async (uid, role = 'authenticated', session = sid) => {
  await db.exec(`reset role; set role ${role}; select set_config('request.jwt.claim.sub','${uid}',false), set_config('request.jwt.claim.session_id','${session}',false);`);
};
const rows = async (sql, params) => (await db.query(sql, params)).rows;
const onboard = (name, pin = null) => rows('select public.complete_onboarding($1,$2,$3,$4,$5,$6,$7,$8)', [name,'مارد','male','mared_classic','#6366F1','ar','dark',pin]);
before(async () => {
  db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(`create role anon; create role authenticated; create schema auth; create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    create function auth.jwt() returns jsonb language sql stable as $$select jsonb_build_object('session_id',current_setting('request.jwt.claim.session_id',true))$$;
    grant usage on schema auth to anon,authenticated; insert into auth.users values ('${a}'),('${b}');`);
});
after(async () => { await db?.close(); });

test('migration installs and onboarding is atomic and owner-bound', async () => {
  const migration = await readFile(new URL('../supabase/migrations/001_initial_schema.sql', import.meta.url), 'utf8');
  await db.exec(migration);
  const verify = await readFile(new URL('../supabase/verify_sprint1.sql', import.meta.url), 'utf8');
  const [report] = await rows(verify);
  assert.deepEqual(Object.values(report).map(v => typeof v === 'boolean' ? v : Number(v)),[7,7,3,3,true,false,false]);
  await as(a);
  await assert.rejects(onboard('Invalid', 'x'));
  assert.equal((await rows('select user_id from public.user_profiles')).length, 0);
  await onboard('عماد', '0123');
  await assert.rejects(onboard('Cannot reset PIN'));
  assert.deepEqual(await rows('select nickname,onboarding_completed from public.user_profiles'), [{nickname:'عماد',onboarding_completed:true}]);
  assert.equal((await rows('select user_id from public.companion_settings')).length,1);
  assert.equal((await rows('select user_id from public.identity_profile')).length,1);
  await as(b); await onboard('Second');
  assert.deepEqual(await rows('select nickname from public.user_profiles'), [{nickname:'Second'}]);
});

test('private PIN is unreadable, rate-limited, and required for changes', async () => {
  await as(a);
  await assert.rejects(rows('select * from mared_private.privacy_locks'));
  assert.equal((await rows('select public.has_privacy_pin() as v'))[0].v,true);
  assert.equal((await rows("select public.change_privacy_pin('9999',null) as v"))[0].v,'invalid');
  assert.equal((await rows("select public.verify_privacy_pin('0123') as v"))[0].v,'ok');
  for (let i=0;i<5;i++) assert.equal((await rows("select public.verify_privacy_pin('9999') as v"))[0].v,'invalid');
  assert.equal((await rows("select public.verify_privacy_pin('0123') as v"))[0].v,'blocked');
  await as(b);
  assert.equal((await rows('select public.has_privacy_pin() as v'))[0].v,false);
  assert.equal((await rows("select public.change_privacy_pin(null,'3210') as v"))[0].v,'ok');
  assert.equal((await rows("select public.change_privacy_pin('3210',null) as v"))[0].v,'ok');
});

test('owner rows are isolated; vault is closed; wipe preserves settings and other accounts', async () => {
  await as(a);
  await assert.rejects(rows("insert into public.messages(user_id,role,content) values ($1,'user','cross-owner')", [b]));
  await assert.rejects(rows('select * from public.secrets_vault'));
  await rows("insert into public.messages(role,content) values ('user','mine')");
  await rows("insert into public.open_loops(topic) values ('one')");
  await rows("insert into public.blind_spots(area) values ('one')");
  await rows("update public.identity_profile set bio_summary='forget me'");
  await db.exec('reset role');
  await rows("insert into public.secrets_vault(user_id,title,content) values ($1,'synthetic','wipe me')",[a]);
  await as(b);
  assert.equal((await rows('select * from public.messages')).length,0);
  const [other] = await rows("insert into public.messages(role,content) values ('user','other') returning id");
  await as('', 'anon');
  await assert.rejects(rows('select public.wipe_user_memory()'));
  await assert.rejects(rows('select * from public.messages'));
  await as(a);
  assert.equal((await rows("update public.messages set content='wrong owner' where id=$1 returning id",[other.id])).length,0);
  assert.equal((await rows('delete from public.messages where id=$1 returning id',[other.id])).length,0);
  await rows('select public.wipe_user_memory()');
  for (const table of ['messages','open_loops','blind_spots']) assert.equal((await rows(`select * from public.${table}`)).length,0);
  assert.deepEqual(await rows('select bio_summary from public.identity_profile'), [{bio_summary:''}]);
  assert.equal((await rows('select nickname from public.user_profiles'))[0].nickname,'عماد');
  assert.equal((await rows('select public.has_privacy_pin() as v'))[0].v,true);
  await as(b);
  assert.deepEqual(await rows('select content from public.messages'), [{content:'other'}]);
  await db.exec('reset role');
  assert.equal((await rows('select * from public.secrets_vault')).length,0);
});

test('passkey requires PIN, is owner-bound, and is revoked with the screen lock', async () => {
  await as(b);
  await rows("select public.change_privacy_pin(null,'3210')");
  const enroll = (pin) => rows('select public.save_passkey($1,$2,$3,$4) as v',[pin,'c2VjdXJl','cHVibGlj',0]);
  assert.equal((await enroll('9999'))[0].v,'invalid');
  assert.equal((await enroll('3210'))[0].v,'ok');
  assert.equal((await rows('select biometrics_enabled from public.user_profiles'))[0].biometrics_enabled,true);
  assert.equal((await rows('select public.get_passkey() as v'))[0].v.id,'c2VjdXJl');
  assert.equal((await rows("select public.advance_passkey('c2VjdXJl',0,1) as v"))[0].v,true);
  assert.equal((await rows("select public.advance_passkey('c2VjdXJl',0,1) as v"))[0].v,false);
  await as(a);
  assert.equal((await rows('select public.get_passkey() as v'))[0].v,null);
  await as(b);
  await rows("select public.change_privacy_pin('3210',null)");
  assert.equal((await rows('select biometrics_enabled from public.user_profiles'))[0].biometrics_enabled,false);
  assert.equal((await rows('select public.get_passkey() as v'))[0].v,null);
});

test('WebAuthn challenge is one-use, bound to owner, session and purpose, and expires', async () => {
  const session = sid;
  const different = '10000000-0000-4000-8000-000000000004';
  const nonce = 'a'.repeat(43);
  const take = async (id, kind) => (await rows('select public.take_passkey_challenge($1,$2) as v',[id,kind]))[0].v;
  await as(a);
  await rows("select public.put_passkey_challenge($1,'unlock',$2)",[session,nonce]);
  await as(a,'authenticated',different);
  assert.equal(await take(session,'unlock'),null);
  await assert.rejects(rows("select public.put_passkey_challenge($1,'unlock',$2)",[session,nonce]));
  await as(a);
  assert.equal(await take(session,'enroll'),null);
  assert.equal(await take(different,'unlock'),null);
  await as(b);
  assert.equal(await take(session,'unlock'),null);
  await as(a);
  assert.equal(await take(session,'unlock'),nonce);
  assert.equal(await take(session,'unlock'),null);
  await rows("select public.put_passkey_challenge($1,'unlock',$2)",[session,nonce]);
  await db.exec("reset role; update mared_private.passkey_challenges set expires_at=now()-interval '1 second'");
  await as(a);
  assert.equal(await take(session,'unlock'),null);
});
