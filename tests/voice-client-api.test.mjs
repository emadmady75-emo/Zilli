import test from 'node:test';
import assert from 'node:assert/strict';
import { requestVoiceReply, requestTranscription, requestVoiceAudio, requestCallSummary, spokenText } from '../src/lib/voice/client-api.ts';

const signal = () => new AbortController().signal;
const callId = '04757bdf-91d0-44e0-ab08-37e2ccc0ec35';
const messageId = '330975e6-055a-4b2f-9b00-2529844e42b8';
const user = {id:messageId,role:'user',content:'How is the weather?',mood_tag:'copilot',created_at:'2026-12-01T12:04:00Z'};
const assistant = {...user,id:callId,role:'assistant',content:'[Live search reply — shown in this session]'};
function sse(events) {
  const bytes = new TextEncoder().encode(events.map(([type,data]) => `event: ${type}\r\ndata: ${JSON.stringify({type,data})}\r\n\r\n`).join(''));
  return new Response(new ReadableStream({start(controller) {
    for (let i=0;i<bytes.length;i+=7) controller.enqueue(bytes.slice(i,i+7));
    controller.close();
  }}), {headers:{'Content-Type':'text/event-stream'}});
}

test('voice chat persists only original Message rows and retains grounded text and safe sources for this call', async () => {
  const received=[];
  const source={title:'Weather Office',url:'https://example.com/weather'};
  const result=await requestVoiceReply({callId,messageId,language:'en',content:user.content}, signal(), message=>received.push(message), async (url,options) => {
    assert.equal(url,'/api/chat');
    const body=JSON.parse(options.body);
    assert.deepEqual(body,{messageId,mode:'message',content:user.content,language:'en',timezone:Intl.DateTimeFormat().resolvedOptions().timeZone||'Africa/Cairo',clientIsoTime:body.clientIsoTime,channel:'voice_call',callId});
    assert.match(body.clientIsoTime,/^\d{4}-\d\d-\d\dT/);
    return sse([['user',user],['delta',{text:'unverified preview'}],['done',{...assistant,sessionText:'الجو مشمس',sources:[source,{title:'bad',url:'javascript:alert(1)'}]}]]);
  });
  assert.deepEqual(received,[user,assistant]);
  assert.deepEqual(result,{text:'الجو مشمس',sources:[source]});
});

test('vault commands are blocked before chat fetch and vault-only replies cannot feed TTS or callbacks', async () => {
  const assertNotReached=()=>assert.fail('private text left its boundary');
  await assert.rejects(requestVoiceReply({callId,messageId,language:'en',content:'Open my vault.'}, signal(), assertNotReached, assertNotReached), {code:'private'});
  await assert.rejects(requestVoiceReply({callId,messageId,language:'en',content:'Open my vault,'}, signal(), assertNotReached, assertNotReached), {code:'private'});
  await assert.rejects(requestVoiceReply({callId,messageId,language:'en',content:user.content}, signal(), assertNotReached, async () => Response.json({code:'voice_vault'}, {status:400})), {code:'private'});
  await assert.rejects(requestVoiceReply({callId,messageId,language:'en',content:user.content}, signal(), assertNotReached, async () => sse([['done',{...assistant,content:'[Private vault reply]',sessionText:'The private result.'}]])), {code:'private'});
});

test('voice reports an unavailable database rollout separately from audio and reply failures', async () => {
  const fields={callId,messageId,language:'ar',content:'صباح الخير'};
  const noMessage=()=>assert.fail('a failed turn must not emit a message');
  await assert.rejects(requestVoiceReply(fields,signal(),noMessage,async()=>Response.json({code:'voice_setup_required'},{status:503})),{code:'setup'});
  await assert.rejects(requestVoiceReply(fields,signal(),noMessage,async()=>sse([['error',{code:'voice_setup_required'}]])),{code:'setup'});
  await assert.rejects(requestVoiceReply(fields,signal(),noMessage,async()=>Response.json({code:'storage_failed'},{status:503})),{code:'reply'});
});

test('transcription enforces the exact upload cap and sets a usable MP4 file name', async () => {
  const tooBig=new Blob([new Uint8Array(3_500_001)],{type:'audio/mp4'});
  await assert.rejects(requestTranscription(tooBig,'ar',signal(),()=>assert.fail('over-cap request')), {code:'clip'});
  const text=await requestTranscription(new Blob(['example'],{type:'audio/mp4;codecs=mp4a.40.2'}),'ar',signal(),async (url,options)=>{
    assert.equal(url,'/api/voice/transcribe');
    assert.equal(options.body.get('audio').name,'recording.mp4');
    assert.equal(options.body.get('language'),'ar');
    return Response.json({text:' أهلاً '});
  });
  assert.equal(text,'أهلاً');
});

test('summary only surfaces a saved assistant message and accepts no-content responses', async () => {
  await requestCallSummary(callId,6751,async (url,options)=>{
    assert.equal(url,'/api/voice/summary');
    assert.deepEqual(JSON.parse(options.body),{callId,durationMs:6751});
    assert.notEqual(options.signal.aborted,true);
    return new Response(null,{status:204});
  }).then(message=>assert.equal(message,null));
  const card={...assistant,mood_tag:'call_summary',content:'Call summary'};
  assert.deepEqual(await requestCallSummary(callId,6751,async()=>Response.json({message:card})),card);
});

test('browser TTS reads plain labels, not markdown, emoji or url strings', () => {
  assert.equal(spokenText('## **Hello** 👋\n- [Weather](https://example.com) https://example.com/trace\n- Bye'), 'Hello Weather Bye');
});

test('speech audio retains the WAV or MP3 media type and only accepts known server providers', async () => {
  for (const [contentType, mime, header, provider] of [
    ['audio/wav; rate=24000', 'audio/wav', 'gemini_tts', 'gemini_tts'],
    ['audio/mpeg', 'audio/mpeg', 'elevenlabs', 'elevenlabs'],
    ['audio/mpeg', 'audio/mpeg', 'edge_tts', 'edge_tts'],
    ['audio/mpeg', 'audio/mpeg', 'untrusted-provider', undefined],
    ['audio/wav', 'audio/wav', 'browser_fallback', undefined], // Browser speech cannot be delivered as server audio.
    ['audio/wav', 'audio/wav', null, undefined],
  ]) {
    const result = await requestVoiceAudio('Hi', 'en', 'female', signal(), async (url, options) => {
      assert.equal(url, '/api/voice/speak');
      assert.deepEqual(JSON.parse(options.body), { text: 'Hi', language: 'en', companionGender: 'female' });
      const headers = new Headers({ 'Content-Type': contentType });
      if (header) headers.set('X-Zilli-TTS-Provider', header);
      return new Response('sample audio', { headers });
    });
    assert.equal(result?.blob?.type, mime);
    assert.equal(result.provider, provider);
    assert.equal(await result.blob.text(), 'sample audio');
  }
});

test('unsupported, empty, or browser-fallback audio responses return no server audio', async () => {
  for (const response of [
    new Response('raw PCM', { headers: { 'Content-Type': 'audio/L16' } }),
    new Response(null, { headers: { 'Content-Type': 'audio/wav' } }),
    Response.json({ fallback: 'browser_speech' }, { headers: { 'X-Zilli-TTS-Provider': 'browser_fallback' } }),
  ]) {
    assert.equal(await requestVoiceAudio('Hi', 'en', 'female', signal(), async () => response), null);
  }
});

test('speech fetch outlasts the 15-second server budget but remains bounded', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let transport;
  const pending = requestVoiceAudio('Hi', 'en', 'female', signal(), async (_url, options) => {
    transport = options.signal;
    return new Promise((_, reject) => transport.addEventListener('abort', () => reject(transport.reason), { once: true }));
  });
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  t.mock.timers.tick(15_000);
  assert.equal(transport.aborted, false);
  t.mock.timers.tick(3_000);
  assert.equal(transport.aborted, true);
  await rejected;
});
