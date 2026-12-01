import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {parseVoiceSummaryCard} from '../src/lib/voice/summary-card.ts';
import {voiceSummaryHandler} from '../src/lib/voice/summary-handler.ts';

const origin='https://app.example.test', callId=randomUUID(), owner=randomUUID(), exchangeA=randomUUID(), exchangeB=randomUUID(), capture=randomUUID();
const card={version:1,title:'Workshop plan',durationMs:33000,bullets:['Agree on a venue.','Send the agenda.']};
const message={id:randomUUID(),role:'assistant',mood_tag:'call_summary',content:JSON.stringify(card),created_at:'2026-01-01T12:00:00Z',attachments:[]};
const request=(data={callId,durationMs:33000},customOrigin=origin)=>new Request(`${origin}/api/voice/summary`,{method:'POST',headers:{origin:customOrigin},body:JSON.stringify(data)});
const normal=[{id:exchangeA,user:'I will send the agenda on Friday.',assistant:'The venue is confirmed.'},{id:exchangeB,user:'Keep it short.',assistant:'One page will do.'}];
const ready={status:'ready',capture,language:'en',companionName:'Nour',exchanges:normal};

test('the timeline parser accepts only a bounded versioned summary card',()=>{
  assert.deepEqual(parseVoiceSummaryCard(message.content),card);
  for (const bad of [null,'broken',JSON.stringify({...card,version:2}),JSON.stringify({...card,bullets:['One']}),JSON.stringify({...card,bullets:[...card.bullets,'<script>']}),JSON.stringify({...card,durationMs:-1}),JSON.stringify({...card,transcript:[]})]) assert.equal(parseVoiceSummaryCard(bad),null);
});

test('summary sends only canonical safe exchanges to the provider and saves a validated card',async()=>{
  const post=voiceSummaryHandler(async()=>({
    owner,
    prepare:async requested=>{assert.equal(requested,callId);return {...ready,exchanges:[...normal,{id:randomUUID(),user:'[Private vault request]',assistant:'synthetic vault contents'},{id:randomUUID(),user:'Private lookup',assistant:'[Live search reply — shown in this session]'},{id:randomUUID(),user:'save to my vault: Gate: synthetic secret',assistant:'Saved.'}]};},
    summarize:async input=>{assert.deepEqual(input.exchanges,normal);assert.equal(input.language,'en');return {...card,nextStepSourceIds:[exchangeA,crypto.randomUUID(),exchangeA],version:undefined,durationMs:undefined};},
    commit:async (ownerId,requested,token,canonical,nextSteps)=>{assert.equal(ownerId,owner);assert.equal(requested,callId);assert.equal(token,capture);assert.deepEqual(canonical,card);assert.deepEqual(nextSteps,[exchangeA]);return {status:'saved',message};},
  }),()=>origin);
  const res=await post(request());
  assert.equal(res.status,200);
  assert.deepEqual(await res.json(),{message});
});

test('short, anonymous, cross-origin or forged requests do not call the model',async()=>{
  const post=voiceSummaryHandler(async()=>({owner,prepare:async()=>({status:'insufficient'}),summarize:async()=>assert.fail('no model'),commit:async()=>assert.fail('no write')}),()=>origin);
  assert.equal((await post(request())).status,204);
  assert.equal((await post(request({callId,durationMs:1,transcript:[]}))).status,400);
  assert.equal((await post(request({callId,durationMs:1,nextSteps:[]}))).status,400);
  assert.equal((await post(request({callId,durationMs:1},'https://elsewhere.example.test'))).status,403);
  assert.equal((await voiceSummaryHandler(async()=>null,()=>origin)(request())).status,401);
});

test('repeat summaries return the stored card without a provider call',async()=>{
  const post=voiceSummaryHandler(async()=>({owner,prepare:async()=>({status:'existing',message}),summarize:async()=>assert.fail('no model'),commit:async()=>assert.fail('no write')}),()=>origin);
  assert.deepEqual(await (await post(request())).json(),{message});
});

test('the summary response projects only normal timeline fields',async()=>{
  const post=voiceSummaryHandler(async()=>({owner,prepare:async()=>({status:'existing',message:{...message,user_id:owner,privateTranscript:'omitted'}}),summarize:async()=>null,commit:async()=>null}),()=>origin);
  assert.deepEqual(await (await post(request())).json(),{message});
});

test('provider failures, invalid output and a stale capture never create a card',async()=>{
  const post=model=>voiceSummaryHandler(async()=>({owner,prepare:async()=>ready,summarize:model,commit:async()=>assert.fail('no write')}),()=>origin);
  assert.equal((await post(async()=>{throw Error('synthetic provider error');})(request())).status,503);
  assert.equal((await post(async()=>({title:'Bad card',bullets:['One']}))(request())).status,503);
  const stale=voiceSummaryHandler(async()=>({owner,prepare:async()=>ready,summarize:async()=>({title:card.title,bullets:card.bullets,nextStepSourceIds:[]}),commit:async()=>({status:'stale'})}),()=>origin);
  assert.equal((await stale(request())).status,409);
});
