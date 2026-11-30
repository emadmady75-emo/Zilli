import { test } from 'node:test';
import assert from 'node:assert/strict';
import { messageDays, mergeMessages, emptyTimeline, receiveLatest, receiveOlder, bridgeLatest } from '../src/lib/timeline/messages.ts';
import { messagesHandler } from '../src/app/api/messages/handlers.ts';

const id=n=>`31000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const row=(n,created_at='2026-05-18T21:59:59.123456+00:00')=>({id:id(n),created_at,role:'assistant',content:`Synthetic ${n}`,mood_tag:'neutral'});
const mark=({created_at,id})=>({created_at,id});
const page=(messages,nextCursor=null)=>({messages,nextCursor});

test('latest and live rows merge without losing previously loaded history or re-opening exhausted pages',()=>{
  const [one,two,three,four,five]=[1,2,3,4,5].map(n=>row(n));
  const original=receiveLatest(emptyTimeline,page([three,four],mark(three)));
  const part=receiveOlder(original,mark(three),page([two,three],mark(two)));
  const pulse=receiveLatest(part,page([four,five],mark(four)));
  assert.deepEqual(pulse,{...page([two,three,four,five],mark(two)),loaded:true});
  assert.equal(receiveOlder(pulse,mark(three),page([one])),pulse,'ignore a stale page');
  assert.equal(receiveOlder(emptyTimeline,mark(two),page([one])),emptyTimeline,'ignore a response after wipe');
  const exhausted=receiveOlder(pulse,mark(two),page([one]));
  assert.deepEqual(receiveLatest(exhausted,page([four,five],mark(four))),exhausted);
  assert.deepEqual(mergeMessages(pulse.messages,[five,one,five]),[one,two,three,four,five]);
});

test('merge orders by sub-millisecond timestamps before UUID, independently of UTC offset',()=>{
  const a=row(9,'2026-05-18T21:59:59.123455+00:00');
  const b=row(1,'2026-05-19T00:59:59.123456+03:00');
  const c=row(2);
  assert.deepEqual(mergeMessages([b],[c,a]),[a,b,c]);
});

test('a refresh spanning multiple new pages fills the gap without moving the older cursor',async()=>{
  const [one,two,three,four,five,six]=[1,2,3,4,5,6].map(n=>row(n));
  const loaded=receiveLatest(emptyTimeline,page([two,three],mark(two)));
  const latest=await bridgeLatest(page([six],mark(six)),mark(three),async cursor=>{
    if (cursor.id===six.id) return page([four,five],mark(four));
    assert.deepEqual(cursor,mark(four));
    return page([one,two,three]);
  });
  assert.deepEqual(receiveLatest(loaded,latest),{...page([two,three,four,five,six],mark(two)),loaded:true});
});

test('day dividers follow the supplied time zone and localize labels without duplicating a day',()=>{
  const before=row(1,'2026-05-18T20:59:59.999999Z');
  const after=row(2,'2026-05-18T21:00:00Z');
  const afterAgain=row(3,'2026-05-18T22:00:00Z');
  const rows=[before,after,afterAgain];
  const cairo=messageDays(rows,'ar','Africa/Cairo');
  assert.deepEqual(cairo.map(x=>x.day?.date??null),['2026-05-18','2026-05-19',null]);
  assert.equal(cairo[1].day.label,new Intl.DateTimeFormat('ar',{timeZone:'Africa/Cairo',dateStyle:'long'}).format(new Date(after.created_at)));
  assert.deepEqual(messageDays(rows,'en','UTC').map(x=>x.day?.date??null),['2026-05-18',null,null]);
});

const endpoint='http://localhost/api/messages';
test('history route passes literal cursor precision and returns a private page',async()=>{
  const message=row(1);
  const cursor=mark(message);
  const query=new URLSearchParams({beforeAt:cursor.created_at,beforeId:cursor.id});
  const read=messagesHandler(async actual=>{assert.deepEqual(actual,cursor);return page([message]);});
  const response=await read(new Request(`${endpoint}?${query}`));
  assert.equal(response.status,200);
  assert.equal(response.headers.get('cache-control'),'private, no-store');
  assert.deepEqual(await response.json(),{...page([message]),hasMore:false});
});

test('history API accepts one compact before cursor and a bounded page size',async()=>{
  const message=row(1), cursor=mark(message);
  const before=Buffer.from(JSON.stringify(cursor)).toString('base64url');
  const read=messagesHandler(async (actual,limit)=>{assert.deepEqual(actual,cursor);assert.equal(limit,12);return page([message],cursor);});
  const response=await read(new Request(`${endpoint}?before=${before}&limit=12`));
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{...page([message],cursor),hasMore:true});
  assert.equal((await read(new Request(`${endpoint}?limit=101`))).status,400);
});

test('labels today and yesterday in the browser-local calendar',()=>{
  const rows=[row(1,'2026-05-18T21:30:00Z'),row(2,'2026-05-19T21:00:00Z')];
  const now=new Date('2026-05-19T21:01:00Z');
  assert.deepEqual(messageDays(rows,'ar','Africa/Cairo',now).map(x=>x.day?.label),['أمس','اليوم']);
  assert.deepEqual(messageDays(rows,'en','Africa/Cairo',now).map(x=>x.day?.label),['Yesterday','Today']);
});

test('history route rejects malformed cursors, denies unsigned reads and hides backend errors',async()=>{
  let reads=0;
  const read=messagesHandler(async cursor=>{reads++;assert.equal(cursor,null);return null;});
  for (const query of [
    'beforeAt=2026-05-18T21%3A59%3A59Z',
    `beforeAt=2026-02-30T21%3A59%3A59Z&beforeId=${id(1)}`,
    `beforeAt=2026-05-18T21%3A59%3A59Z&beforeId=bad`,
    `beforeAt=2026-05-18T21%3A59%3A59Z&beforeId=${id(1)}&beforeId=${id(2)}`,
  ]) assert.equal((await read(new Request(`${endpoint}?${query}`))).status,400);
  assert.equal(reads,0);
  const denied=await read(new Request(endpoint));
  assert.equal(denied.status,401);
  assert.equal(denied.headers.get('cache-control'),'private, no-store');
  assert.equal(reads,1);
  const failed=await messagesHandler(async()=>{throw new Error('private diagnostic');})(new Request(endpoint));
  assert.equal(failed.status,503);
  assert.deepEqual(await failed.json(),{code:'unavailable'});
});
