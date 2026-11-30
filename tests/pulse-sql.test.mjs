import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createECDH, randomBytes } from 'node:crypto';
import { fixture } from './supabase-fixture.mjs';

const owner = '20000000-0000-4000-8000-000000000001';
const other = '20000000-0000-4000-8000-000000000002';
const endpoint = 'https://fcm.googleapis.com/fcm/send/synthetic';
const ecdh = createECDH('prime256v1');
const key = ecdh.generateKeys('base64url');
const auth = randomBytes(16).toString('base64url');
let f, db;
const as = async (uid, role = 'authenticated') => {
  await db.exec(`reset role; set role ${role}`);
  await db.query("select set_config('request.jwt.claim.sub',$1,false)", [uid]);
};
const value = async (sql, args = []) => (await db.query(sql, args)).rows[0].v;
const rpc = (fn, args = []) => value(`select public.${fn}(${args.map((_, i) => `$${i + 1}`).join(',')}) v`, args);

before(async () => {
  f = await fixture(); db = f.db;
  await db.exec('reset role');
  if (!(await value("select exists(select 1 from pg_roles where rolname='service_role') v"))) await db.exec('create role service_role');
  if (!(await value("select to_regprocedure('public.pulse_status()') is not null v"))) {
    await db.exec(await readFile(new URL('../supabase/migrations/006_push_and_pulse.sql', import.meta.url), 'utf8'));
  }
  await db.query('insert into auth.users values ($1)', [other]);
  for (const uid of [owner, other]) {
    await as(uid);
    await value("select public.complete_onboarding('QA','Mared','male','mared_classic','#6366F1','en','dark',null) v");
  }
});
after(async () => await f?.close());

test('authenticated manual Pulse saves one personalized message, deduplicates and is removed by erase',async()=>{
  await db.exec('reset role');
  await db.query("insert into public.open_loops(user_id,topic,follow_up_at) values($1,'Synthetic due project',now()-interval '1 day')",[owner]);
  await as(owner);
  const first=await rpc('pulse_test'), second=await rpc('pulse_test');
  assert.equal(first.kind,'instant_value');assert.match(first.message.content,/Synthetic due project/);
  assert.equal(first.created,true);assert.equal(second.created,false);assert.equal(second.message.id,first.message.id);
  assert.equal(await value('select count(*)::int v from public.pulse_logs where is_test'),1);
  await as(other);
  assert.equal(await value('select count(*)::int v from public.pulse_logs where is_test'),0);
  await as(owner);
  await rpc('wipe_user_memory');
  assert.equal(await value('select count(*)::int v from public.pulse_logs where is_test'),0);
});

test('Push is explicit and owner scoped; a different owner cannot steal an endpoint', async () => {
  await as(owner);
  assert.equal(await rpc('pulse_status'), false);
  assert.equal(await rpc('pulse_subscribe', [endpoint, key, auth]), true);
  assert.equal(await rpc('pulse_status'), true);
  await assert.rejects(value('select endpoint v from public.push_subscriptions'), { code: '42501' });
  await as(other);
  assert.equal(await value('select count(user_id)::int v from public.push_subscriptions'), 0);
  assert.equal(await rpc('pulse_subscribe', [endpoint, key, auth]), false);
  await assert.rejects(rpc('pulse_subscribe', ['https://fcm.googleapis.com.evil.test/fcm/send/synthetic', key, auth]), { code: '22023' });
  assert.equal(await rpc('pulse_status'), false);
  await assert.rejects(rpc('pulse_candidates'), { code: '42501' });
  await assert.rejects(rpc('pulse_claim', [owner]), { code: '42501' });
  await as('', 'anon');
  await assert.rejects(rpc('pulse_status'), { code: '42501' });
  await as(owner);
  assert.equal(await rpc('pulse_unsubscribe'), true);
});

test('Cron claims only opted-in idle owners; replay and opt-out cannot cause duplicate sends', async () => {
  await as(owner);
  assert.equal(await rpc('pulse_subscribe', [endpoint, key, auth]), true);
  await db.exec('reset role');
  await db.query("insert into public.messages(user_id,role,content,created_at) values($1,'user','synthetic',now()),($2,'user','synthetic',now()-interval '4 days')", [owner, other]);
  await as('', 'service_role');
  assert.deepEqual(await rpc('pulse_candidates'), []);
  assert.equal(await rpc('pulse_claim', [owner]), null);
  assert.equal(await rpc('pulse_claim', [other]), null);
  await db.exec("reset role; update public.messages set created_at=now()-interval '3 days'");
  await as('', 'service_role');
  assert.deepEqual(await rpc('pulse_candidates'), [owner]);
  const results = await Promise.all([rpc('pulse_claim', [owner]), rpc('pulse_claim', [owner])]);
  const claims = results.filter(Boolean);
  assert.equal(claims.length, 1);
  const claim = claims[0];
  assert.equal(await rpc('pulse_target', [other, claim]), null);
  assert.deepEqual(await rpc('pulse_target', [owner, claim]), { endpoint, p256dh: key, auth, language: 'en' });
  assert.equal(await rpc('pulse_target', [owner, claim]), null);
  assert.equal(await rpc('pulse_finish', [owner, claim, 'sent']), true);
  assert.equal(await rpc('pulse_finish', [owner, claim, 'sent']), false);
  await as(owner);
  assert.equal(await value("select count(*)::int v from public.pulse_logs l join public.messages m on m.id=l.message_id where not l.is_test and m.role='assistant'"),1);
  await as(other);
  assert.equal(await value('select count(*)::int v from public.pulse_logs'),0);
  await as('', 'service_role');
  assert.equal(await rpc('pulse_claim', [owner]), null);
  await db.exec("reset role; update mared_private.pulse_deliveries set claimed_at=now()-interval '4 days'");
  await as('', 'service_role');
  const next = await rpc('pulse_claim', [owner]);
  assert.ok(next && next !== claim);
  await as(owner);
  assert.equal(await rpc('pulse_unsubscribe'), true);
  assert.equal(await rpc('pulse_status'), false);
  await as('', 'service_role');
  assert.equal(await rpc('pulse_target', [owner, next]), null);
  assert.equal(await rpc('pulse_claim', [owner]), null);
});

test('Provider expiry retires only the claimed browser and does not reset account cooldown', async () => {
  const first = `${endpoint}-old-browser`;
  const replacement = `${endpoint}-replacement`;
  await db.exec('reset role');
  await db.query("delete from public.messages where user_id=$1",[other]);
  await db.query("insert into public.messages(user_id,role,content,created_at) values($1,'user','synthetic',now()-interval '4 days')",[other]);
  await as(other);
  assert.equal(await rpc('pulse_subscribe',[first,key,auth]),true);
  await as('', 'service_role');
  const id = await rpc('pulse_claim',[other]);
  assert.equal((await rpc('pulse_target',[other,id])).endpoint,first);
  await as(other);
  assert.equal(await rpc('pulse_subscribe',[replacement,key,auth]),true);
  await as('', 'service_role');
  assert.equal(await rpc('pulse_finish',[other,id,'expired']),true);
  assert.equal(await rpc('pulse_claim',[other]),null);
  await as(other);
  assert.equal(await rpc('pulse_status'),true);
  await db.exec("reset role; update mared_private.pulse_deliveries set claimed_at=now()-interval '4 days'");
  await as('', 'service_role');
  const next = await rpc('pulse_claim',[other]);
  assert.equal((await rpc('pulse_target',[other,next])).endpoint,replacement);
  assert.equal(await rpc('pulse_finish',[other,next,'expired']),true);
  await as(other);
  assert.equal(await rpc('pulse_status'),false);
});
