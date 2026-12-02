import assert from 'node:assert/strict';
import { test } from 'node:test';

const impl = await import('../src/lib/voice/transcribe.ts').catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.url?.endsWith('/voice/transcribe.ts')) throw error;
  return null;
});
const origin = 'https://mared.example.test';
const bytes = Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3);
const recording = (type = 'audio/webm;codecs=opus', data = bytes) => new File([data], 'user-supplied.txt', {type});
function request(audio = recording(), language, headers) {
  const body = new FormData();
  if (audio !== null) body.set('audio', audio);
  if (language !== undefined) body.set('language', language);
  return new Request(`${origin}/api/voice/transcribe`, {method:'POST', body, headers:{origin, ...headers}});
}
function harness(result = {text:'  صباح الخير. ', duration:1.234}, overrides = {}) {
  assert.ok(impl, 'voice transcription handler is not implemented');
  const calls = [];
  const handle = impl.createTranscribeHandler({
    owner:async () => 'verified-user', env:{GROQ_API_KEY:'fixture-key'},
    fetcher:async (...args) => { calls.push(args); return Response.json(result); }, ...overrides,
  });
  return {handle, calls};
}
async function check(response, status, body) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), body);
}

test('transcribes Arabic audio via Groq with segment metadata and a dialect prompt', async () => {
  const {handle, calls} = harness();
  await check(await handle(request(recording(), 'ar')), 200, {text:'صباح الخير.',durationMs:1234});
  assert.equal(calls.length, 1);
  const [url, options] = calls[0];
  assert.equal(url, 'https://api.groq.com/openai/v1/audio/transcriptions');
  assert.equal(options.method, 'POST');
  assert.equal(new Headers(options.headers).get('authorization'), 'Bearer fixture-key');
  assert.equal(new Headers(options.headers).get('content-type'), null);
  assert.equal(options.body.get('model'), 'whisper-large-v3-turbo');
  assert.equal(options.body.get('response_format'), 'verbose_json');
  assert.equal(options.body.get('timestamp_granularities[]'), 'segment');
  assert.equal(options.body.get('language'), 'ar');
  assert.match(options.body.get('prompt'), /مصري/);
  const file = options.body.get('file');
  assert.equal(file.name, 'recording.webm');
  assert.equal(file.type, 'audio/webm');
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), bytes);
});

test('Whisper receives verified Egyptian names and gender without rewriting the transcript', async () => {
  for (const [userGender, gendered] of [['male', /أنا كويس الحمد لله/], ['female', /أنا كويسة الحمد لله/]]) {
    const {handle,calls}=harness({text:'أنا كويسة',duration:1},{
      loadPersona:async id=>{assert.equal(id,'verified-user');return {nickname:'عمدة',companionName:'سوسو',userGender,companionGender:'female'};},
    });
    await check(await handle(request(recording(),'ar')),200,{text:'أنا كويسة',durationMs:1000});
    const prompt=calls[0][1].body.get('prompt');
    assert.match(prompt,/عمدة وسوسو/);
    assert.match(prompt,/يا سوسو.+عليكي/);
    assert.match(prompt,gendered);
  }
});

test('drops probable silence without dropping the same confidently spoken phrases', async () => {
  for (const [language,text] of [['en','Thank you.'],['ar','شكراً للمشاهدة']]) {
    for (const [scores, body] of [
      [{no_speech_prob:.94, avg_logprob:-1.2}, {text:''}],
      [{no_speech_prob:.8, avg_logprob:-.2}, {text,durationMs:1400}],
      [{no_speech_prob:.02, avg_logprob:-1.1}, {text,durationMs:1400}],
      [{}, {text,durationMs:1400}],
    ]) {
      const {handle} = harness({text,duration:1.4,segments:[{text, ...scores}]});
      await check(await handle(request(recording(),language)),200,body);
    }
  }
});

test('returns an empty result for empty speech and retains mixed turns with real speech', async () => {
  for (const result of [{text:'   ',duration:2},{text:'Thank you.',segments:[]}]) {
    await check(await harness(result).handle(request()),200,{text:''});
  }
  const {handle,calls} = harness({text:'Yes. Thank you.',segments:[
    {text:'Yes.',no_speech_prob:.01,avg_logprob:-.03,end:1},
    {text:'Thank you.',no_speech_prob:.92,avg_logprob:-1.7,end:2},
  ]});
  await check(await handle(request()),200,{text:'Yes. Thank you.',durationMs:2000});
  assert.equal(calls[0][1].body.has('language'),false);
  assert.equal(calls[0][1].body.has('prompt'),false);
});

test('requires same-origin and a verified owner before it reads or forwards audio', async () => {
  let auth = 0;
  const {handle,calls} = harness(undefined,{owner:async () => { auth++; return null; }});
  for (const headers of [{origin:'https://cross.example.test'},{'sec-fetch-site':'same-site'}, {origin:''}]) {
    await check(await handle(request(recording(), 'en', headers)),403,{code:'unauthorized'});
  }
  assert.equal(auth,0);
  await check(await handle(request()),401,{code:'unauthorized'});
  assert.equal(auth,1);
  assert.equal(calls.length,0);
});

test('validates audio type, file size and language before it calls Groq', async () => {
  const {handle,calls} = harness();
  for (const req of [request(null),request('no file'),request(recording('audio/webm',new Uint8Array())),request(recording(),'fr')]) {
    await check(await handle(req),400,{code:'invalid'});
  }
  await check(await handle(request(recording('video/webm'))),415,{code:'invalid'});
  const huge = new Uint8Array(10*1024*1024+1);
  await check(await handle(request(recording('audio/wav',huge))),413,{code:'audio_too_large'});
  assert.equal(calls.length,0);
  await check(await handle(request(recording('audio/wav',huge.subarray(1)))),200,{text:'صباح الخير.',durationMs:1234});
  for (const [mime,ext] of [['audio/mp4','mp4'],['audio/ogg','ogg'],['audio/x-wav','wav']]) {
    await check(await handle(request(recording(mime),'en')),200,{text:'صباح الخير.',durationMs:1234});
    const body=calls.at(-1)[1].body;
    assert.equal(body.get('file').name,`recording.${ext}`);
    assert.equal(body.has('prompt'),false);
  }
});

test('rejects oversized streamed multipart bodies without relying on Content-Length', async () => {
  const {handle,calls} = harness();
  let cancelled = false;
  const body = new ReadableStream({pull(controller) { controller.enqueue(new Uint8Array(1024*1024)); }, cancel() { cancelled = true; }});
  const req = new Request(`${origin}/api/voice/transcribe`, {method:'POST', body, duplex:'half', headers:{origin,'content-type':'multipart/form-data; boundary=abc'}});
  await check(await handle(req),413,{code:'audio_too_large'});
  assert.equal(cancelled,true);
  assert.equal(calls.length,0);
});

test('transcription failures are sanitized', async () => {
  const disabled = harness(undefined,{env:{}});
  await check(await disabled.handle(request()),503,{code:'unavailable'});
  assert.equal(disabled.calls.length,0);
  const broken = harness(undefined,{fetcher:async () => new Response('private provider details',{status:500})});
  await check(await broken.handle(request()),502,{code:'transcription_failed'});
});