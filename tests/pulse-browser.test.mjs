import test from 'node:test';
import assert from 'node:assert/strict';
import { enableBrowserPush, PushSetupError } from '../src/lib/pulse/browser.ts';

const old = {options:{applicationServerKey:Uint8Array.of(4,2,2).buffer}};
const fresh = {toJSON:()=>({endpoint:'synthetic'}),options:{applicationServerKey:Uint8Array.of(4,1,1).buffer}};
const vapid = 'BAEB';

test('Push setup requests permission before touching the service worker and is inert when denied', async () => {
  const calls = [];
  await assert.rejects(enableBrowserPush(vapid,{
    permission:async()=>{calls.push('permission');return 'denied';},
    manager:async()=>{calls.push('manager');throw new Error('unexpected');},
    save:async()=>{calls.push('save');},
  }), error=>error instanceof PushSetupError && error.code==='denied');
  assert.deepEqual(calls,['permission']);
});

test('Push enrollment persists a browser subscription only after explicit permission', async () => {
  const calls = [];
  const manager = {getSubscription:async()=>null,subscribe:async options=>{
    calls.push('subscribe');
    assert.equal(options.userVisibleOnly,true);
    assert.deepEqual(options.applicationServerKey,Uint8Array.of(4,1,1));
    return fresh;
  }};
  await enableBrowserPush(vapid,{
    permission:async()=>{calls.push('permission');return 'granted';},
    manager:async()=>{calls.push('manager');return manager;},
    save:async sub=>{calls.push('save');assert.equal(sub,fresh);},
  });
  assert.deepEqual(calls,['permission','manager','subscribe','save']);
});

test('Push setup rotates a stale VAPID subscription but keeps a matching one', async () => {
  for (const initial of [old,fresh]) {
    let rotations=0;
    let saves=0;
    const manager={
      getSubscription:async()=>({...initial,unsubscribe:async()=>{rotations++;return true;}}),
      subscribe:async()=>fresh,
    };
    await enableBrowserPush(vapid,{permission:async()=> 'granted',manager:async()=>manager,save:async()=>{saves++;}});
    assert.equal(rotations,initial===old?1:0);
    assert.equal(saves,1);
  }
});
