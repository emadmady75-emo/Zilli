import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { test } from 'node:test';

const impl = await import('../src/lib/voice/tts.ts').catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.url?.endsWith('/voice/tts.ts')) throw error;
  return null;
});
const origin = 'https://mared.example.test';
const mp3 = () => Uint8Array.of(0x49,0x44,0x33,0x04);
const sample = {text:'أهلاً!', language:'ar', companionGender:'female'};
const request = (input = sample, headers = {}, signal) => new Request(`${origin}/api/voice/speak`, {
  method:'POST', headers:{origin, 'content-type':'application/json', ...headers}, body:JSON.stringify(input), signal,
});
function harness(overrides = {}) {
  assert.ok(impl, 'TTS handler is not implemented');
  const calls = [];
  const handle = impl.createSpeakHandler({owner:async () => 'verified-user', env:{},
    edge:async input => { calls.push(['edge',input]); return mp3(); },
    fetcher:async (...args) => { calls.push(['eleven',...args]); return new Response(mp3(), {headers:{'content-type':'audio/mpeg'}}); },
    ...overrides,
  });
  return {handle,calls};
}
async function checkAudio(response) {
  assert.equal(response.status,200);
  assert.equal(response.headers.get('content-type'),'audio/mpeg');
  assert.equal(response.headers.get('cache-control'),'private, no-store');
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()),mp3());
}
async function checkJson(response,status,body) {
  assert.equal(response.status,status);
  assert.match(response.headers.get('content-type'),/^application\/json/);
  assert.equal(response.headers.get('cache-control'),'private, no-store');
  assert.deepEqual(await response.json(),body);
}
const fallback = {fallback:'browser_speech'};

test('selects the four Edge voices and sends natural plain text', async () => {
  const {handle,calls} = harness();
  const text = '# **أهلاً!** 👩🏽‍💻\n- افتح [المقال](https://example.test/q) أو www.example.test\n> تمام؟ 🇪🇬';
  for (const [language,companionGender,voice] of [
    ['ar','female','ar-EG-SalmaNeural'],['ar','male','ar-EG-ShakirNeural'],
    ['en','female','en-US-AriaNeural'],['en','male','en-US-AndrewNeural'],
  ]) {
    await checkAudio(await handle(request({text,language,companionGender})));
    assert.deepEqual(calls.at(-1), ['edge',{voice,text:'أهلاً! افتح المقال أو تمام؟'}]);
  }
});

test('cleans tables, code fences, links, emojis and bare domains for spoken playback', () => {
  assert.ok(impl);
  assert.equal(impl.sanitizeSpeechText('**Here** _we_ go [now](https://site.io/a_(b)).\n1. Try `npm test` 🚀.\n```ts\nconsole.log(1);\n```\n> Thanks! 1️⃣ https://site.com and example.com.'),
    'Here we go now. Try npm test. Thanks! and.');
});

test('uses ElevenLabs first with a configured voice and does not call Edge on success', async () => {
  const env = {ELEVENLABS_API_KEY:'not-a-real-key', ELEVENLABS_VOICE_ID_AR_MALE:'fixtureVoiceId000001'};
  const {handle,calls} = harness({env});
  await checkAudio(await handle(request({...sample, companionGender:'male'})));
  assert.equal(calls.length,1);
  const [kind,url,init] = calls[0];
  assert.equal(kind,'eleven');
  assert.equal(String(url),'https://api.elevenlabs.io/v1/text-to-speech/fixtureVoiceId000001?output_format=mp3_44100_128');
  assert.equal(new Headers(init.headers).get('xi-api-key'),'not-a-real-key');
  assert.deepEqual(JSON.parse(init.body),{text:'أهلاً!',model_id:'eleven_flash_v2_5',language_code:'ar'});
});

test('uses current ElevenLabs Infinity voices when only a key is configured', async () => {
  const {handle,calls} = harness({env:{ELEVENLABS_API_KEY:'fixture'}});
  await checkAudio(await handle(request()));
  assert.match(String(calls[0][1]),/\/OZ0L6eISlOejga3XjDFt\?/);
  await checkAudio(await handle(request({...sample, companionGender:'male'})));
  assert.match(String(calls[1][1]),/\/gOupLcAkjEnguROwi4oS\?/);
});

test('falls through to Edge when ElevenLabs fails or returns non-audio', async () => {
  for (const fake of [
    () => new Response('private provider error',{status:500}),
    () => Response.json({error:'no audio'}),
    () => new Response(null,{headers:{'content-type':'audio/mpeg'}}),
  ]) {
    let eleven = 0;
    const {handle,calls} = harness({env:{ELEVENLABS_API_KEY:'fixture'},fetcher:async()=>{eleven++;return fake();}});
    await checkAudio(await handle(request()));
    assert.equal(eleven,1);
    assert.equal(calls.length,1);
    assert.equal(calls[0][0],'edge');
  }
});

test('reserves time for Edge when ElevenLabs hangs and returns JSON on failure', async () => {
  let paidSignal, freeSignal;
  const {handle} = harness({env:{ELEVENLABS_API_KEY:'fixture'}, timeoutMs:60,
    fetcher:async (_url, {signal}) => { paidSignal = signal; return new Promise(()=>{}); },
    edge:async (_input, signal) => { freeSignal = signal; return new Promise(()=>{}); },
  });
  await checkJson(await handle(request()),200,fallback);
  assert.equal(paidSignal.aborted,true);
  assert.equal(freeSignal.aborted,true);
  await checkJson(await harness({edge:async()=>{throw new Error('private provider detail');}}).handle(request()),200,fallback);
  await checkJson(await harness({edge:async()=>new Uint8Array()}).handle(request()),200,fallback);
});

test('administrator can opt out of server TTS or the paid provider', async () => {
  const browserOnly = harness({env:{VOICE_TTS_PROVIDER:'browser',ELEVENLABS_API_KEY:'fixture'}});
  await checkJson(await browserOnly.handle(request()),200,fallback);
  assert.deepEqual(browserOnly.calls,[]);
  const edgeOnly = harness({env:{VOICE_TTS_PROVIDER:'edge',ELEVENLABS_API_KEY:'fixture'}});
  await checkAudio(await edgeOnly.handle(request()));
  assert.deepEqual(edgeOnly.calls.map(([kind])=>kind),['edge']);
});

test('does not call a second provider after the request is cancelled', async () => {
  const cancelled = new AbortController();
  const {handle,calls} = harness({env:{ELEVENLABS_API_KEY:'fixture'},
    fetcher:async () => { cancelled.abort(); return new Promise(()=>{}); },
  });
  await checkJson(await handle(request(sample,{},cancelled.signal)),200,fallback);
  assert.deepEqual(calls,[]);
});

test('requires same origin, authenticated owner, and a valid bounded JSON input', async () => {
  let auth = 0;
  const denied = harness({owner:async()=>{auth++;return null;}});
  for (const headers of [{origin:'https://cross.example.test'},{origin:''},{'sec-fetch-site':'same-site'}]) {
    await checkJson(await denied.handle(request(sample,headers)),403,{code:'unauthorized'});
  }
  assert.equal(auth,0);
  await checkJson(await denied.handle(request()),401,{code:'unauthorized'});
  assert.equal(auth,1);
  assert.equal(denied.calls.length,0);
  const {handle,calls} = harness();
  for (const value of [null, {...sample,text:99}, {...sample,text:'x'.repeat(4001)}, {...sample,language:'fr'}, {...sample,companionGender:'unknown'}]) {
    await checkJson(await handle(request(value)),400,{code:'invalid'});
  }
  await checkJson(await handle(request(sample,{'content-type':'text/plain'})),415,{code:'invalid'});
  await checkJson(await handle(request({...sample,text:'x'.repeat(65536)})),413,{code:'invalid'});
  const empty = await handle(request({...sample,text:'😴 https://example.com'}));
  assert.equal(empty.status,204);
  assert.equal(await empty.text(),'');
  assert.equal(calls.length,0);
});

test('Node Edge adapter collects the MP3 stream and escapes SSML', async () => {
  assert.ok(impl);
  const seen = [];
  const edge = impl.createEdgeRenderer(() => ({
    setMetadata:async (...args)=>{seen.push(args);},
    toStream:text=>{seen.push(text); return {audioStream:Readable.from([Buffer.from(mp3())])};},
    close:()=>{seen.push('closed');},
  }));
  assert.deepEqual(await edge({text:'A & B <break/>',voice:'en-US-AriaNeural'},new AbortController().signal),mp3());
  assert.equal(seen[0][0],'en-US-AriaNeural');
  assert.equal(seen[0][1],'audio-24khz-48kbitrate-mono-mp3');
  assert.deepEqual(seen.slice(1),['A &amp; B &lt;break/&gt;','closed']);
});

test('the pinned library negotiates MP3 with a loopback WebSocket and closes it on deadline or success', {timeout:5000}, async () => {
  assert.ok(impl);
  const {MsEdgeTTS} = await import('msedge-tts');
  const {WebSocketServer} = createRequire(import.meta.resolve('msedge-tts'))('ws');
  const server = new WebSocketServer({host:'127.0.0.1',port:0});
  const savedUrl = MsEdgeTTS.WSS_URL;
  const closed = [];
  const seen = [];
  server.on('connection', socket => {
    socket.on('close', () => closed.push(true));
    socket.on('message', packet => {
      const message = packet.toString();
      seen.push(message);
      const id = /^X-RequestId:([^\r\n]+)/.exec(message)?.[1];
      if (!id || message.includes('stall')) return;
      socket.send(Buffer.concat([Buffer.from(`X-RequestId:${id}\r\nPath:audio\r\n`),Buffer.from(mp3())]));
      socket.send(`X-RequestId:${id}\r\nPath:turn.end\r\n`);
    });
  });
  try {
    await once(server,'listening');
    MsEdgeTTS.WSS_URL = `ws://127.0.0.1:${server.address().port}`;
    const handler = impl.createSpeakHandler({owner:async () => 'verified-user',env:{},timeoutMs:1000});
    await checkAudio(await handler(request()));
    await checkJson(await handler(request({...sample,text:'stall'})),200,fallback);
    for(let attempts=0;closed.length<2&&attempts<50;attempts++) await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(closed.length,2);
    assert.ok(seen.some(message=>message.includes('audio-24khz-48kbitrate-mono-mp3')));
    assert.ok(seen.some(message=>message.includes('ar-EG-SalmaNeural') && message.includes('أهلاً!')));
    assert.ok(seen.some(message=>message.includes('stall')));
  } finally {
    MsEdgeTTS.WSS_URL = savedUrl;
    for (const socket of server.clients) socket.terminate();
    await new Promise(resolve=>server.close(resolve));
  }
});

test('Node Edge adapter closes the socket when aborted during connection or synthesis', async () => {
  assert.ok(impl);
  for (const phase of ['connect','synthesize']) {
    const ctrl = new AbortController();
    let resolveStage;
    const enteredStage = new Promise(resolve => {resolveStage=resolve;});
    let closed = 0;
    const audioStream = new Readable({read(){}});
    const edge = impl.createEdgeRenderer(() => ({
      setMetadata:async () => { if(phase==='connect') { resolveStage(); await new Promise(()=>{}); } },
      toStream:() => { resolveStage(); return {audioStream}; },
      close:() => { closed++; audioStream.destroy(); },
    }));
    const pending = edge({text:'hello',voice:'en-US-AriaNeural'},ctrl.signal);
    await enteredStage;
    ctrl.abort();
    await assert.rejects(pending, {name:'AbortError'});
    assert.equal(closed,1);
    assert.equal(audioStream.destroyed,true);
  }
});