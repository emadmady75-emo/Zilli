import {test} from 'node:test';
import assert from 'node:assert/strict';
import {summarizeVoiceCall} from '../src/lib/voice/summary-model.ts';

const input={language:'ar',companionName:'نور',exchanges:[{id:'test-id',user:'أنا لازم أبعت الأجندة بكرة',assistant:'تمام. اتفقنا على المكان.'}]};
const answer={title:'خطة الورشة',bullets:['اتفقتوا على المكان.','الأجندة هتتبعت بكرة.'],nextStepSourceIds:['test-id']};
const sse=value=>new Response(`data: ${JSON.stringify(value)}\n\n`,{headers:{'content-type':'text/event-stream'}});

test('the Groq summary adapter asks for localized JSON and uses no additional data',async()=>{
  let calls=0;
  const value=await summarizeVoiceCall(input,{GROQ_API_KEY:'synthetic'},new AbortController().signal,async (url,init)=>{
    calls++;
    assert.equal(url.hostname,'api.groq.com');
    const payload=JSON.parse(init.body);
    assert.equal(payload.model,'llama-3.3-70b-versatile');
    assert.deepEqual(JSON.parse(payload.messages[1].content),input);
    assert.match(payload.messages[0].content,/Egyptian Arabic/);
    return sse({choices:[{delta:{content:JSON.stringify(answer)},finish_reason:'stop'}]});
  });
  assert.equal(calls,1);
  assert.deepEqual(value,answer);
});

test('invalid Groq content falls back to Gemini and never combines outputs',async()=>{
  const seen=[];
  const value=await summarizeVoiceCall(input,{GROQ_API_KEY:'synthetic',GROQ_MEMORY_FALLBACK_MODEL:'llama-3.3-70b-versatile',GEMINI_API_KEY:'synthetic'},new AbortController().signal,async url=>{
    seen.push(url.hostname);
    if (url.hostname==='api.groq.com') return sse({choices:[{delta:{content:'{"title":"Bad", "bullets":["One"]}'},finish_reason:'stop'}]});
    return sse({candidates:[{content:{parts:[{text:JSON.stringify(answer)}]},finishReason:'STOP'}]});
  });
  assert.deepEqual(seen,['api.groq.com','generativelanguage.googleapis.com']);
  assert.deepEqual(value,answer);
});
