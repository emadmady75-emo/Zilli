import test from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { pulseHttp, pulseCron } from '../src/lib/pulse/http.ts';

const origin = 'https://mared.example.test';
const endpoint = 'https://fcm.googleapis.com/fcm/send/synthetic';
const ecdh = createECDH('prime256v1');
const p256dh = ecdh.generateKeys('base64url');
const auth = randomBytes(16).toString('base64url');
const req = (url,method='GET',payload,site=origin) => new Request(`${origin}${url}`,{method,headers:{origin:site,'content-type':'application/json'},body:payload});
const vapid = {publicKey:p256dh,privateKey:'fake-is-never-serialized',subject:'mailto:synthetic@example.test'};
const setup = (config = null, signedIn = true) => {
  let active = false;
  let writes = 0;
  const user = {
    language:'en',
    status:async()=>active,
    subscribe:async()=>{active=true;writes++;return true;},
    unsubscribe:async()=>{active=false;writes++;return true;},
    testHook:async()=>{writes++;return {kind:'curiosity_gap',message:{content:'Synthetic follow-up'},created:true};},
  };
  return { api:pulseHttp({session:async()=>signedIn?user:null,vapid:()=>config,origin:()=>origin}), writes:()=>writes };
};

test('In-app test is authenticated, same-origin, private and independent of VAPID', async () => {
  const {api,writes} = setup();
  const path = '/api/pulse/test';
  assert.equal((await api.test(req(path,'POST',undefined,'https://wrong.example.test'))).status,403);
  assert.equal((await setup(null,false).api.test(req(path,'POST'))).status,401);
  const res = await api.test(req(path,'POST'));
  assert.equal(res.status,200);
  assert.match(res.headers.get('cache-control'),/no-store/);
  const {hook} = await res.json();
  assert.equal(hook.kind,'curiosity_gap');
  assert.match(hook.message.content,/Synthetic follow-up/);
  assert.equal(writes(),1);
});

test('Push without VAPID is unavailable for enrollment but remains opt-out capable', async () => {
  const {api,writes} = setup();
  const push = '/api/push';
  const payload=JSON.stringify({endpoint,keys:{p256dh,auth}});
  assert.deepEqual(await (await api.status(req(push))).json(),{available:false,active:false});
  assert.equal((await api.subscribe(req(push,'POST',payload))).status,503);
  assert.equal(writes(),0);
  assert.deepEqual(await (await api.unsubscribe(req(push,'DELETE'))).json(),{active:false});
  assert.equal(writes(),1);
});

test('Push enrollment rejects oversized and arbitrary input; only explicit POST changes opt-in', async () => {
  const {api,writes} = setup(vapid);
  const push = '/api/push';
  const payload=JSON.stringify({endpoint,keys:{p256dh,auth}});
  assert.deepEqual(await (await api.status(req(push))).json(),{available:true,active:false,publicKey:p256dh});
  assert.equal((await api.subscribe(req(push,'POST','x'.repeat(5000)))).status,413);
  assert.equal((await api.subscribe(req(push,'POST',JSON.stringify({endpoint:'https://unrelated.test/',keys:{p256dh,auth}})))).status,400);
  assert.equal(writes(),0);
  assert.deepEqual(await (await api.subscribe(req(push,'POST',payload))).json(),{active:true});
  assert.deepEqual(await (await api.status(req(push))).json(),{available:true,active:true,publicKey:p256dh});
  assert.equal(writes(),1);
});

test('Cron auth and VAPID guard the service-role factory for GET and POST', async () => {
  let reads = 0;
  const store = () => {reads++;return {candidates:async()=>[],claim:async()=>null,target:async()=>null,finish:async()=>true};};
  let config = null;
  const cron = pulseCron({secret:()=> 'synthetic-secret',vapid:()=>config,store,sender:()=>async()=>{assert.fail('no sends');}});
  const cronReq = (method, auth) => new Request(`${origin}/api/pulse/cron`,{method,headers:auth?{authorization:auth}:{}});
  assert.equal((await cron(cronReq('GET'))).status,401);
  assert.equal((await cron(cronReq('POST','Bearer incorrect'))).status,401);
  assert.equal((await cron(cronReq('GET','Bearer synthetic-secret'))).status,503);
  assert.equal(reads,0);
  config = vapid;
  for (const method of ['GET','POST']) assert.equal((await cron(cronReq(method,'Bearer synthetic-secret'))).status,200);
  assert.equal(reads,2);
});
