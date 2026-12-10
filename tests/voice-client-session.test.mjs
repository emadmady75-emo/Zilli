import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { VoiceCallSession } from '../src/lib/voice/client-call.ts';

function browser(t, live = false) {
  let pendingFrame, fetchPaths = [], recorders = [], analyserCount = 0, time = 1_000, level = 0, context, element = new EventTarget(), speechCalls = [], requestedPermissions = 0;
  let playerReply = () => new Response(new Blob(['audio'],{type:'audio/mpeg'}), {headers:{'X-Zilli-TTS-Provider':'edge_tts'}});
  let fillerReply = () => new Response(null,{status:204});
  const sessions = [];
  t.after(()=>sessions.forEach(session=>session.dispose()));
  const track = Object.assign(new EventTarget(), { enabled:true, stopped:false, stop() { this.stopped=true; } });
  const stream = { getAudioTracks:()=>[track], getTracks:()=>[track] };
  t.mock.method(globalThis.performance,'now',()=>time);
  t.mock.method(globalThis,'fetch',async (path,options)=>{
    fetchPaths.push({path,options});
    if (path==='/api/voice/live-token') return Response.json(live
      ? {token:'auth_tokens/fixture',model:'gemini-4-live',voiceName:'Aoede',expiresAt:new Date(Date.now()+60_000).toISOString(),
        searchEnabled:live!=='task-only'&&!JSON.parse(options.body).withoutTools&&!JSON.parse(options.body).withoutSearch,
        spaceTasksEnabled:(live==='task-only'||live==='both')&&!JSON.parse(options.body).withoutTools}
      : {fallback:true,reason:'disabled'});
    if (path==='/api/voice/live-turn') {
      const {turnId,userText,assistantText}=JSON.parse(options.body);
      const item={id:turnId,role:'user',content:userText,mood_tag:'voice_call',created_at:'2026-12-02'};
      return Response.json({user:item,assistant:{...item,id:crypto.randomUUID(),role:'assistant',content:assistantText}});
    }
    if (path.startsWith('/api/voice/filler?')) return fillerReply(new URLSearchParams(path.split('?')[1]), options);
    if (path==='/api/voice/transcribe') return Response.json({text:'Hello'});
    if (path==='/api/chat') {
      const fields=JSON.parse(options.body);
      const item={id:fields.messageId,role:'user',content:'Hello',mood_tag:'copilot',created_at:'2026-12-01'};
      const response={type:'done',data:{...item,id:crypto.randomUUID(),role:'assistant',content:'Hi there'}};
      return new Response(`data: ${JSON.stringify({type:'user',data:item})}\n\ndata: ${JSON.stringify(response)}\n\n`,{headers:{'Content-Type':'text/event-stream'}});
    }
    if (path==='/api/voice/speak') return playerReply();
    if (path==='/api/voice/summary') return Response.json({message:{id:crypto.randomUUID(),role:'assistant',content:'Summary',created_at:'2026-12-01',mood_tag:'call_summary'}});
    assert.fail(`Unexpected fetch: ${path}`);
  });
  const devices = { getUserMedia:async () => {requestedPermissions++; return stream;} };
  const document = Object.assign(new EventTarget(), { visibilityState:'visible' });
  const globals = {
    document,
    navigator: {mediaDevices:devices,audioSession:{type:'ambient'}},
    window: {AudioContext: class extends EventTarget {
      constructor(){super();context=this;this.destination={};this.state='suspended';this.currentTime=0;this.resumes=0;}
      resume(){this.resumes++;this.state='running';return Promise.resolve();}
      close(){this.state='closed';return Promise.resolve();}
      createMediaStreamSource(){return {connect(){},disconnect(){}};}
      createMediaElementSource(){return {connect(){},disconnect(){}};}
      createAnalyser(){analyserCount++; return {fftSize:8,outputs:[],connect(node){this.outputs.push(node);},disconnect(){this.outputs=[];},getFloatTimeDomainData(data){data.fill(level);}};}
      createGain(){return this.outputGain={gain:{value:1,cancelScheduledValues(){},setTargetAtTime(value){this.value=value;}},connect(){},disconnect(){}};}
    },speechSynthesis:{getVoices:()=>[],cancel(){speechCalls.push('cancel');},speak(utterance){speechCalls.push(utterance);}}},
    SpeechSynthesisUtterance:class { constructor(text){this.text=text;} },
    MediaRecorder: class {
      static isTypeSupported(type){return type==='audio/mp4';}
      constructor(stream, options){this.stream=stream;this.mimeType=options?.mimeType;this.state='inactive';recorders.push(this);}
      start(){this.state='recording';}
      stop(){this.state='inactive';this.ondataavailable?.({data:new Blob(['clip'],{type:this.mimeType})});this.onstop?.();}
    },
    requestAnimationFrame:(fn)=>{pendingFrame=fn;return 1;},
    cancelAnimationFrame:()=>{pendingFrame=undefined;},
  };
  for (const [name,value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{value,configurable:true});
    t.after(()=>old ? Object.defineProperty(globalThis,name,old) : delete globalThis[name]);
  }
  Object.assign(element,{src:'',volume:1,playCalls:[],pausedSources:[],paused:true,play(){this.playCalls.push(this.src);this.paused=false;return Promise.resolve();},pause(){this.pausedSources.push(this.src);this.paused=true;},load(){},setAttribute(){},hasAttribute(){return !!this.src;},removeAttribute(){this.src='';}});
  function frame(ms,value){time=ms;level=value;const run=pendingFrame;pendingFrame=undefined;run?.(ms);}
  return {element,track,stream,recorders,devices,frame,fetchPaths,speechCalls,setPlayback(fn){playerReply=fn;},setFiller(fn){fillerReply=fn;},createSession(options){const session=new VoiceCallSession(options);sessions.push(session);return session;},get context(){return context;},get analyserCount(){return analyserCount;},get requestedPermissions(){return requestedPermissions;}};
}
const waitFor = async predicate => {
  for (let i=0;i<100;i++) {if (predicate()) return; await new Promise(resolve=>setImmediate(resolve));}
  assert.fail('Fixture did not reach the requested state');
};
const options = (fixture, hooks={})=>({audio:fixture.element,language:'en',gender:'female',onState:()=>{},onLevel:()=>{},onCaption:()=>{},onMessage:()=>{},...hooks});

 test('auto call uses two analysers, disables mic during playback, and interrupts immediately', async t=>{
  const fixture=browser(t), states=[], messages=[], levels=[];
  const session=fixture.createSession(options(fixture,{onState:x=>states.push(x),onMessage:x=>messages.push(x),onLevel:x=>levels.push(x)}));
  assert.equal(fixture.requestedPermissions,0);
  await session.start();
  assert.match(fixture.element.playCalls[0],/^data:audio\/wav/);
  assert.equal(fixture.analyserCount,2);
  assert.equal(states.at(-1).phase,'listening');
  fixture.frame(1300,.08);
  for (let ms=1320;ms<=1400;ms+=20) fixture.frame(ms,.08);
  assert.equal(fixture.recorders.length,1);
  fixture.frame(2500,.001);
  await waitFor(()=>fixture.element.playCalls.length===2);
  const url=fixture.element.src;
  assert.equal(resolveObjectURL(url)?.type,'audio/mpeg');
  assert.equal(fixture.track.enabled,false);
  assert.equal(states.at(-1).phase,'speaking');
  assert.equal(messages.length,2);
  fixture.frame(2520,.1);
  assert.ok(levels.at(-1)>0);
  session.interrupt();
  assert.equal(fixture.element.paused,true);
  assert.equal(resolveObjectURL(url),undefined);
  assert.equal(states.at(-1).phase,'listening');
  assert.equal(fixture.track.enabled,true);
  assert.equal(fixture.recorders.length,1);
  session.dispose();
});

 test('manual and mute controls never upload a discarded recording; forced teardown releases input', async t=>{
  const fixture=browser(t);
  const session=fixture.createSession(options(fixture));
  await session.start();
  session.setMode('manual');
  fixture.frame(1300,.9);
  assert.equal(fixture.recorders.length,0);
  assert.equal(fixture.track.enabled,false);
  session.manualTalk();
  assert.equal(fixture.recorders.length,1);
  assert.equal(fixture.track.enabled,true);
  session.setMuted(true);
  assert.equal(fixture.recorders[0].state,'inactive');
  assert.equal(fixture.track.enabled,false);
  session.dispose();
  assert.equal(fixture.track.stopped,true);
  assert.equal(fixture.context.state,'closed');
  assert.ok(fixture.fetchPaths.every(({path})=>path==='/api/voice/live-token'||path.startsWith('/api/voice/filler?')));
});

 test('closing before permission resolves stops the late-arriving stream without summary', async t=>{
  const fixture=browser(t);
  let share;
  fixture.devices.getUserMedia=()=>new Promise(resolve=>{share=resolve;});
  const session=fixture.createSession(options(fixture));
  const start=session.start();
  session.dispose();
  share(fixture.stream);
  await start;
  assert.equal(fixture.track.stopped,true);
  assert.ok(fixture.fetchPaths.every(({path})=>path==='/api/voice/live-token'||path.startsWith('/api/voice/filler?')));
});

 test('explicit hang-up closes media and returns a saved card only after two completed exchanges', async t=>{
  const fixture=browser(t);
  const session=fixture.createSession(options(fixture));
  await session.start();
  session.setMode('manual');
  for (let i=0;i<2;i++) {
    fixture.frame(2100+i*2000,0);
    session.manualTalk();
    fixture.frame(2500+i*2000,0);
    session.manualTalk();
    await waitFor(()=>fixture.element.playCalls.length===i+2);
    fixture.element.dispatchEvent(new Event('ended'));
    await waitFor(()=>fixture.element.paused);
  }
  const pending=session.hangUp();
  assert.equal(fixture.track.stopped,true);
  assert.equal((await pending)?.mood_tag,'call_summary');
  const summaries=fixture.fetchPaths.filter(({path})=>path==='/api/voice/summary');
  assert.equal(summaries.length,1);
  const summary=JSON.parse(summaries[0].options.body);
  assert.equal(summary.callId,JSON.parse(fixture.fetchPaths.find(({path})=>path==='/api/chat').options.body).callId);
  assert.equal(await session.hangUp(),null);
});

test('Live turns and silent mid-call fallback keep the same microphone, call ID, and summary', async t=>{
  const fixture=browser(t,true), states=[], messages=[], mic=[];
  let callbacks, closed=0, interrupts=0;
  const session=fixture.createSession(options(fixture,{onState:x=>states.push(x),onMessage:x=>messages.push(x),liveFactory:on=>{
    callbacks=on;
    return {start:async()=>{},setMic:x=>mic.push(x),interrupt:()=>{interrupts++;},close:()=>{closed++;},finishInput:()=>{}};
  }}));
  await session.start();
  assert.equal(states.at(-1).provider,'gemini_live');
  assert.deepEqual(callbacks.analyser.outputs,[],'the native mic must not be routed to speakers');
  callbacks.onSpeaking(true);
  assert.equal(fixture.track.enabled,true);
  session.interrupt();
  assert.equal(interrupts,1);
  callbacks.onTurn('Live user','Live assistant');
  await waitFor(()=>messages.length===2);
  callbacks.onFailure();
  assert.equal(closed,1);
  assert.equal(fixture.requestedPermissions,1);
  assert.equal(states.at(-1).issue,undefined);
  session.setMode('manual');
  fixture.frame(2200,0); session.manualTalk();
  fixture.frame(2600,0); session.manualTalk();
  await waitFor(()=>fixture.element.playCalls.length===2);
  fixture.element.dispatchEvent(new Event('ended'));
  await waitFor(()=>fixture.element.paused);
  assert.equal((await session.hangUp())?.mood_tag,'call_summary');
  const callIds=fixture.fetchPaths.filter(({path})=>['/api/chat','/api/voice/live-turn','/api/voice/summary'].includes(path))
    .map(({options})=>JSON.parse(options.body).callId);
  assert.equal(new Set(callIds).size,1);
  assert.equal(callIds.length,3);
  assert.ok(mic.includes(true));
});

test('failed Live setup with search retries once without tools on the same mic', async t=>{
  const fixture=browser(t,true), states=[];
  let attempts=0;
  const session=fixture.createSession(options(fixture,{onState:x=>states.push(x),liveFactory:config=>{
    const index=++attempts;
    return {start:async()=>{if(index===1){config.onFailure();throw new Error('Live setup refused');}},
      setMic:()=>{},interrupt:()=>{},close:()=>{},finishInput:()=>{}};
  }}));
  await session.start();
  assert.equal(attempts,2);
  assert.equal(fixture.requestedPermissions,1);
  assert.equal(states.at(-1).provider,'gemini_live');
  assert.deepEqual(fixture.fetchPaths.filter(x=>x.path==='/api/voice/live-token').map(x=>JSON.parse(x.options.body).withoutTools),[undefined,true]);
  session.dispose();
});

test('a rejected combined Live setup retries without search on the same mic', async t=>{
  const fixture=browser(t,'both'), attempts=[], states=[];
  const session=fixture.createSession(options(fixture,{onState:state=>states.push(state),liveFactory:config=>{
    attempts.push([config.searchEnabled,config.spaceTasksEnabled]);
    return {start:async()=>{if(config.searchEnabled)throw new Error('Live setup refused');},setMic:()=>{},interrupt:()=>{},close:()=>{},finishInput:()=>{}};
  }}));
  await session.start();
  assert.deepEqual(attempts,[[true,true],[false,true]]);
  assert.equal(fixture.requestedPermissions,1);
  assert.equal(states.at(-1).provider,'gemini_live');
  assert.deepEqual(fixture.fetchPaths.filter(x=>x.path==='/api/voice/live-token').map(x=>JSON.parse(x.options.body).withoutSearch),[undefined,true]);
});

test('Space mutation receipts notify the call owner only from its currently active Live engine', async t=>{
  const fixture=browser(t,'task-only'), changed=[];
  let active;
  const session=fixture.createSession(options(fixture,{onSpaceTaskChange:id=>changed.push(id),liveFactory:config=>{
    active=config;
    return {start:async()=>{},setMic:()=>{},interrupt:()=>{},close:()=>{},finishInput:()=>{}};
  }}));
  await session.start();
  active.onSpaceTaskChange('changed-space');
  active.onFailure();
  active.onSpaceTaskChange('stale-space');
  assert.deepEqual(changed,['changed-space']);
});

test('Call Captions diagnostic state accepts only allowlisted events from the current Live engine', async t=>{
  const fixture=browser(t,'both'), states=[];
  let active;
  const session=fixture.createSession(options(fixture,{onState:state=>states.push(state),liveFactory:config=>{
    active=config;
    return {start:async()=>{},setMic:()=>{},interrupt:()=>{},close:()=>{},finishInput:()=>{}};
  }}));
  await session.start();
  active.onToolDiagnostic?.('web_search','ok');
  assert.deepEqual(states.at(-1).toolDiagnostic,{tool:'web_search',outcome:'ok'});
  const count=states.length;
  active.onToolDiagnostic?.('inspect_space','raw private error');
  active.onToolDiagnostic?.('raw token or tool name','ok');
  assert.equal(states.length,count);
  active.onToolDiagnostic?.('manage_space_task','task_not_authorized');
  assert.deepEqual(states.at(-1).toolDiagnostic,{tool:'manage_space_task',outcome:'task_not_authorized'});
  active.onFailure();
  assert.equal(states.at(-1).toolDiagnostic,undefined);
  const afterFallback=states.length;
  active.onToolDiagnostic?.('inspect_space','inspected');
  assert.equal(states.length,afterFallback);
});

test('a failed task-only setup gets a fresh all-tools-disabled token before classic fallback', async t=>{
  const fixture=browser(t,'task-only'), attempts=[];
  const session=fixture.createSession(options(fixture,{liveFactory:config=>{
    attempts.push([config.searchEnabled,config.spaceTasksEnabled]);
    return {start:async()=>{throw new Error('Live setup refused');},setMic:()=>{},interrupt:()=>{},close:()=>{},finishInput:()=>{}};
  }}));
  await session.start();
  assert.deepEqual(attempts,[[false,true],[false,false]]);
  assert.equal(fixture.requestedPermissions,1);
  assert.deepEqual(fixture.fetchPaths.filter(x=>x.path==='/api/voice/live-token').map(x=>JSON.parse(x.options.body).withoutTools),[undefined,true]);
  session.dispose();
});

test('browser-speech fallback uses the selected locale and interrupt cancels its utterance', async t=>{
  const fixture=browser(t), states=[];
  fixture.setPlayback(()=>Response.json({fallback:'browser_speech'}));
  const session=fixture.createSession(options(fixture,{language:'ar',onState:state=>states.push(state)}));
  await session.start();
  session.setMode('manual');
  fixture.frame(2100,0);
  session.manualTalk();
  fixture.frame(2500,0);
  session.manualTalk();
  await waitFor(()=>fixture.speechCalls.length===1);
  const speech=fixture.speechCalls[0];
  assert.equal(speech.text,'Hi there');
  assert.equal(speech.lang,'ar-EG');
  assert.equal(fixture.track.enabled,false);
  assert.equal(states.at(-1).provider,undefined);
  speech.onstart?.();
  assert.equal(states.at(-1).provider,'browser_fallback');
  session.interrupt();
  assert.equal(fixture.speechCalls[1],'cancel');
  assert.equal(states.at(-1).phase,'listening');
  assert.equal(states.at(-1).recording,true);
  session.dispose();
});

test('a browser autoplay denial can retry the same reply from a new user gesture', async t=>{
  const fixture=browser(t), states=[];
  const actualPlay=fixture.element.play.bind(fixture.element);
  let blocked=false, attempted;
  fixture.element.play=()=>{
    if (fixture.element.src.startsWith('blob:')&&!blocked) {
      blocked=true;
      attempted=fixture.element.src;
      return Promise.reject(new DOMException('Gesture required','NotAllowedError'));
    }
    return actualPlay();
  };
  const session=fixture.createSession(options(fixture,{onState:state=>states.push(state)}));
  await session.start();
  session.setMode('manual');
  fixture.frame(2100,0);
  session.manualTalk();
  fixture.frame(2500,0);
  session.manualTalk();
  await waitFor(()=>states.at(-1).needsPlaybackTap);
  assert.equal(fixture.track.enabled,false);
  assert.equal(states.at(-1).provider,undefined);
  assert.ok(resolveObjectURL(attempted));
  session.allowPlayback();
  assert.equal(fixture.element.playCalls.at(-1),attempted);
  assert.equal(states.at(-1).needsPlaybackTap,false);
  fixture.element.dispatchEvent(new Event('playing'));
  assert.equal(states.at(-1).provider,'edge_tts');
  assert.equal(fixture.fetchPaths.filter(item=>item.path==='/api/voice/speak').length,1);
  session.dispose();
});

test('a WAV reply gets a provider only when playback starts and keeps its URL until ended', async t=>{
  const fixture=browser(t), states=[];
  fixture.setPlayback(()=>new Response('wav', {headers:{'Content-Type':'audio/wav','X-Zilli-TTS-Provider':'gemini_tts'}}));
  const session=fixture.createSession(options(fixture,{onState:state=>states.push(state)}));
  await session.start();
  session.setMode('manual');
  fixture.frame(2100,0);
  session.manualTalk();
  fixture.frame(2500,0);
  session.manualTalk();
  await waitFor(()=>fixture.element.playCalls.length===2);
  const url=fixture.element.src;
  assert.equal(resolveObjectURL(url)?.type,'audio/wav');
  assert.equal(states.at(-1).provider,undefined);
  fixture.element.dispatchEvent(new Event('playing'));
  assert.equal(states.at(-1).provider,'gemini_tts');
  assert.ok(resolveObjectURL(url));
  fixture.element.dispatchEvent(new Event('ended'));
  await waitFor(()=>states.at(-1).phase==='listening');
  assert.equal(resolveObjectURL(url),undefined);
  assert.equal(states.at(-1).provider,'gemini_tts');
});

test('an errored server player releases its URL and attributes playback to browser speech', async t=>{
  const fixture=browser(t), states=[];
  const session=fixture.createSession(options(fixture,{onState:state=>states.push(state)}));
  await session.start();
  session.setMode('manual');
  fixture.frame(2100,0);
  session.manualTalk();
  fixture.frame(2500,0);
  session.manualTalk();
  await waitFor(()=>fixture.element.playCalls.length===2);
  const url=fixture.element.src;
  fixture.element.dispatchEvent(new Event('playing'));
  assert.equal(states.at(-1).provider,'edge_tts');
  fixture.element.dispatchEvent(new Event('error'));
  await waitFor(()=>fixture.speechCalls.length===1);
  assert.equal(resolveObjectURL(url),undefined);
  assert.equal(states.at(-1).provider,undefined);
  fixture.speechCalls[0].onstart?.();
  assert.equal(states.at(-1).provider,'browser_fallback');
});

test('a denied server retry cannot claim its provider when browser speech starts instead', async t=>{
  const fixture=browser(t), states=[];
  const play=fixture.element.play.bind(fixture.element);
  fixture.element.play=()=>fixture.element.src.startsWith('blob:')
    ? Promise.reject(new DOMException('Blocked','NotAllowedError')) : play();
  const session=fixture.createSession(options(fixture,{onState:state=>states.push(state)}));
  await session.start();
  session.setMode('manual');
  fixture.frame(2100,0);
  session.manualTalk();
  fixture.frame(2500,0);
  session.manualTalk();
  await waitFor(()=>states.at(-1).needsPlaybackTap);
  const url=fixture.element.src;
  session.allowPlayback();
  await waitFor(()=>fixture.speechCalls.length===1);
  fixture.speechCalls[0].onstart?.();
  assert.equal(states.at(-1).provider,'browser_fallback');
  assert.equal(resolveObjectURL(url),undefined);
  assert.ok(states.every(state=>state.provider!=='edge_tts'));
});

const edgeVoiceHeaders = {'X-Zilli-TTS-Provider':'edge_tts','X-Zilli-TTS-Voice':'en-US-AriaNeural'};
const fillerFixture = query => query.has('check') ? new Response(null,{status:204,headers:edgeVoiceHeaders})
  : new Response(`filler ${query.get('idx')}`,{headers:{...edgeVoiceHeaders,'Content-Type':'audio/mpeg'}});
const edgeReply = () => new Response('real reply',{headers:{...edgeVoiceHeaders,'Content-Type':'audio/mpeg'}});
function manualTurn(fixture, session, at=2100) {
  session.setMode('manual');
  fixture.frame(at,0);
  session.manualTalk();
  fixture.frame(at+400,0);
  session.manualTalk();
}
function defer() {
  let resolve;
  const pending = new Promise(value=>{resolve=value;});
  return {pending,resolve};
}
async function warmFiller(t, fixture, session) {
  fixture.setFiller(fillerFixture);
  const urls = t.mock.method(URL,'createObjectURL');
  await session.start();
  await waitFor(()=>urls.mock.callCount()===3);
  assert.equal(fixture.element.playCalls.length,1,'prewarm must not play a clip');
  const warmRequests=fixture.fetchPaths.filter(({path})=>path.startsWith('/api/voice/filler?'));
  assert.deepEqual(warmRequests.map(({path})=>path),[...['check=primary','idx=0','idx=1','idx=2'].map(mode=>`/api/voice/filler?lang=en&gender=female&${mode}`)]);
  assert.equal(warmRequests[0].options.cache,'no-store');
  return urls.mock.calls.map(({result})=>result);
}

test('filler plays only after 1100ms, keeps thinking, pauses before the real audio, and rotates indices', async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  t.mock.method(Math,'random',()=>0);
  const fixture=browser(t), states=[];
  const session=fixture.createSession(options(fixture,{onState:state=>states.push(state)}));
  const clipUrls=await warmFiller(t,fixture,session);
  for (const index of [0,1]) {
    const reply=defer();
    fixture.setPlayback(()=>reply.pending);
    manualTurn(fixture,session,2100+index*2000);
    await waitFor(()=>fixture.fetchPaths.filter(({path})=>path==='/api/voice/speak').length===index+1);
    const before=fixture.element.playCalls.length;
    t.mock.timers.tick(1099);
    assert.equal(fixture.element.playCalls.length,before);
    t.mock.timers.tick(1);
    const filler=fixture.element.src;
    assert.equal(await resolveObjectURL(filler)?.text(),`filler ${index}`);
    assert.equal(fixture.element.playCalls.length,before+1);
    assert.equal(fixture.element.volume,.85);
    assert.equal(states.at(-1).phase,'thinking');
    assert.equal(states.at(-1).fillerPlaying,true);
    assert.equal(states.at(-1).provider,undefined);
    reply.resolve(edgeReply());
    await waitFor(()=>fixture.element.playCalls.length===before+2);
    assert.ok(fixture.element.pausedSources.includes(filler),'stop filler before handing the audio element to the reply');
    assert.equal(await resolveObjectURL(fixture.element.src)?.text(),'real reply');
    assert.equal(fixture.element.volume,1);
    assert.equal(states.at(-1).fillerPlaying,false);
    fixture.element.dispatchEvent(new Event('playing'));
    assert.equal(states.at(-1).provider,'edge_tts');
    fixture.element.dispatchEvent(new Event('ended'));
    await waitFor(()=>states.at(-1).phase==='listening');
  }
  await session.hangUp();
  assert.ok(clipUrls.every(url=>resolveObjectURL(url)===undefined));
});

test('filler stops before browser speech and stays off on the next turn', async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const fixture=browser(t), states=[];
  const session=fixture.createSession(options(fixture,{onState:state=>states.push(state)}));
  await warmFiller(t,fixture,session);
  const reply=defer();
  fixture.setPlayback(()=>reply.pending);
  manualTurn(fixture,session);
  await waitFor(()=>fixture.fetchPaths.some(({path})=>path==='/api/voice/speak'));
  t.mock.timers.tick(1100);
  assert.equal(states.at(-1).fillerPlaying,true);
  const speak=window.speechSynthesis.speak;
  window.speechSynthesis.speak=utterance=>{
    assert.equal(fixture.element.paused,true);
    assert.equal(fixture.element.src,'');
    assert.equal(states.at(-1).fillerPlaying,false);
    speak(utterance);
  };
  reply.resolve(Response.json({fallback:'browser_speech'},{headers:{'X-Zilli-TTS-Provider':'browser_fallback'}}));
  await waitFor(()=>fixture.speechCalls.length===1);
  fixture.speechCalls[0].onstart();
  fixture.speechCalls[0].onend();
  await waitFor(()=>states.at(-1).phase==='listening');
  fixture.setPlayback(()=>new Promise(()=>{}));
  manualTurn(fixture,session,4100);
  await waitFor(()=>fixture.fetchPaths.filter(({path})=>path==='/api/voice/speak').length===2);
  t.mock.timers.tick(1100);
  assert.equal(fixture.element.playCalls.length,2);
});

test('interrupt and active hang-up stop filler, detach the source, and ignore delayed replies', async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const action of ['interrupt','hangUp']) {
    await t.test(action, async sub=>{
      const fixture=browser(sub), states=[];
      const session=fixture.createSession(options(fixture,{onState:state=>states.push(state)}));
      const urls=await warmFiller(sub,fixture,session);
      const reply=defer();
      fixture.setPlayback(()=>reply.pending);
      manualTurn(fixture,session);
      await waitFor(()=>fixture.fetchPaths.some(({path})=>path==='/api/voice/speak'));
      t.mock.timers.tick(1100);
      assert.equal(states.at(-1).fillerPlaying,true);
      await session[action]();
      assert.equal(fixture.element.paused,true);
      assert.equal(fixture.element.src,'');
      assert.equal(fixture.fetchPaths.find(({path})=>path==='/api/voice/speak').options.signal.aborted,true);
      if (action==='interrupt') {
        assert.equal(states.at(-1).phase,'listening');
        assert.equal(states.at(-1).fillerPlaying,false);
      } else assert.ok(urls.every(url=>resolveObjectURL(url)===undefined));
      reply.resolve(edgeReply());
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(fixture.element.playCalls.length,2);
    });
  }
});

test('a fast reply never plays filler, even when all clips are prewarmed', async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const fixture=browser(t);
  const session=fixture.createSession(options(fixture));
  await warmFiller(t,fixture,session);
  fixture.setPlayback(edgeReply);
  manualTurn(fixture,session);
  await waitFor(()=>fixture.element.playCalls.length===2);
  t.mock.timers.tick(1100);
  assert.equal(fixture.element.playCalls.length,2);
  assert.equal(await resolveObjectURL(fixture.element.src)?.text(),'real reply');
});

test('a non-Edge primary silently skips clip requests and has no effect on reply playback', async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const fixture=browser(t);
  const session=fixture.createSession(options(fixture));
  await session.start();
  const pending=defer();
  fixture.setPlayback(()=>pending.pending);
  manualTurn(fixture,session);
  await waitFor(()=>fixture.fetchPaths.some(({path})=>path==='/api/voice/speak'));
  t.mock.timers.tick(1100);
  assert.equal(fixture.element.playCalls.length,1);
  assert.equal(fixture.fetchPaths.filter(({path})=>path.startsWith('/api/voice/filler?')).length,1);
  pending.resolve(edgeReply());
  await waitFor(()=>fixture.element.playCalls.length===2);
});

test('unlock resumes interrupted audio and retries the same paused reply without opening the mic', async t=>{
  const fixture=browser(t);
  const session=fixture.createSession(options(fixture));
  await session.start();
  manualTurn(fixture,session);
  await waitFor(()=>fixture.element.playCalls.length===2);
  const url=fixture.element.src;
  const before=fixture.context.resumes;
  document.visibilityState='hidden';
  fixture.context.state='interrupted';
  fixture.element.pause();
  fixture.context.dispatchEvent(new Event('statechange'));
  assert.equal(fixture.context.resumes,before);
  document.visibilityState='visible';
  document.dispatchEvent(new Event('visibilitychange'));
  await waitFor(()=>fixture.element.playCalls.length===3);
  assert.equal(fixture.context.resumes,before+1);
  assert.equal(fixture.element.playCalls.at(-1),url);
  assert.ok(resolveObjectURL(url));
  assert.equal(fixture.requestedPermissions,1);
  assert.equal(fixture.track.enabled,false);
  fixture.context.state='suspended';
  fixture.context.dispatchEvent(new Event('statechange'));
  assert.equal(fixture.context.resumes,before+2);
  session.dispose();
  document.dispatchEvent(new Event('visibilitychange'));
  fixture.context.dispatchEvent(new Event('statechange'));
  assert.equal(fixture.context.resumes,before+2);
});

test('private routes the real Web Audio destination and does not unmute or reacquire capture', async t=>{
  const fixture=browser(t), states=[], sinks=[], elementSinks=[];
  fixture.devices.enumerateDevices=async()=>[
    {kind:'audiooutput',deviceId:'external-speakers',label:'USB Speakers'},
    {kind:'audiooutput',deviceId:'headset',label:'Bluetooth Headset'},
  ];
  window.AudioContext.prototype.setSinkId=async id=>{sinks.push(id);};
  fixture.element.setSinkId=async id=>{elementSinks.push(id);};
  const session=fixture.createSession(options(fixture,{onState:state=>states.push(state)}));
  await session.start();
  assert.equal(navigator.audioSession.type,'play-and-record');
  session.setMuted(true);
  session.setPrivateOutput(true);
  await waitFor(()=>sinks.length===1);
  assert.deepEqual(sinks,['headset']);
  assert.deepEqual(elementSinks,[]);
  assert.equal(states.at(-1).privateOutput,true);
  assert.equal(states.at(-1).muted,true);
  assert.equal(fixture.track.enabled,false);
  assert.equal(navigator.audioSession.type,'playback');
  assert.ok(fixture.context.outputGain.gain.value<1);
  session.setPrivateOutput(false);
  await waitFor(()=>sinks.length===2);
  assert.deepEqual(sinks,['headset','']);
  assert.equal(fixture.context.outputGain.gain.value,1);
  session.setMuted(false);
  assert.equal(navigator.audioSession.type,'play-and-record');
  assert.equal(fixture.requestedPermissions,1);
  session.dispose();
  assert.equal(navigator.audioSession.type,'ambient');
});

test('when there is no headphone route, private still attenuates browser speech', async t=>{
  const fixture=browser(t), sinks=[];
  fixture.devices.enumerateDevices=async()=>[{kind:'audiooutput',deviceId:'speakers',label:'USB Speakers'}];
  window.AudioContext.prototype.setSinkId=async id=>{sinks.push(id);};
  fixture.setPlayback(()=>Response.json({fallback:'browser_speech'}));
  const session=fixture.createSession(options(fixture));
  await session.start();
  session.setPrivateOutput(true);
  manualTurn(fixture,session);
  await waitFor(()=>fixture.speechCalls.length===1);
  assert.deepEqual(sinks,[]);
  assert.ok(fixture.speechCalls[0].volume>0 && fixture.speechCalls[0].volume<1);
});

test('a visible audio context still blocked after auto-resume offers a tap without reopening capture', async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const fixture=browser(t), states=[];
  const session=fixture.createSession(options(fixture,{onState:state=>states.push(state)}));
  await session.start();
  fixture.context.state='interrupted';
  const realResume=fixture.context.resume.bind(fixture.context);
  fixture.context.resume=()=>new Promise(()=>{});
  fixture.context.dispatchEvent(new Event('statechange'));
  t.mock.timers.tick(1000);
  assert.equal(states.at(-1).needsAudioResume,true);
  fixture.context.resume=realResume;
  session.allowPlayback();
  await waitFor(()=>states.at(-1).needsAudioResume===false);
  assert.equal(fixture.context.state,'running');
  assert.equal(fixture.requestedPermissions,1);
});

test('speaker restoration waits for the pending headset sink change', async t=>{
  const fixture=browser(t), sinks=[], headsetChange=defer();
  fixture.devices.enumerateDevices=async()=>[{kind:'audiooutput',deviceId:'headset',label:'Bluetooth Headset'}];
  window.AudioContext.prototype.setSinkId=async function(id) {
    sinks.push(id);
    if (id==='headset') await headsetChange.pending;
    this.sinkId=id;
  };
  const session=fixture.createSession(options(fixture));
  await session.start();
  session.setPrivateOutput(true);
  await waitFor(()=>sinks.length===1);
  session.setPrivateOutput(false);
  const whilePending=[...sinks];
  headsetChange.resolve();
  await waitFor(()=>sinks.length===2);
  assert.deepEqual(whilePending,['headset']);
  assert.deepEqual(sinks,['headset','']);
  assert.equal(fixture.context.sinkId,'');
});
