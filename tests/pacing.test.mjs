import test from 'node:test';
import assert from 'node:assert/strict';
import { replyPacer } from '../src/lib/ai/pacing.ts';
function clock(){let now=0;let id=0;const jobs=new Map();return {now:()=>now,schedule:(fn,ms)=>{jobs.set(++id,{fn,at:now+ms});return id;},cancel:k=>jobs.delete(k),advance:(to)=>{while(true){const item=[...jobs].sort((a,b)=>a[1].at-b[1].at)[0];if(!item || item[1].at>to)break;const [key,{fn,at}]=item;jobs.delete(key);now=at;fn();}now=to;}};}

test('fast response waits at least 1.8 seconds, then drains in multiple frames before done',async()=>{
  for(const sample of [0,.5,1]){
    const time=clock(),abort=new AbortController(),frames=[];
    const pacer=replyPacer(abort.signal,text=>frames.push([time.now(),text]),time,sample);
    const reply='أهلًا بيكي 👋 '.repeat(32);
    pacer.push(reply);
    let finished=false;const result=pacer.finish().then(()=>{finished=true;});
    time.advance(1799);assert.deepEqual(frames,[]);
    time.advance(2500);assert.ok(frames.length>0);assert.ok(frames[0][0]>=1800 && frames[0][0]<=2500);
    assert.notEqual(frames[0][1],reply);assert.equal(finished,false);
    time.advance(10_000);await result;assert.equal(frames.map(f=>f[1]).join(''),reply);
  }
});
test('slow provider is not delayed again; abort clears buffered text and settles the drain',async()=>{
  const time=clock(),abort=new AbortController(),frames=[];
  const pacer=replyPacer(abort.signal,text=>frames.push([time.now(),text]),time,0);
  time.advance(3000);pacer.push('وصلنا'.repeat(20));time.advance(3070);
  assert.ok(frames.length);assert.ok(frames[0][0]<=3070);
  const finished=pacer.finish();abort.abort();const n=frames.length;
  time.advance(20_000);await finished;assert.equal(frames.length,n);
});
