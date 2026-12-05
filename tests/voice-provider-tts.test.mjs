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
async function checkAudio(response, provider = 'edge_tts') {
  assert.equal(response.status,200);
  assert.equal(response.headers.get('X-Zilli-TTS-Provider'),provider);
  assert.equal(response.headers.get('content-type'),'audio/mpeg');
  assert.equal(response.headers.get('cache-control'),'private, no-store');
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()),mp3());
}
async function checkJson(response,status,body) {
  assert.equal(response.status,status);
  assert.equal(response.headers.get('X-Zilli-TTS-Provider'),body.fallback === 'browser_speech' ? 'browser_fallback' : null);
  assert.match(response.headers.get('content-type'),/^application\/json/);
  assert.equal(response.headers.get('cache-control'),'private, no-store');
  assert.deepEqual(await response.json(),body);
}
const fallback = {fallback:'browser_speech'};
const providerHeader = 'X-Zilli-TTS-Provider';
const pcm = Buffer.from([0x01,0x80,0xff,0x7f]);
const geminiAudio = (data = pcm.toString('base64'), mimeType = 'audio/L16;codec=pcm;rate=24000') => Response.json({
  candidates:[{content:{parts:[{inlineData:{mimeType,data}}]},finishReason:'STOP'}],
});

test('Edge is the default even with Gemini configured and does not wait for Gemini', async () => {
  const {handle,calls} = harness({env:{GEMINI_API_KEY:'fixture'}, fetcher:async () => {
    calls.push(['gemini']);
    return geminiAudio();
  }});
  await checkAudio(await handle(request()));
  assert.deepEqual(calls.map(([kind]) => kind), ['edge']);
});

test('a stalled primary Edge attempt leaves Gemini a live signal', async () => {
  const attempts = [];
  let edgeSignal;
  const {handle} = harness({env:{GEMINI_API_KEY:'fixture'}, timeoutMs:200,
    edge:async (_input,signal) => { attempts.push('edge'); edgeSignal = signal; return new Promise(() => {}); },
    fetcher:async (_url,{signal}) => {
      attempts.push('gemini');
      assert.equal(signal.aborted,false);
      assert.equal(edgeSignal?.aborted,true);
      return geminiAudio();
    },
  });
  assert.equal((await handle(request())).headers.get(providerHeader),'gemini_tts');
  assert.deepEqual(attempts,['edge','gemini']);
});

test('the explicit legacy Gemini override sends speaking directions and returns a playable PCM WAV', async () => {
  for (const [language,companionGender,text,voice,direction] of [
    ['ar','female','مفيش صوت يا عمده','Aoede',/Egyptian Arabic.*tanween/s],
    ['en','male','We can talk','Puck',/natural.*English/is],
  ]) {
    const sent = [];
    const {handle,calls} = harness({env:{VOICE_TTS_PRIMARY:'gemini_tts',GEMINI_API_KEY:'fixture-gemini',GEMINI_TTS_MODEL:'gemini-2.5-flash-preview-tts'}, fetcher:async (...args) => {
      sent.push(args);
      return geminiAudio();
    }});
    const response = await handle(request({language,companionGender,text:`**${text}** 💬`}));
    assert.equal(response.headers.get(providerHeader),'gemini_tts');
    assert.equal(response.status,200);
    assert.equal(response.headers.get('content-type'),'audio/wav');
    assert.equal(response.headers.get('cache-control'),'private, no-store');
    assert.deepEqual(calls,[]);
    assert.equal(sent.length,1);
    const [url,init] = sent[0];
    assert.equal(String(url),'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-tts:generateContent');
    assert.equal(init.method,'POST');
    assert.equal(init.redirect,'error');
    assert.equal(new Headers(init.headers).get('x-goog-api-key'),'fixture-gemini');
    const {contents,generationConfig} = JSON.parse(init.body);
    assert.deepEqual(generationConfig.responseModalities,['AUDIO']);
    assert.equal(generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName,voice);
    assert.match(contents[0].parts[0].text,direction);
    assert.ok(contents[0].parts[0].text.endsWith(`\n\n${text}`));
    const wav = Buffer.from(await response.arrayBuffer());
    assert.equal(wav.length,44 + pcm.length);
    assert.equal(wav.toString('ascii',0,4),'RIFF');
    assert.equal(wav.readUInt32LE(4),wav.length - 8);
    assert.equal(wav.toString('ascii',8,16),'WAVEfmt ');
    assert.equal(wav.readUInt32LE(16),16);
    assert.equal(wav.readUInt16LE(20),1);
    assert.equal(wav.readUInt16LE(22),1);
    assert.equal(wav.readUInt32LE(24),24000);
    assert.equal(wav.readUInt32LE(28),48000);
    assert.equal(wav.readUInt16LE(32),2);
    assert.equal(wav.readUInt16LE(34),16);
    assert.equal(wav.toString('ascii',36,40),'data');
    assert.equal(wav.readUInt32LE(40),pcm.length);
    assert.deepEqual(wav.subarray(44),pcm);
  }
});

test('the default Gemini model uses 3.8 structured style and explicitly asks for raw PCM', async () => {
  const model = 'gemini-3.8-flash-lite-tts';
  const sent = [];
  const {handle} = harness({env:{VOICE_TTS_PRIMARY:'gemini_tts',GEMINI_API_KEY:'fixture'}, fetcher:async (...args) => {
    sent.push(args);
    return geminiAudio();
  }});
  const response = await handle(request(sample));
  assert.equal(response.headers.get(providerHeader),'gemini_tts');
  assert.equal(sent.length,1);
  const [url,init] = sent[0];
  assert.equal(String(url),`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`);
  const {contents,generationConfig} = JSON.parse(init.body);
  assert.equal(contents[0].parts[0].text,sample.text);
  assert.match(contents[0].parts[0].speechMetadata.style,/Egyptian Arabic.*tanween/);
  assert.deepEqual(generationConfig.responseFormat.audio,{mimeType:'AUDIO_L16',sampleRate:24000});
});

test('Gemini timeout cancels a stalled body and still leaves Edge a live signal', async () => {
  let geminiSignal;
  let bodyCancelled = false;
  let edgeStarted = false;
  const {handle} = harness({env:{VOICE_TTS_PRIMARY:'gemini_tts',GEMINI_API_KEY:'fixture'}, timeoutMs:150,
    fetcher:async (_url,{signal}) => {
      geminiSignal = signal;
      return new Response(new ReadableStream({cancel(){bodyCancelled = true;}}), {
        headers:{'content-type':'application/json'},
      });
    },
    edge:async (_input,signal) => {
      assert.equal(signal.aborted,false);
      edgeStarted = true;
      return mp3();
    },
  });
  await checkAudio(await handle(request()),'edge_tts');
  assert.equal(geminiSignal.aborted,true);
  assert.equal(bodyCancelled,true);
  assert.equal(edgeStarted,true);
});

test('a hung ElevenLabs attempt still allows a Gemini attempt before Edge', async () => {
  const urls = [];
  let elevenSignal;
  const {handle,calls} = harness({env:{VOICE_TTS_PRIMARY:'gemini_tts',ELEVENLABS_API_KEY:'fixture',GEMINI_API_KEY:'fixture'}, timeoutMs:150,
    fetcher:async (url,{signal}) => {
      urls.push(new URL(url).hostname);
      if (urls.length === 1) {
        elevenSignal = signal;
        return new Promise(()=>{});
      }
      assert.equal(signal.aborted,false);
      return geminiAudio();
    },
  });
  assert.equal((await handle(request())).headers.get(providerHeader),'gemini_tts');
  assert.equal(elevenSignal.aborted,true);
  assert.deepEqual(urls,['api.elevenlabs.io','generativelanguage.googleapis.com']);
  assert.deepEqual(calls,[]);
});

test('rejects malformed or misleading Gemini audio and falls through without leaking provider details', async () => {
  for (const fake of [
    () => new Response('private Gemini error',{status:429}),
    () => new Response('{malformed',{headers:{'content-type':'application/json'}}),
    () => Response.json({candidates:[]}),
    () => geminiAudio('A!=='),
    () => geminiAudio(''),
    () => geminiAudio('AQ=='), // one byte is not a PCM sample
    () => geminiAudio(undefined,'audio/mpeg'),
    () => geminiAudio(undefined,'audio/L16;rate=24000;channels=2'),
    () => geminiAudio(undefined,'audio/L16;rate=24000=bad'),
  ]) {
    const {handle,calls} = harness({env:{VOICE_TTS_PRIMARY:'gemini_tts',GEMINI_API_KEY:'fixture'}, fetcher:async () => fake()});
    await checkAudio(await handle(request()));
    assert.deepEqual(calls.map(([kind]) => kind),['edge']);
  }
  const {handle} = harness({env:{VOICE_TTS_PRIMARY:'gemini_tts',GEMINI_API_KEY:'fixture'}, fetcher:async () => new Response('private Gemini error',{status:500}),
    edge:async () => {throw new Error('private Edge error');},
  });
  await checkJson(await handle(request()),200,fallback);
});

test('uses the rate from valid PCM metadata', async () => {
  const {handle} = harness({env:{VOICE_TTS_PRIMARY:'gemini_tts',GEMINI_API_KEY:'fixture'}, fetcher:async () => geminiAudio(undefined,'audio/pcm;rate=16000')});
  const response = await handle(request());
  assert.equal(response.headers.get(providerHeader),'gemini_tts');
  const wav = Buffer.from(await response.arrayBuffer());
  assert.equal(wav.readUInt32LE(24),16000);
  assert.equal(wav.readUInt32LE(28),32000);
});

test('Gemini never returns a WAV over 4 MiB including its header', async () => {
  const limit = 4 * 1024 * 1024;
  const bodyAtLimit = geminiAudio(Buffer.alloc(limit - 44).toString('base64'));
  const bodyOverLimit = geminiAudio(Buffer.alloc(limit - 42).toString('base64'));
  const replies = [bodyAtLimit,bodyOverLimit];
  const {handle} = harness({env:{VOICE_TTS_PRIMARY:'gemini_tts',GEMINI_API_KEY:'fixture'}, fetcher:async () => replies.shift()});
  const response = await handle(request());
  assert.equal(response.headers.get(providerHeader),'gemini_tts');
  assert.equal((await response.arrayBuffer()).byteLength,limit);
  await checkAudio(await handle(request()));
});

test('Gemini cancels a streamed oversized response even when the advertised length is small', async () => {
  let chunks = 0;
  let cancelled = false;
  const chunk = new Uint8Array(1024 * 1024).fill(32);
  const response = new Response(new ReadableStream({
    pull(controller){ chunks++; controller.enqueue(chunk); },
    cancel(){ cancelled = true; },
  }), {headers:{'content-type':'application/json','content-length':'1'}});
  const {handle} = harness({env:{VOICE_TTS_PRIMARY:'gemini_tts',GEMINI_API_KEY:'fixture'}, fetcher:async () => response});
  await checkAudio(await handle(request()));
  assert.equal(cancelled,true);
  assert.ok(chunks >= 6 && chunks <= 7);
});

test('an invalid Gemini model override skips Gemini rather than sending a request', async () => {
  const {handle,calls} = harness({env:{VOICE_TTS_PRIMARY:'gemini_tts',GEMINI_API_KEY:'fixture', GEMINI_TTS_MODEL:'gemini-3.8-flash-lite-tts?foo/bar'}});
  const response = await handle(request());
  assert.equal(response.headers.get(providerHeader),'edge_tts');
  assert.deepEqual(calls.map(([kind]) => kind),['edge']);
});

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
  const env = {ELEVENLABS_API_KEY:'not-a-real-key', ELEVENLABS_VOICE_ID_AR_MALE:'fixtureVoiceId000001', GEMINI_API_KEY:'fixture'};
  const {handle,calls} = harness({env});
  await checkAudio(await handle(request({...sample, companionGender:'male'})),'elevenlabs');
  assert.equal(calls.length,1);
  const [kind,url,init] = calls[0];
  assert.equal(kind,'eleven');
  assert.equal(String(url),'https://api.elevenlabs.io/v1/text-to-speech/fixtureVoiceId000001?output_format=mp3_44100_128');
  assert.equal(new Headers(init.headers).get('xi-api-key'),'not-a-real-key');
  assert.deepEqual(JSON.parse(init.body),{text:'أهلاً!',model_id:'eleven_flash_v2_5',language_code:'ar'});
});

test('uses current ElevenLabs Infinity voices when only a key is configured', async () => {
  const {handle,calls} = harness({env:{ELEVENLABS_API_KEY:'fixture'}});
  await checkAudio(await handle(request()),'elevenlabs');
  assert.match(String(calls[0][1]),/\/OZ0L6eISlOejga3XjDFt\?/);
  await checkAudio(await handle(request({...sample, companionGender:'male'})),'elevenlabs');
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

test('administrator can override both remote providers with browser-only or Edge-only speech', async () => {
  const keys = {VOICE_TTS_PRIMARY:'gemini_tts',ELEVENLABS_API_KEY:'fixture',GEMINI_API_KEY:'fixture'};
  const browserOnly = harness({env:{...keys,VOICE_TTS_PROVIDER:'browser'}});
  await checkJson(await browserOnly.handle(request()),200,fallback);
  assert.deepEqual(browserOnly.calls,[]);
  const edgeOnly = harness({env:{...keys,VOICE_TTS_PROVIDER:'edge'}});
  await checkAudio(await edgeOnly.handle(request()));
  assert.deepEqual(edgeOnly.calls.map(([kind])=>kind),['edge']);
});

test('does not call a second provider after the request is cancelled', async () => {
  const cancelled = new AbortController();
  let callsToFetch = 0;
  const {handle,calls} = harness({env:{ELEVENLABS_API_KEY:'fixture',GEMINI_API_KEY:'fixture'},
    fetcher:async () => { callsToFetch++; cancelled.abort(); return new Promise(()=>{}); },
  });
  await checkJson(await handle(request(sample,{},cancelled.signal)),200,fallback);
  assert.equal(callsToFetch,1);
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