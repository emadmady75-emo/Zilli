import assert from 'node:assert/strict';
import { test } from 'node:test';

const impl = await import('../src/lib/voice/filler.ts').catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.url?.endsWith('/voice/filler.ts')) throw error;
  return null;
});
const request = (query, signal) => new Request(`https://mared.example.test/api/voice/filler?${query}`, {signal});
const mp3 = Uint8Array.of(0x49,0x44,0x33,4);
const voiceHeader = 'X-Zilli-TTS-Voice';
function harness(env = {}, edge) {
  assert.ok(impl, 'filler handler is not implemented');
  const calls = [];
  const handle = impl.createFillerHandler({env, edge:async (input,signal) => {
    calls.push(input);
    return edge ? edge(input,signal) : mp3;
  }});
  return {calls, handle};
}

test('filler accepts only the fixed language, gender and exact index variants', async () => {
  const {handle,calls} = harness();
  for (const query of ['', 'lang=fr&gender=male&idx=0', 'lang=ar&gender=unknown&idx=0',
    'lang=ar&gender=male&idx=00', 'lang=ar&gender=male&idx=3', 'lang=ar&gender=male&idx=0&idx=1',
    'lang=ar&gender=male&idx=0&text=arbitrary', 'lang=ar&gender=male&idx=0&check=primary']) {
    const response = await handle(request(query));
    assert.equal(response.status, 400, query);
    assert.equal(response.headers.get('cache-control'),'private, no-store');
  }
  assert.deepEqual(calls,[]);
  for (const [lang, gender, voice, phrases] of [
    ['ar','female','ar-EG-SalmaNeural',['اممم...','ثانية...','آه...']],
    ['ar','male','ar-EG-ShakirNeural',['اممم...','ثانية...','آه...']],
    ['en','female','en-US-AriaNeural',['Hmm...',"Let's see...",'Right...']],
    ['en','male','en-US-AndrewNeural',['Hmm...',"Let's see...",'Right...']],
  ]) {
    for (const [idx,text] of phrases.entries()) {
      const response = await handle(request(`lang=${lang}&gender=${gender}&idx=${idx}`));
      assert.equal(response.status,200);
      assert.equal(response.headers.get('content-type'),'audio/mpeg');
      assert.equal(response.headers.get('X-Zilli-TTS-Provider'),'edge_tts');
      assert.equal(response.headers.get(voiceHeader),voice);
      assert.equal(response.headers.get('cache-control'),'public, max-age=604800, immutable');
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()),mp3);
      assert.deepEqual(calls.at(-1),{text,voice});
    }
  }
  assert.equal(calls.length,12);
});

test('the current primary probe is uncached and rejects mismatched configured providers', async () => {
  for (const env of [{GEMINI_API_KEY:'key'}, {VOICE_TTS_PROVIDER:'edge', ELEVENLABS_API_KEY:'key'},
    {VOICE_TTS_PRIMARY:'gemini_tts'}, {VOICE_TTS_PRIMARY:'gemini_tts',GEMINI_API_KEY:'key',ELEVENLABS_API_KEY:'key'},
    {VOICE_TTS_PRIMARY:'gemini_tts',GEMINI_API_KEY:'key'}, {VOICE_TTS_PROVIDER:'browser'}, {ELEVENLABS_API_KEY:'key'}]) {
    const enabled = env.VOICE_TTS_PROVIDER === 'edge' || (!env.ELEVENLABS_API_KEY && env.VOICE_TTS_PROVIDER !== 'browser' &&
      !(env.VOICE_TTS_PRIMARY === 'gemini_tts' && env.GEMINI_API_KEY));
    const {handle,calls} = harness(env);
    const first = await handle(request('lang=en&gender=female&check=primary'));
    assert.equal(first.status,204);
    assert.equal(first.headers.get('cache-control'),'private, no-store');
    assert.equal(first.headers.get(voiceHeader),enabled ? 'en-US-AriaNeural' : null);
    assert.deepEqual(calls,[]);
    const clip = await handle(request('lang=en&gender=female&idx=0'));
    assert.equal(clip.status,enabled ? 200 : 204);
    assert.equal(calls.length,enabled ? 1 : 0);
  }
});

test('filler shares concurrent synthesis and keeps the bytes after one caller leaves', async () => {
  let release;
  const packet = new Promise(resolve => { release = resolve; });
  const {handle,calls} = harness({}, () => packet);
  const ctrl = new AbortController();
  const query = 'lang=ar&gender=male&idx=2';
  const first = handle(request(query,ctrl.signal));
  const second = handle(request(query));
  ctrl.abort();
  release(mp3);
  for (const response of await Promise.all([first,second,handle(request(query))])) {
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()),mp3);
  }
  assert.equal((await handle(request(query))).status,200);
  assert.equal(calls.length,1);
});

test('filler failure is sanitized and coalesced during a short retry cooldown', async t => {
  let now = 0;
  t.mock.method(globalThis.performance,'now',()=>now);
  const {handle,calls} = harness({}, () => {
    if (now === 0) throw new Error('hidden provider error');
    return mp3;
  });
  const query = 'lang=ar&gender=male&idx=2';
  for (let i = 0; i < 2; i++) {
    const response = await handle(request(query));
    assert.equal(response.status,503);
    assert.equal(response.headers.get('cache-control'),'private, no-store');
    assert.deepEqual(await response.json(),{code:'unavailable'});
  }
  assert.equal(calls.length,1);
  now = 61_000;
  assert.equal((await handle(request(query))).status,200);
  assert.equal(calls.length,2);
});
