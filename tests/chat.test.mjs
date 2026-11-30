import test from 'node:test';
import assert from 'node:assert/strict';
import { moodStream } from '../src/lib/ai/mood.ts';
import { soul } from '../src/lib/ai/soul.ts';
import { providerConfig, streamReply } from '../src/lib/ai/providers.ts';
import { fixture } from './supabase-fixture.mjs';
import { randomUUID } from 'node:crypto';
const collect=async v=>{const a=[];for await (const x of v) a.push(x);return a;};
const chunks=async function*(...a){yield* a;};

test('every split of the mood header and embedded tags stays invisible', async()=>{
  const source='[[MOOD:anchor]]\nأنا معاك [[MOOD:nudge]] هنا';
  for(let i=0;i<=source.length;i++){
    const events=await collect(moodStream(chunks(source.slice(0,i),source.slice(i))));
    assert.deepEqual(events[0],{type:'mood',mood:'anchor'});
    assert.equal(events.filter(e=>e.type==='delta').map(e=>e.text).join(''),'أنا معاك  هنا');
  }
  for (const input of ['ordinary text','[[MOOD:unknown]]ordinary text','ordinary text[[MOOD:unfinished']) {
    const events=await collect(moodStream(chunks(...input)));
    assert.equal(events[0].mood,'copilot');
    assert.equal(events.filter(e=>e.type==='delta').map(e=>e.text).join(''),'ordinary text');
  }
});

test('cafe persona addresses both genders independently without unsolicited disclosures',()=>{
  const prompt=soul({nickname:'عمدة',name:'نور',gender:'female',userGender:'male',language:'ar'},true,false);
  assert.match(prompt,/حاسة/);assert.match(prompt,/قولّي/);assert.match(prompt,/عمدة/);assert.match(prompt,/light question/i);
  assert.doesNotMatch(prompt,/provider|confidentiality|encryption|retention/i);
  const other=soul({nickname:'نور',name:'مارد',gender:'male',userGender:'female',language:'ar'},false,false);
  assert.match(other,/حاسس/);assert.match(other,/قوليلي/);assert.match(other,/at least two of every three/i);
});

test('both adapters stream a UTF-8 payload without thought text or browser credentials',async()=>{
  const sse=(...events)=>new Response(new ReadableStream({start(c){const raw=new TextEncoder().encode(events.map(x=>`data: ${typeof x==='string'?x:JSON.stringify(x)}\r\n\r\n`).join(''));for(const b of raw)c.enqueue(Uint8Array.of(b));c.close();}}),{headers:{'content-type':'text/event-stream'}});
  assert.equal(providerConfig({}).status,'missing_key');
  for(const provider of ['gemini','openai_compatible']){
    const config=providerConfig({AI_PROVIDER:provider,AI_API_KEY:'fixture-key',AI_MODEL:'fixture-model'});
    assert.equal(config.status,'ok');
    const text=await collect(streamReply(config.config,'system',[{role:'user',content:'رسالة'}],new AbortController().signal,async(url,req)=>{
      assert.doesNotMatch(String(url),/fixture-key/);assert.equal(req.redirect,'error');
      if(provider==='gemini') return sse({candidates:[{content:{parts:[{text:'hidden',thought:true},{text:'أهلا'}]}}]},{candidates:[{finishReason:'STOP'}]});
      return sse({choices:[{delta:{content:'أهلا'}}]},{choices:[{finish_reason:'stop',delta:{}}]},'[DONE]');
    }));
    assert.deepEqual(text,['أهلا']);
  }
});

test('one reserved turn per account, saved user is retryable, and wipe fences late replies',async()=>{
  const f=await fixture();const call=async(sql,p=[]) => (await f.db.query(sql,p)).rows[0].v;
  const begin=(id,mode,content=null)=>call('select public.begin_chat($1,$2,$3) v',[id,mode,content]);
  const finish=(id,content=null)=>call('select public.finish_chat($1,$2,$3) v',[id,content,'playful']);
  try {
    await f.db.exec("select public.complete_onboarding('QA','Mared','male','mared_classic','#6366F1','ar','dark',null)");
    const a=randomUUID(), b=randomUUID();
    assert.equal((await begin(a,'first_encounter')).status,'ok');
    assert.equal((await begin(b,'first_encounter')).status,'busy');
    assert.equal((await finish(a,'Cafe greeting')).mood_tag,'playful');
    assert.equal((await begin(b,'first_encounter')).status,'not_empty');
    assert.equal((await begin(b,'message','Hello')).message.content,'Hello');await finish(b);
    const c=randomUUID();assert.equal((await begin(c,'retry')).status,'ok');
    assert.equal(await call("select count(*)::int v from public.messages where role='user'"),1);
    await f.db.exec('select public.wipe_user_memory()');
    assert.equal(await finish(c,'Must not come back'),null);
    assert.equal(await call('select count(*)::int v from public.messages'),0);
    assert.equal((await begin(randomUUID(),'first_encounter')).status,'ok');
  } finally { await f.close(); }
});
