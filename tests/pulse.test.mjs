import test from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { makePulseHook } from '../src/lib/pulse/hook.ts';
import { allowedPushEndpoint, parsePushSubscription, readVapid, publicPushAddress } from '../src/lib/pulse/transport.ts';
import { authorizeCron, dispatchPulse } from '../src/lib/pulse/dispatch.ts';

const ecdh = createECDH('prime256v1');
const p256dh = ecdh.generateKeys('base64url');
const auth = randomBytes(16).toString('base64url');
const endpoint = 'https://fcm.googleapis.com/fcm/send/synthetic';
const scalar = ecdh.getPrivateKey();
const privateKey = Buffer.concat([Buffer.alloc(32-scalar.length),scalar]).toString('base64url');
const env = { VAPID_PUBLIC_KEY:p256dh, VAPID_PRIVATE_KEY:privateKey, VAPID_SUBJECT:'mailto:synthetic@example.test' };
const uid = '20000000-0000-4000-8000-000000000001';
const id = '20000000-0000-4000-8000-000000000002';

test('The deterministic hook chooses a single open loop and omits context and secrets', () => {
  const memory = { open_loops:[{ topic:' Walk\n at lunch ', context:'private context' }], bio_summary:'private bio', preferences:['private preference'], blind_spots:[{area:'private area'}], life_pace:'calm' };
  const first = makePulseHook(memory, 'en');
  assert.deepEqual(first, makePulseHook(memory, 'en'));
  assert.equal(first.kind, 'open_loop');
  assert.match(first.text, /Walk at lunch/);
  assert.doesNotMatch(first.text, /private/);
  assert.equal(makePulseHook({...memory, open_loops:[]}, 'ar').kind, 'check_in');
  assert.notEqual(makePulseHook({...memory, open_loops:[]}, 'ar').text, makePulseHook(null, 'ar').text);
});

test('Push accepts only canonical HTTPS browser endpoints and valid browser keys', () => {
  assert.deepEqual(parsePushSubscription({endpoint, keys:{p256dh,auth}}), {endpoint,p256dh,auth});
  for (const url of ['https://updates.push.services.mozilla.com/wpush/v2/x_8','https://web.push.apple.com/Q9-0_x']) {
    assert.ok(allowedPushEndpoint(url));
  }
  for (const url of ['http://fcm.googleapis.com/fcm/send/a','https://127.0.0.1/x','https://fcm.googleapis.com.evil.test/fcm/send/a','https://fcm.googleapis.com:443/fcm/send/a','https://fcm.googleapis.com@evil.test/fcm/send/a','https://fcm.googleapis.com/other/a','https://evil.push.apple.com.evil.test/a','https://fcm.googleapis.com/fcm/send/a#fragment',`${endpoint}\n`]) {
    assert.equal(allowedPushEndpoint(url), null);
  }
  assert.equal(parsePushSubscription({endpoint, keys:{p256dh:`B${'A'.repeat(86)}`,auth}}), null);
  assert.equal(parsePushSubscription({endpoint, keys:{p256dh,auth:`${auth}=`}}), null);
});

test('Push rejects non-public DNS results before a connection can be opened', () => {
  for (const address of ['127.0.0.1','10.0.0.1','100.64.0.1','169.254.169.254','172.16.0.1','192.168.1.1','198.18.0.1','224.0.0.1','::1','::ffff:127.0.0.1']) {
    assert.equal(publicPushAddress(address), false);
  }
  assert.equal(publicPushAddress('8.8.8.8'), true);
});

test('VAPID is unavailable for missing or mismatched keys', () => {
  assert.equal(readVapid({}), null);
  assert.equal(readVapid({...env,VAPID_PRIVATE_KEY:randomBytes(32).toString('base64url')}), null);
  assert.deepEqual(readVapid(env), { publicKey:p256dh, privateKey, subject:env.VAPID_SUBJECT });
});

test('Cron requires the exact CRON_SECRET bearer before accessing privileged recipients', () => {
  assert.equal(authorizeCron('Bearer synthetic-secret', 'synthetic-secret'), true);
  assert.equal(authorizeCron('Bearer synthetic-secret!', 'synthetic-secret'), false);
  assert.equal(authorizeCron('Bearer synthetic-secret', undefined), false);
  assert.equal(authorizeCron(null, 'synthetic-secret'), false);
});

test('Cron spends each claim once; its outbound payload contains only locale', async () => {
  const records = [];
  let claimed = false;
  const db = {
    candidates:async()=>[uid,uid],
    claim:async(user)=> { assert.equal(user,uid); if (claimed) return null; claimed=true; return id; },
    target:async(user,claim)=> { assert.equal(user,uid); assert.equal(claim,id); return {endpoint,p256dh,auth,language:'ar',topic:'private'}; },
    finish:async(...args)=> { records.push(args); return true; },
  };
  const sends = [];
  const send = async (...args) => { sends.push(args); return 'sent'; };
  const report = await dispatchPulse(db,send);
  assert.deepEqual(report,{candidates:1, sent:1, expired:0, skipped:0, failed:0});
  assert.deepEqual(sends, [[{endpoint,p256dh,auth},'ar']]);
  assert.deepEqual(records, [[uid,id,'sent']]);
  assert.equal((await dispatchPulse(db,send)).sent,0);
  assert.equal(sends.length,1);
});

test('Cron drops bad stored URLs, suppresses missing targets, and records expired endpoints', async () => {
  const records = [];
  for (const [target, expected] of [[null,'skipped'],[{endpoint:'https://localhost/',p256dh,auth,language:'en'},'expired'],[{endpoint,p256dh,auth,language:'en'},'expired']]) {
    let sends = 0;
    const result = await dispatchPulse({candidates:async()=>[uid],claim:async()=>id,target:async()=>target,finish:async(...args)=>{records.push(args);return true;}},async()=>{sends++;return 'expired';});
    assert.equal(result[expected],1);
    assert.equal(sends,target?.endpoint===endpoint?1:0);
  }
  assert.deepEqual(records,[[uid,id,'skipped'],[uid,id,'expired'],[uid,id,'expired']]);
});
