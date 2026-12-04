import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import * as ai from '../src/lib/ai/providers.ts';
import { parseSearchSuggestions } from '../src/lib/ai/live-search.ts';
import { sseData } from '../src/lib/ai/sse.ts';

const models = result => {
  assert.equal(result.status, 'ok');
  return result.configs.map(c => c.model);
};

test('named chat configuration orders Gemini, Groq and OpenRouter with exact defaults', () => {
  const env = {GEMINI_API_KEY:'gemini-fixture', GROQ_API_KEY:'groq-fixture', OPENROUTER_API_KEY:'router-fixture'};
  const result = ai.waterfallConfig(env);
  assert.deepEqual(models(result), ['gemini-2.5-flash', 'gemini-3.1-flash-lite', 'openai/gpt-oss-120b', 'openrouter/free']);
  assert.deepEqual(result.configs.map(c => c.base.host), ['generativelanguage.googleapis.com', 'generativelanguage.googleapis.com', 'api.groq.com', 'openrouter.ai']);
  assert.deepEqual(models(ai.waterfallConfig({...env,AI_FALLBACK_ORDER:'openrouter,gemini'})),['openrouter/free','gemini-2.5-flash','gemini-3.1-flash-lite']);
  assert.deepEqual(ai.waterfallConfig({...env,AI_FALLBACK_ORDER:'typo'}),{status:'invalid_config'});
  assert.deepEqual(models(ai.waterfallConfig({...env, GEMINI_MODEL:'primary-fixture', GEMINI_FALLBACK_MODEL:'fallback-fixture', GROQ_MODEL:'groq/override', OPENROUTER_MODEL:'router/override:free'})), ['primary-fixture','fallback-fixture','groq/override','router/override:free']);
});

test('waterfall preserves legacy config, validates configured models and reports missing keys', () => {
  assert.deepEqual(ai.waterfallConfig({}), {status:'missing_key'});
  assert.deepEqual(ai.waterfallConfig({AI_PROVIDER:'unknown'}), {status:'invalid_config'});
  assert.deepEqual(ai.waterfallConfig({GEMINI_API_KEY:'fixture', GEMINI_MODEL:'bad/model'}), {status:'invalid_config'});
  for (const env of [{AI_API_KEY:'fixture', AI_MODEL:'gemini-custom'}, {AI_API_KEY:'fixture'}, {AI_PROVIDER:'openai_compatible', AI_BASE_URL:'http://127.0.0.1:1234/v1', AI_MODEL:'local-fixture'}]) {
    assert.deepEqual(ai.waterfallConfig(env), {status:'ok',configs:[ai.providerConfig(env).config]});
  }
  assert.deepEqual(models(ai.waterfallConfig({AI_API_KEY:'fixture', GROQ_API_KEY:'fixture'})), ['gemini-3.1-flash-lite','openai/gpt-oss-120b']);
  assert.deepEqual(models(ai.waterfallConfig({GEMINI_API_KEY:'fixture', GEMINI_MODEL:'same', GEMINI_FALLBACK_MODEL:'same'})), ['same']);
});

test('memory picks small Groq, large Groq, then Flash-Lite and accepts the legacy Gemini key', () => {
  const selected = ai.memoryConfigs({GROQ_API_KEY:' groq-fixture ', AI_API_KEY:'gemini-fixture', AI_MODEL:'unrelated-chat-model', OPENROUTER_API_KEY:'not-for-memory'});
  assert.deepEqual(models(selected), ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'gemini-3.1-flash-lite']);
  assert.deepEqual(selected.configs.map(c => c.apiKey), ['groq-fixture','groq-fixture','gemini-fixture']);
  assert.deepEqual(ai.memoryConfigs({AI_PROVIDER:'openai_compatible', AI_API_KEY:'not-a-gemini-key'}), {status:'missing_key'});
  assert.deepEqual(models(ai.memoryConfigs({GROQ_API_KEY:'groq',GEMINI_API_KEY:'gemini',MEMORY_AI_PROVIDER:'gemini_fallback'})),['gemini-3.1-flash-lite']);
  assert.deepEqual(ai.memoryConfigs({GROQ_API_KEY:'groq',MEMORY_AI_PROVIDER:'off'}),{status:'missing_key'});
});

test('Google search suggestions allow verified Google links, with no remote markup or off-domain URLs',()=>{
  const sample=`<a href="javascript:alert(1)">bad</a><a href="https://www.google.com.bad.test/search">bad</a><a href="https://www.google.com/search?q=cairo&amp;hl=ar" onclick="evil()"><span>Cairo &amp; weather</span></a>`;
  assert.deepEqual(parseSearchSuggestions(sample),[{title:'Cairo & weather',url:'https://www.google.com/search?q=cairo&hl=ar'}]);
});

const signal = () => new AbortController().signal;
const turns = [{role:'user',content:'Hello'}];
const read = async (stream, events=[]) => { for await (const event of stream) events.push(event); return events; };
const sseHeaders = {'content-type':'text/event-stream'};
const frame = event => `data: ${typeof event==='string'?event:JSON.stringify(event)}\r\n\r\n`;
const sse = (...events) => new Response(events.map(frame).join(''), {headers:sseHeaders});
const chat = content => ({choices:[{delta:{content}}]});
const gemini = (text, fields={}) => ({candidates:[{content:{parts:[{text}]},...fields}]});
const chatConfigs = (env={}) => ai.waterfallConfig({GROQ_API_KEY:'fixture',OPENROUTER_API_KEY:'fixture',...env}).configs;
const request = (configs, send, options={}, abort=signal()) => ai.streamWaterfall(configs,'system',turns,abort,{...options,send});

test('leaving an SSE iterator does not wait for a sibling tee reader',async()=>{
  const encoder=new TextEncoder();
  const upstream=new ReadableStream({start(c){c.enqueue(encoder.encode('data: first\n\n'));}});
  const [client,sibling]=upstream.tee();
  const iterator=sseData(client);
  assert.equal((await iterator.next()).value,'first');
  try {
    const returned=await Promise.race([iterator.return().then(()=>true),new Promise(resolve=>setTimeout(()=>resolve(false),120))]);
    assert.equal(returned,true);
  } finally {await sibling.cancel();}
});

test('retries a transient upstream once per config then uses the next provider', async () => {
  const hosts=[];
  const events=await read(request(chatConfigs(), async url=>{
    hosts.push(url.hostname);
    if (url.hostname==='api.groq.com') return new Response(null,{status:429});
    return sse(chat('[[MOOD:playful]]Hi'), '[DONE]');
  }));
  assert.deepEqual(hosts,['api.groq.com','api.groq.com','openrouter.ai']);
  assert.deepEqual(events,[{type:'mood',mood:'playful'},{type:'delta',text:'Hi'}]);
});

test('models on the same upstream share its single transient retry budget', async () => {
  const attempts=[];
  const events=await read(request(chatConfigs({GEMINI_API_KEY:'fixture'}),async url=>{
    attempts.push(url.hostname==='generativelanguage.googleapis.com'?url.pathname.split('/').at(-1).split(':')[0]:url.hostname);
    if (url.hostname==='generativelanguage.googleapis.com') return new Response(null,{status:503});
    return sse(chat('Fallback'),'[DONE]');
  }));
  assert.deepEqual(attempts,['gemini-2.5-flash','gemini-2.5-flash','gemini-3.1-flash-lite','api.groq.com']);
  assert.equal(events.at(-1).text,'Fallback');
});

test('legacy keyless loopback recovers from HTTP 503 and streams a real SSE response', async t => {
  const requests=[];
  const server=createServer(async (req,res)=>{
    let body='';
    for await (const chunk of req) body+=chunk;
    requests.push({url:req.url,authorization:req.headers.authorization,body:JSON.parse(body)});
    if (requests.length===1) {res.writeHead(503);res.end();return;}
    res.writeHead(200,sseHeaders);
    res.write(frame(chat('[[MOOD:playful]]Lo')));
    res.end(frame(chat('cal'))+frame('[DONE]'));
  });
  server.listen(0,'127.0.0.1');
  t.after(()=>{server.close();server.closeAllConnections();});
  await once(server,'listening');
  const {configs}=ai.waterfallConfig({AI_PROVIDER:'openai_compatible',AI_BASE_URL:`http://127.0.0.1:${server.address().port}/v1`,AI_MODEL:'local-fixture'});
  const events=await read(ai.streamWaterfall(configs,'system',turns,signal()));
  assert.equal(events[0].mood,'playful');
  assert.equal(events.filter(e=>e.type==='delta').map(e=>e.text).join(''),'Local');
  assert.equal(requests.length,2);
  for (const req of requests) {
    assert.equal(req.url,'/v1/chat/completions');
    assert.equal(req.authorization,undefined);
    assert.equal(req.body.model,'local-fixture');
  }
});

test('auth failures skip retries, and successful mood-only attempts leak no discarded mood', async () => {
  const attempts=[];
  const events=await read(request(chatConfigs({GEMINI_API_KEY:'fixture'}), async (url, req)=>{
    const model=JSON.parse(req.body).model ?? url.pathname.split('/').at(-1).split(':')[0];
    attempts.push(model);
    if (model==='gemini-2.5-flash') return new Response(null,{status:401});
    if (model==='gemini-3.1-flash-lite') return sse(gemini(' [[MOOD:anchor]] \n ',{finishReason:'STOP'}));
    return sse(chat('[[MOOD:nudge]] Hello'), '[DONE]');
  }));
  assert.deepEqual(attempts,['gemini-2.5-flash','gemini-3.1-flash-lite','openai/gpt-oss-120b']);
  assert.deepEqual(events,[{type:'mood',mood:'nudge'},{type:'delta',text:'Hello'}]);
});

test('a truncated stream after visible content errors without retry or provider mixing', async () => {
  const events=[], attempts=[];
  await assert.rejects(read(request(chatConfigs(), async url=>{
    attempts.push(url.hostname); return sse(chat('[[MOOD:anchor]] Visible'));
  }),events),error=>error instanceof ai.ProviderError && error.code==='provider_failed');
  assert.deepEqual(events,[{type:'mood',mood:'anchor'},{type:'delta',text:'Visible'}]);
  assert.deepEqual(attempts,['api.groq.com']);
});

test('a deadline bounds even a fetch that ignores abort; the recovery attempt can reply', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const attempts=[];
  const result=read(request(chatConfigs(),async (_url,req)=>{
    attempts.push(req.signal);
    if (attempts.length===1) return new Promise(()=>{});
    return sse(chat('Recovered'), '[DONE]');
  }));
  await Promise.resolve();
  t.mock.timers.tick(15_000);
  assert.deepEqual(await result,[{type:'mood',mood:'copilot'},{type:'delta',text:'Recovered'}]);
  assert.equal(attempts.length,2);
  assert.equal(attempts[0].aborted,true);
});

test('caller abort cancels a stalled body and never retries or emits stale mood', async () => {
  const abort=new AbortController(), events=[], attempts=[];
  const encoder=new TextEncoder();
  let markRead;
  const reading=new Promise(resolve=>{markRead=resolve;});
  let canceled=false;
  const result=read(request(chatConfigs(),async url=>{
    attempts.push(url.hostname);
    return new Response(new ReadableStream({
      start(c){c.enqueue(encoder.encode(frame(chat('[[MOOD:anchor]]'))));},
      pull(){markRead();},
      cancel(){canceled=true;},
    }),{headers:sseHeaders});
  },{},abort.signal),events);
  await reading;
  const reason=new Error('client canceled');
  abort.abort(reason);
  await assert.rejects(result,error=>error===reason);
  assert.deepEqual(events,[]);
  assert.deepEqual(attempts,['api.groq.com']);
  assert.equal(canceled,true);
});

test('a pre-aborted or empty waterfall does not send requests', async () => {
  const abort=new AbortController(), reason=new Error('already canceled');
  abort.abort(reason);
  const send=async()=>{assert.fail('must not send');};
  await assert.rejects(read(request(chatConfigs(),send,{},abort.signal)),error=>error===reason);
  await assert.rejects(read(request([],send)),error=>error instanceof ai.ProviderError && error.code==='provider_failed');
});

test('live search detection catches English and Egyptian Arabic requests without flagging ordinary conversation', () => {
  for (const query of ['What is the weather in Cairo today?', 'What time is it in Cairo?', 'Who is the current president of France?', 'Who won the match last night?', 'Please search the web for a reference', 'ابحث على الإنترنت عن المصدر', 'إيه أخبار الطقس في القاهرة النهاردة؟', 'سعر الدولار كام دلوقتي؟', 'آخر أخبار مصر']) assert.equal(ai.needsLiveSearch(query),true,query);
  for (const query of ['I felt lonely today.', 'I got good news today!', 'What should I cook today?', 'Tell me a story about the weather.', 'Explain how exchange rates work.', 'انا متضايق النهارده', 'جالي خبر حلو النهارده', 'إيه رأيك نطبخ إيه النهارده؟', 'احكيلي قصة عن المطر']) assert.equal(ai.needsLiveSearch(query),false,query);
});

test('only explicitly opted-in live Gemini requests carry the Google Search tool; ungrounded live prompts admit limits', async () => {
  const configs=chatConfigs({GEMINI_API_KEY:'fixture'});
  for (const [config,options] of [[configs[0],{}],[configs[0],{grounding:true}],[configs[0],{live:true}],[configs[2],{live:true,grounding:true}]]) {
    const events=await read(request([config],async (_url,req)=>{
      const body=JSON.parse(req.body);
      assert.equal(body.tools,undefined);
      const prompt=body.systemInstruction?.parts[0].text ?? body.messages[0].content;
      if (options.live) {
        assert.match(prompt,/cannot verify/i);
        assert.match(prompt,/do not guess/i);
      } else assert.equal(prompt,'system');
      return config.provider==='gemini'?sse(gemini('Reply',{finishReason:'STOP'})):sse(chat('Reply'),'[DONE]');
    },options));
    assert.equal(events.at(-1).text,'Reply');
  }
});

test('grounded Gemini buffers text until a completed response provides real web sources', async () => {
  const [config]=chatConfigs({GEMINI_API_KEY:'fixture'});
  const events=[], encoder=new TextEncoder();
  let push, close, reached;
  const reading=new Promise(resolve=>{reached=resolve;});
  const stream=new ReadableStream({
    start(c){push=x=>c.enqueue(encoder.encode(frame(x)));close=()=>c.close();push(gemini('[[MOOD:anchor]] Confirmed.'));},
    pull(){reached();},
  });
  const result=read(request([config], async (_url,req)=>{
    const body=JSON.parse(req.body);
    assert.deepEqual(body.tools,[{google_search:{}}]);
    assert.equal(body.toolConfig,undefined);
    return new Response(stream,{headers:sseHeaders});
  },{live:true,grounding:true}),events);
  await reading;
  await new Promise(resolve=>setImmediate(resolve));
  const beforeMetadata=[...events];
  push({candidates:[{finishReason:'STOP',groundingMetadata:{webSearchQueries:['sample'],groundingChunks:[
    {web:{title:'  First Source  ',uri:'https://example.org/report'}},
    {web:{title:'Duplicate',uri:'https://example.org/report'}},
    {web:{title:'Unsafe',uri:'javascript:alert(1)'}},
    {web:{title:'Credentials',uri:'https://user:pass@example.net/'}},
    {retrievedContext:{title:'Not a web citation',uri:'https://example.com/docs'}},
  ]}}]});
  close();
  await result;
  assert.deepEqual(beforeMetadata,[]);
  assert.deepEqual(events,[{type:'mood',mood:'anchor'},{type:'delta',text:'Confirmed.'},{type:'sources',sources:[{title:'First Source',url:'https://example.org/report'}]}]);
});

test('missing grounding evidence discards Gemini claims and uses an honest non-grounded provider', async () => {
  const hosts=[];
  const events=await read(request(chatConfigs({GEMINI_API_KEY:'fixture'}),async (url,req)=>{
    hosts.push(url.hostname);
    if (url.hostname==='generativelanguage.googleapis.com') {
      return sse(gemini('[[MOOD:anchor]] Unverified claim',{finishReason:'STOP',groundingMetadata:{webSearchQueries:['query']}}));
    }
    const {messages,tools}=JSON.parse(req.body);
    assert.match(messages[0].content,/cannot verify/i);
    assert.equal(tools,undefined);
    return sse(chat('[[MOOD:copilot]] I cannot verify that live.'),'[DONE]');
  },{live:true,grounding:true}));
  assert.deepEqual(hosts,['generativelanguage.googleapis.com','generativelanguage.googleapis.com','api.groq.com']);
  assert.deepEqual(events,[{type:'mood',mood:'copilot'},{type:'delta',text:'I cannot verify that live.'}]);
});

test('search sends only its latest prompt and returns official suggestions with its sources',async()=>{
  const [config]=chatConfigs({GEMINI_API_KEY:'fixture'});
  const events=await read(ai.streamWaterfall([config],'<user_memory>Private fixture</user_memory>',[
    {role:'user',content:'Previous private text'},{role:'assistant',content:'Old reply'},{role:'user',content:'Latest weather?'}
  ],signal(),{live:true,grounding:true,send:async(_url,req)=>{
    const payload=JSON.parse(req.body);
    assert.equal(payload.contents.length,1);
    assert.equal(payload.contents[0].parts[0].text,'Latest weather?');
    assert.doesNotMatch(req.body,/Private fixture|Previous private text|Old reply/i);
    return sse(gemini('Confirmed',{finishReason:'STOP',groundingMetadata:{
      groundingChunks:[{web:{title:'Source',uri:'https://example.org/report'}}],
      searchEntryPoint:{renderedContent:'<a href="https://www.google.com/search?q=weather">weather</a>'}
    }}));
  }}));
  assert.deepEqual(events.at(-1),{type:'sources',sources:[{title:'Source',url:'https://example.org/report'}],suggestions:[{title:'weather',url:'https://www.google.com/search?q=weather'}]});
});

test('grounded-only waterfall fails closed on missing or incomplete evidence', async () => {
  const [config]=chatConfigs({GEMINI_API_KEY:'fixture'});
  for (const metadata of [{finishReason:'STOP'},{groundingMetadata:{groundingChunks:[{web:{uri:'https://example.org'}}]}}]) {
    const events=[];
    await assert.rejects(read(request([config],async()=>sse(gemini('Do not publish',metadata)),{live:true,grounding:true}),events),error=>error instanceof ai.ProviderError);
    assert.deepEqual(events,[]);
  }
});

test('grounded quota exhaustion tries each Gemini model once and returns a dedicated retryable error', async () => {
  const calls=[];
  const send=async (url,req)=>{
    calls.push(url.pathname);
    assert.deepEqual(JSON.parse(req.body).tools,[{google_search:{}}]);
    return Response.json({error:{status:'RESOURCE_EXHAUSTED',message:'private details'}},{status:429});
  };
  await assert.rejects(read(request(chatConfigs({GEMINI_API_KEY:'fixture'}),send,{live:true,grounding:true})),
    error=>error.code==='search_quota'&&error.retryable);
  assert.deepEqual(calls,['/v1beta/models/gemini-2.5-flash:streamGenerateContent','/v1beta/models/gemini-3.1-flash-lite:streamGenerateContent']);
});

test('a grounded 429 still lets the secondary model verify with search enabled', async () => {
  const models=[];
  const events=await read(request(chatConfigs({GEMINI_API_KEY:'fixture'}),async(url,req)=>{
    models.push(url.pathname);
    assert.deepEqual(JSON.parse(req.body).tools,[{google_search:{}}]);
    if (models.length===1) return new Response(null,{status:429});
    return sse(gemini('Verified',{finishReason:'STOP',groundingMetadata:{groundingChunks:[{web:{title:'Evidence',uri:'https://example.org/result'}}]}}));
  },{live:true,grounding:true,reportModel:true}));
  assert.equal(models.length,2);
  assert.equal(events.at(-1).model,'gemini-3.1-flash-lite');
});

test('Gemini memory budget stays low with no search or thought text', async () => {
  const {configs:[config]}=ai.memoryConfigs({AI_API_KEY:'gemini-fixture',GEMINI_MEMORY_MODEL:'gemini-2.5-flash-lite'});
  const result=await read(ai.streamReply(config,'memory',turns,signal(),async (_url,req)=>{
    const body=JSON.parse(req.body);
    assert.deepEqual(body.generationConfig,{maxOutputTokens:512,thinkingConfig:{thinkingBudget:0}});
    assert.equal(body.tools,undefined);
    return sse({candidates:[{content:{parts:[{thought:true,text:'hidden'},{text:'summary'}]},finishReason:'STOP'}]});
  }));
  assert.deepEqual(result,['summary']);
});