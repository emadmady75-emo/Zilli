import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../public/sw.js',import.meta.url),'utf8');
const setup = (clients = []) => {
  const handlers = new Map();
  const notifications = [];
  const opened = [];
  const self = {
    addEventListener:(name, cb)=>handlers.set(name, cb),
    registration:{showNotification:async(title,options)=>notifications.push(JSON.parse(JSON.stringify({title,...options})))},
    location:{origin:'https://mared.example.test'},
    clients:{matchAll:async()=>clients,openWindow:async url=>opened.push(url)},
  };
  runInNewContext(source,{self,URL});
  const event = async (name, props) => {
    let handler;
    handlers.get(name)({...props,waitUntil(promise){handler=promise;}});
    await handler;
  };
  return {event, notifications, opened};
};

test('Service worker uses fixed, generic text and only honors locale', async () => {
  const {event,notifications} = setup();
  await event('push',{data:{json:()=>({language:'en',body:'private body',title:'private title',url:'https://elsewhere.test/'})}});
  await event('push',{data:{json:()=>{throw new Error('Not JSON');}}});
  assert.equal(notifications.length,2);
  assert.equal(notifications[0].title,'Zilli');
  assert.equal(notifications[0].body,'Open Zilli for a check-in.');
  assert.equal(notifications[1].title,'Zilli');
  assert.equal(notifications[1].body,'افتح Zilli علشان ظلّك يطمن عليك.');
  assert.deepEqual(notifications.map(({tag,icon})=>[tag,icon]),[
    ['mared-pulse','/icons/icon-192.png'],['mared-pulse','/icons/icon-192.png'],
  ]);
  assert.doesNotMatch(JSON.stringify(notifications),/private|elsewhere/);
});

test('Service worker clicks only open the same-origin Pulse marker', async () => {
  const {event,opened} = setup();
  let closed = false;
  await event('notificationclick',{notification:{tag:'mared-pulse',data:{url:'https://elsewhere.test/'},close(){closed=true;}}});
  assert.equal(closed,true);
  assert.deepEqual(opened,['https://mared.example.test/?pulse=1']);
});

test('Service worker focuses an existing same-origin workspace without reloading its draft', async () => {
  const calls = [];
  const {event,opened} = setup([
    {url:'https://wrong.example.test/',focus:async()=>calls.push('wrong')},
    {url:'https://mared.example.test/login',focus:async()=>calls.push('wrong')},
    {url:'https://mared.example.test/',focus:async()=>calls.push('focus'),postMessage:data=>calls.push(data.type)},
  ]);
  await event('notificationclick',{notification:{tag:'mared-pulse',close(){}}});
  assert.deepEqual(calls,['focus','mared:pulse']);
  assert.deepEqual(opened,[]);
});
