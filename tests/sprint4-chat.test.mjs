import assert from 'node:assert/strict';
import test from 'node:test';
import { exactLocalTime, isLocalClockQuestion } from '../src/lib/ai/local-context.ts';
import { soul } from '../src/lib/ai/soul.ts';
import { providerConfig, streamWaterfall } from '../src/lib/ai/providers.ts';

const persona={nickname:'عماد',name:'نور',gender:'female',userGender:'male',language:'ar'};
test('the device timezone and recent ISO time provide Cairo date rollover; stale client times do not override the server',()=>{
  const now=new Date('2026-11-26T22:30:32Z');
  const clock=exactLocalTime('Africa/Cairo','2026-11-26T22:30:00.000Z',now);
  assert.equal(clock.english,'Friday, November 27, 2026 at 12:30:00 AM');
  assert.equal(exactLocalTime('invalid','2000-01-01T00:00:00.000Z',now).english,'Friday, November 27, 2026 at 12:30:32 AM');
  assert.equal(isLocalClockQuestion('الساعة كام دلوقتي في القاهرة؟','Africa/Cairo'),true);
  assert.equal(isLocalClockQuestion('what time is it in Tokyo?','Africa/Cairo'),false);
  assert.match(soul(persona,false,undefined,clock),/^CURRENT EXACT LOCAL TIME FOR USER: Friday, November 27, 2026 at 12:30:00 AM \(Africa\/Cairo\)\./);
  assert.match(soul(persona,false),/مبهورة/);
  assert.match(soul(persona,false),/two of every three/i);
});
const candidate=(model)=>({...providerConfig({AI_PROVIDER:'openai_compatible',AI_BASE_URL:'http://localhost:9999/v1',AI_MODEL:model}).config});
const event=(text)=>`data: ${JSON.stringify({choices:[{delta:{content:text}}]})}\n\n`;
test('midstream recovery resets the partial reply and reports only the final provider/model',async()=>{
  const calls=[], events=[];
  for await(const e of streamWaterfall([candidate('broken'),candidate('working')],'system',[{role:'user',content:'hello'}],new AbortController().signal,{recoverAfterOutput:true,reportModel:true,send:async(_,req)=>{
    const {model}=JSON.parse(req.body);calls.push(model);
    return new Response(model==='broken'?event('[[MOOD:anchor]]\nDiscard me'):event('new answer')+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  }}))events.push(e);
  assert.deepEqual(calls,['broken','working']);
  assert.deepEqual(events.map(e=>e.type),['mood','delta','reset','mood','delta','model']);
  assert.equal(events.at(-1).model,'working');
});
