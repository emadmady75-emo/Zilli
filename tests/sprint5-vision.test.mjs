import assert from 'node:assert/strict';
import test from 'node:test';
import * as ai from '../src/lib/ai/providers.ts';

const nativeHost = 'generativelanguage.googleapis.com';
const inlineData = ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'].map(mimeType => ({mimeType,data:'AQI='}));
const turns = [
  {role:'user',content:'Earlier question'},
  {role:'assistant',content:'Earlier answer'},
  {role:'user',content:'What should I do next?',inlineData},
];
const {configs} = ai.waterfallConfig({
  GEMINI_API_KEY:'fixture', GROQ_API_KEY:'fixture', OPENROUTER_API_KEY:'fixture',
  AI_FALLBACK_ORDER:'groq,gemini,openrouter',
});
const [groq, gemini, flashLite, openRouter] = configs;
const sse = (text, finishReason='STOP') => new Response(
  `data: ${JSON.stringify({candidates:[{content:{parts:[{text}]},finishReason}]})}\n\n`,
  {headers:{'content-type':'text/event-stream'}},
);
const read = async (stream, events=[]) => { for await (const event of stream) events.push(event); return events; };
const model = url => url.pathname.split('/').at(-1).split(':')[0];
const signal = () => new AbortController().signal;
const request = (candidates, send, options={}, input=turns) =>
  ai.streamWaterfall(candidates,'screenshot prompt',input,signal(),{send,reportModel:true,...options});
const unavailable = error => error instanceof ai.ProviderError && error.code==='vision_unavailable';

test('a multimodal turn keeps native inlineData on the current user and bypasses text-only providers and live search', async () => {
  const calls=[];
  const events=await read(request(configs, async (url, req) => {
    calls.push({url,body:JSON.parse(req.body)});
    return url.hostname===nativeHost?sse('[[MOOD:copilot]]\nTry the visible Retry button.'):new Response(null,{status:400});
  }, {live:true,grounding:true,groundedSystem:'different prompt'}));
  assert.equal(calls.length,1);
  assert.equal(calls[0].url.hostname,nativeHost);
  assert.equal(calls[0].url.searchParams.get('alt'),'sse');
  assert.equal(calls[0].body.tools,undefined);
  assert.match(calls[0].body.systemInstruction.parts[0].text,/^screenshot prompt/);
  assert.deepEqual(calls[0].body.contents,[
    {role:'user',parts:[{text:turns[0].content}]},
    {role:'model',parts:[{text:turns[1].content}]},
    {role:'user',parts:[{text:turns[2].content},...inlineData.map(part=>({inlineData:part}))]},
  ]);
  assert.deepEqual(events,[{type:'mood',mood:'copilot'},{type:'delta',text:'Try the visible Retry button.'},{type:'model',model:gemini.model,provider:'Gemini'}]);
});

test('vision retries once per upstream and sends identical parts to the fallback Gemini model', async () => {
  const calls=[];
  const events=await read(request(configs, async (url, req) => {
    const name=model(url);
    calls.push({host:url.hostname,model:name,body:req.body});
    return name===flashLite.model?sse('Recovered'):new Response(null,{status:503});
  }));
  assert.deepEqual(calls.map(call=>[call.host,call.model]),[[nativeHost,gemini.model],[nativeHost,gemini.model],[nativeHost,flashLite.model]]);
  assert.equal(new Set(calls.map(call=>JSON.stringify(JSON.parse(call.body).contents))).size,1);
  assert.deepEqual(JSON.parse(calls[2].body).contents.at(-1).parts.slice(1),inlineData.map(part=>({inlineData:part})));
  assert.deepEqual(events.at(-1),{type:'model',model:flashLite.model,provider:'Gemini'});
});

test('vision does not accept a text-only client, an unconfigured Gemini, or a mislabeled Gemini endpoint', async () => {
  const candidates=[groq,openRouter,{...gemini,apiKey:''},{...gemini,base:openRouter.base}];
  const calls=[];
  const send=async url=>{calls.push(url.hostname);return new Response(null,{status:400});};
  await assert.rejects(read(request(candidates,send)),unavailable);
  for (const config of candidates) await assert.rejects(read(ai.streamReply(config,'system',turns,signal(),send)),unavailable);
  assert.deepEqual(calls,[]);
});

test('exhausting both Gemini models surfaces vision_unavailable without trying a text-only provider', async () => {
  const calls=[], events=[];
  await assert.rejects(read(request(configs,async url=>{
    calls.push([url.hostname,model(url)]);
    return new Response(null,{status:401});
  }),events),unavailable);
  assert.deepEqual(calls,[[nativeHost,gemini.model],[nativeHost,flashLite.model]]);
  assert.deepEqual(events,[]);
});

test('invalid inline payloads and non-current inline parts are rejected before fetch', async () => {
  const calls=[];
  const send=async url=>{calls.push(url.hostname);return sse('must not be emitted');};
  const invalid=[
    [{...turns[0],inlineData},...turns.slice(1,-1),{role:'user',content:'No attachment here'}],
    [...turns.slice(0,-1),{role:'assistant',content:'Wrong role',inlineData}],
    [{role:'user',content:'Bad MIME',inlineData:[{mimeType:'text/plain',data:'AQI='}]}],
    [{role:'user',content:'Not base64',inlineData:[{mimeType:'image/png',data:'data:image/png;base64,AQI='}]}],
    [{role:'user',content:'Not base64',inlineData:[{mimeType:'image/png',data:'AQI'}]}],
    [{role:'user',content:'Not base64',inlineData:[{mimeType:'image/png',data:'AQI\n'}]}],
    [{role:'user',content:'Not an array',inlineData:null}],
  ];
  for (const input of invalid) await assert.rejects(read(request([gemini],send,{},input)),unavailable);
  assert.deepEqual(calls,[]);
});

test('vision midstream recovery resets before replacing a partial reply, and never resets to a text-only model', async () => {
  const events=[];
  const send=async url=>{
    assert.equal(url.hostname,nativeHost);
    return model(url)===gemini.model?sse('Partial reply',null):sse('Replacement');
  };
  const recovered=await read(request(configs,send,{recoverAfterOutput:true}));
  assert.deepEqual(recovered,[{type:'mood',mood:'copilot'},{type:'delta',text:'Partial reply'},{type:'reset'},
    {type:'mood',mood:'copilot'},{type:'delta',text:'Replacement'},{type:'model',model:flashLite.model,provider:'Gemini'}]);
  await assert.rejects(read(request([gemini,openRouter],send,{recoverAfterOutput:true}),events),unavailable);
  assert.deepEqual(events,[{type:'mood',mood:'copilot'},{type:'delta',text:'Partial reply'}]);
});

test('an overall vision deadline reports unavailability without attempting another host', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const calls=[];
  const result=read(request(configs,async url=>{
    calls.push(url.hostname);
    return new Promise(()=>{});
  }));
  await Promise.resolve();
  t.mock.timers.tick(48_000);
  await assert.rejects(result,unavailable);
  assert.deepEqual(calls,[nativeHost]);
});

test('caller cancellation keeps its reason instead of becoming a vision error', async () => {
  const abort=new AbortController();
  const reason=new Error('caller canceled');
  const calls=[];
  const result=read(ai.streamWaterfall(configs,'system',turns,abort.signal,{send:async url=>{
    calls.push(url.hostname);
    abort.abort(reason);
    return new Promise(()=>{});
  }}));
  await assert.rejects(result,error=>error===reason);
  assert.deepEqual(calls,[nativeHost]);
});

test('text requests keep their normal provider and do not serialize an empty inlineData array', async () => {
  const calls=[];
  const events=await read(request(configs,async (url,req)=>{
    calls.push({host:url.hostname,body:JSON.parse(req.body)});
    return new Response('data: {"choices":[{"delta":{"content":"Text answer"}}]}\n\ndata: [DONE]\n\n',
      {headers:{'content-type':'text/event-stream'}});
  },{},[{role:'user',content:'Text only',inlineData:[]}]));
  assert.equal(calls[0].host,groq.base.hostname);
  assert.deepEqual(calls[0].body.messages,[{role:'system',content:'screenshot prompt'},{role:'user',content:'Text only'}]);
  assert.equal(events.at(-1).provider,'Groq');
});
