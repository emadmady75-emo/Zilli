import assert from 'node:assert/strict';
import { test } from 'node:test';

const female = {language:'ar',companionGender:'female',voicePreset:'kore'};
const male = {language:'ar',companionGender:'male',voicePreset:'charon'};
const wav = new Blob(['sound'],{type:'audio/wav'});
const tick = () => new Promise(resolve=>setImmediate(resolve));
async function harness(opts = {}) {
  const {createVoicePreview} = await import('../src/lib/voice/voice-preview.ts');
  const states = [], played = [], renders = [], revoked = [];
  let nextUrl = 0;
  const audio = {
    src:'', onended:null, onerror:null, pause(){}, load(){}, removeAttribute(){this.src='';},
    play(){played.push(this.src); return opts.play?.(this.src) ?? Promise.resolve();},
  };
  const preview = createVoicePreview({audio,onState:state=>states.push(state),cache:new Map(),
    render:(input,signal)=>{renders.push([input,signal]);return opts.render?.(input,signal) ?? Promise.resolve(wav);},
    createUrl:()=>`blob:preview-${++nextUrl}`, revokeUrl:url=>revoked.push(url),
  });
  return {preview,audio,states,played,renders,revoked};
}

test('preview cache is keyed by voice and language and revokes each playback URL',async () => {
  const {preview,audio,states,played,renders,revoked} = await harness();
  preview.toggle(female);
  assert.match(played[0],/^data:audio\/wav/);
  assert.equal(states.at(-1).phase,'loading');
  await tick();
  assert.equal(states.at(-1).phase,'playing');
  audio.onended();
  assert.deepEqual(revoked,['blob:preview-1']);
  assert.equal(states.at(-1),null);
  preview.toggle(female);
  assert.equal(played.at(-1),'blob:preview-2');
  assert.equal(renders.length,1);
  preview.toggle({...female,language:'en'});
  assert.equal(renders.length,2);
  await tick();
  preview.clear();
  assert.deepEqual(revoked,['blob:preview-1','blob:preview-2','blob:preview-3']);
});

test('switching previews aborts the old request and ignores a late response',async () => {
  let oldResolve;
  const {preview,states,audio,renders} = await harness({render:input=>input===female
    ? new Promise(resolve=>{oldResolve=resolve;}) : Promise.resolve(wav)});
  preview.toggle(female);
  preview.toggle(male);
  assert.equal(renders[0][1].aborted,true);
  await tick();
  assert.equal(audio.src,'blob:preview-1');
  oldResolve(wav);
  await tick();
  assert.equal(audio.src,'blob:preview-1');
  assert.equal(states.at(-1).voicePreset,'charon');
  preview.clear();
  assert.equal(audio.src,'');
});

test('a gesture retry can play cached preview audio without another render',async () => {
  let rejected = false;
  const {preview,states,renders,played} = await harness({play:src=>{
    if (src.startsWith('blob:') && !rejected) {
      rejected = true;
      return Promise.reject(new DOMException('Blocked','NotAllowedError'));
    }
    return Promise.resolve();
  }});
  preview.toggle(female);
  await tick();
  assert.equal(states.at(-1).phase,'retry');
  preview.toggle(female);
  assert.equal(played.at(-1),'blob:preview-2');
  await tick();
  assert.equal(states.at(-1).phase,'playing');
  assert.equal(renders.length,1);
  preview.clear();
});

test('preview transport posts the fixed purpose without sending text',async () => {
  const {requestVoicePreview} = await import('../src/lib/voice/voice-preview.ts');
  const result = await requestVoicePreview(female,new AbortController().signal,async (url,init)=>{
    assert.equal(url,'/api/voice/speak');
    assert.equal(init.method,'POST');
    assert.deepEqual(JSON.parse(init.body),{...female,purpose:'preview'});
    return new Response(wav,{headers:{'content-type':'audio/wav'}});
  });
  assert.equal(result.type,'audio/wav');
});
