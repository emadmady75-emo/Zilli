import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { VoiceCallSession } from '../src/lib/voice/client-call.ts';

function browser(t) {
  let pendingFrame, fetchPaths = [], recorders = [], analyserCount = 0, time = 1_000, level = 0, context, element = new EventTarget(), speechCalls = [], requestedPermissions = 0;
  let playerReply = () => new Response(new Blob(['audio'],{type:'audio/mpeg'}), {headers:{'X-Zilli-TTS-Provider':'edge_tts'}});
  const sessions = [];
  t.after(()=>sessions.forEach(session=>session.dispose()));
  const track = Object.assign(new EventTarget(), { enabled:true, stopped:false, stop() { this.stopped=true; } });
  const stream = { getAudioTracks:()=>[track], getTracks:()=>[track] };
  t.mock.method(globalThis.performance,'now',()=>time);
  t.mock.method(globalThis,'fetch',async (path,options)=>{
    fetchPaths.push({path,options});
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
  const globals = {
    navigator: {mediaDevices:devices},
    window: {AudioContext: class {
      constructor(){context=this;this.destination={};this.state='suspended';}
      resume(){this.state='running';return Promise.resolve();}
      close(){this.state='closed';return Promise.resolve();}
      createMediaStreamSource(){return {connect(){},disconnect(){}};}
      createMediaElementSource(){return {connect(){},disconnect(){}};}
      createAnalyser(){analyserCount++; return {fftSize:8,connect(){},disconnect(){},getFloatTimeDomainData(data){data.fill(level);}};}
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
  Object.assign(element,{src:'',playCalls:[],paused:true,play(){this.playCalls.push(this.src);this.paused=false;return Promise.resolve();},pause(){this.paused=true;},load(){},setAttribute(){},hasAttribute(){return !!this.src;},removeAttribute(){this.src='';}});
  function frame(ms,value){time=ms;level=value;const run=pendingFrame;pendingFrame=undefined;run?.(ms);}
  return {element,track,stream,recorders,devices,frame,fetchPaths,speechCalls,setPlayback(fn){playerReply=fn;},createSession(options){const session=new VoiceCallSession(options);sessions.push(session);return session;},get context(){return context;},get analyserCount(){return analyserCount;},get requestedPermissions(){return requestedPermissions;}};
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
  assert.deepEqual(fixture.fetchPaths,[]);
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
  assert.deepEqual(fixture.fetchPaths,[]);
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
