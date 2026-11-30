import test from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { createPushSender } from '../src/lib/pulse/sender.ts';

const browser = createECDH('prime256v1');
const vapid = createECDH('prime256v1');
const publicKey = vapid.generateKeys('base64url');
const scalar = vapid.getPrivateKey();
const config = {subject:'mailto:synthetic@example.test',publicKey,privateKey:Buffer.concat([Buffer.alloc(32-scalar.length),scalar]).toString('base64url')};
const sub = {endpoint:'https://fcm.googleapis.com/fcm/send/synthetic',p256dh:browser.generateKeys('base64url'),auth:randomBytes(16).toString('base64url')};

test('Sender encrypts a locale-only message and pins it to a validated IPv4 address', async () => {
  const sender=createPushSender(config,{
    resolve:async host=>{assert.equal(host,'fcm.googleapis.com');return ['8.8.8.8'];},
    post:async (endpoint,address,details)=>{
      assert.equal(endpoint.hostname,'fcm.googleapis.com');
      assert.equal(address,'8.8.8.8');
      assert.equal(details.headers['Content-Encoding'],'aes128gcm');
      assert.match(details.headers.Authorization,/^vapid /);
      assert.ok(details.body.length>16);
      assert.doesNotMatch(details.body.toString(),/language/);
      return 201;
    },
  });
  assert.equal(await sender(sub,'en'),'sent');
});

test('Sender blocks private DNS results and does not redirect or retry', async () => {
  let requests=0;
  const rejected=createPushSender(config,{resolve:async()=>['127.0.0.1','8.8.8.8'],post:async()=>{requests++;return 201;}});
  assert.equal(await rejected(sub,'ar'),'failed');
  assert.equal(requests,0);
  const make=(code)=>createPushSender(config,{resolve:async()=>['8.8.8.8'],post:async()=>{requests++;return code;}});
  assert.equal(await make(302)(sub,'en'),'failed');
  assert.equal(await make(410)(sub,'en'),'expired');
  assert.equal(requests,2);
});
