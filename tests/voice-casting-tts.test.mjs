import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSpeakHandler } from '../src/lib/voice/tts.ts';

const origin = 'https://zilli.example.test';
const listen = {purpose:'listen',language:'ar',companionGender:'female',text:'**أهلاً بيك**'};
const preview = {purpose:'preview',language:'ar',companionGender:'female',voicePreset:'kore'};
const post = (body, signal) => new Request(`${origin}/api/voice/speak`, {
  method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(body),signal,
});
const ok = () => Response.json({candidates:[{finishReason:'STOP',content:{parts:[{
  inlineData:{mimeType:'audio/L16;rate=24000',data:'AQI='},
}]}}]});
function harness(overrides = {}) {
  const calls = [];
  const handle = createSpeakHandler({owner:async () => 'verified-owner',
    env:{GEMINI_API_KEY:'fixture',ELEVENLABS_API_KEY:'fixture'},
    readSettings:async owner => {
      calls.push(['owner',owner]);
      return {companion_gender:'male',voice_preset:'charon'};
    },
    fetcher:async (url,init) => { calls.push([url,JSON.parse(init.body)]); return ok(); },
    edge:async (...args) => { calls.push(['edge',...args]); return Uint8Array.of(1,2,3); },
    ...overrides,
  });
  return {handle,calls};
}
const voice = payload => payload.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName;

test('catalog resolves only same-gender canonical IDs and retains the defaults',async () => {
  const {voicePresets,resolveVoicePreset,findVoicePreset} = await import('../src/lib/voice/voices.ts');
  assert.deepEqual(voicePresets.female.map(({id,voiceName})=>[id,voiceName]),[['aoede','Aoede'],['kore','Kore'],['leda','Leda']]);
  assert.deepEqual(voicePresets.male.map(({id,voiceName})=>[id,voiceName]),[['puck','Puck'],['charon','Charon'],['fenrir','Fenrir']]);
  assert.equal(resolveVoicePreset('female',null).id,'aoede');
  assert.equal(resolveVoicePreset('male','kore').id,'puck');
  assert.equal(resolveVoicePreset('male','fenrir').voiceName,'Fenrir');
  assert.equal(findVoicePreset('female','Kore'),undefined);
});

test('listen reads the authenticated owner’s saved gender and preset, then calls modern Gemini first',async () => {
  const {handle,calls} = harness();
  const response = await handle(post({...listen,voicePreset:'kore'}));
  assert.equal(response.headers.get('X-Zilli-TTS-Provider'),'gemini_tts');
  assert.equal(response.headers.get('content-type'),'audio/wav');
  assert.equal(calls.length,2);
  assert.deepEqual(calls[0],['owner','verified-owner']);
  const [url,payload] = calls[1];
  assert.match(url,/gemini-3\.8-flash-lite-tts:generateContent$/);
  assert.equal(voice(payload),'Charon');
  assert.equal(payload.contents[0].parts[0].text,'أهلاً بيك');
  assert.match(payload.contents[0].parts[0].speechMetadata.style,/Egyptian Arabic/);
});

test('listen falls through Gemini, actual-gender Edge, then browser fallback',async () => {
  const attempts = [];
  const {handle} = harness({fetcher:async url=>{attempts.push(new URL(url).hostname);return new Response(null,{status:429});},
    edge:async ({voice})=>{attempts.push(voice);throw new Error('private provider failure');},
  });
  const response = await handle(post(listen));
  assert.deepEqual(attempts,['generativelanguage.googleapis.com','ar-EG-ShakirNeural']);
  assert.deepEqual(await response.json(),{fallback:'browser_speech'});
});

test('listen does not synthesize with unverified settings or an unauthenticated request',async () => {
  for (const [overrides,status] of [[{readSettings:async ()=>null},503],[{owner:async ()=>null},401]]) {
    const {handle,calls} = harness(overrides);
    assert.equal((await handle(post(listen))).status,status);
    assert.deepEqual(calls,[]);
  }
});

test('preview uses fixed localized text and validates the draft voice against the catalog',async () => {
  const {handle,calls} = harness();
  for (const input of [{...preview,text:'arbitrary'},{...preview,voicePreset:'puck'},{...preview,voicePreset:'Kore'}]) {
    assert.equal((await handle(post(input))).status,400);
  }
  assert.deepEqual(calls,[]);
  const samples = [['ar','أهلاً، ده صوتي. إيه رأيك؟'],['en','Hi, this is my voice. What do you think?']];
  for (const [language,text] of samples) {
    const response = await handle(post({...preview,language}));
    assert.equal(response.headers.get('X-Zilli-TTS-Provider'),'gemini_tts');
    assert.equal(response.headers.get('cache-control'),'private, no-store');
    const [url,payload] = calls.at(-1);
    assert.match(url,/gemini-3\.8-flash-lite-tts:generateContent$/);
    assert.equal(voice(payload),'Kore');
    assert.equal(payload.contents[0].parts[0].text,text);
  }
  assert.equal(calls.length,samples.length);
});

test('an unavailable preview does not substitute a different voice',async () => {
  const {handle,calls} = harness({fetcher:async () => new Response(null,{status:429})});
  const response = await handle(post(preview));
  assert.equal(response.status,503);
  assert.deepEqual(calls,[]);
});

test('preview rejects synthesis that is too large for a brief sample',async () => {
  const audio = Buffer.alloc(256 * 1024).toString('base64');
  const {handle,calls} = harness({fetcher:async () => Response.json({candidates:[{finishReason:'STOP',
    content:{parts:[{inlineData:{mimeType:'audio/L16;rate=24000',data:audio}}]},
  }]})});
  assert.equal((await handle(post(preview))).status,503);
  assert.deepEqual(calls,[]);
});
