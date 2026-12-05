// Offline Chromium coverage: node tests/sprint9b-chat-controls-browser.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import ts from 'typescript';

const root=fileURLToPath(new URL('../',import.meta.url));
const modules=new Map();
let css='';
function bundle(file,inline) {
  if(modules.has(file)) return modules.get(file).id;
  const info={id:modules.size,code:'',deps:{}};
  modules.set(file,info);
  if(file.endsWith('.css')) {css+=readFileSync(file,'utf8').replace(/^@import 'tailwindcss';/m,'');return info.id;}
  const source=inline??readFileSync(file,'utf8');
  info.code=/\.tsx?$/.test(file)?ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}}).outputText:source;
  for(const [,name] of info.code.matchAll(/\brequire\(['"]([^'"]+)['"]\)/g)) {
    const candidate=name.startsWith('@/')?join(root,'src',name.slice(2)):resolve(dirname(file),name);
    const path=/^(\.|@\/)/.test(name)?[candidate,`${candidate}.ts`,`${candidate}.tsx`].find(existsSync):createRequire(file).resolve(name);
    assert.ok(path,`Missing ${name} from ${file}`);
    info.deps[name]=bundle(path);
  }
  return info.id;
}

const entry=bundle(join(root,'tests','sprint9b-harness.tsx'),`
  import { useState } from 'react';
  import { createRoot } from 'react-dom/client';
  import { MessageActions } from '@/components/message-actions';
  import { useMessageListen } from '@/components/message-listen';
  import { VoiceNotePlayer } from '@/components/voice-note-player';
  import { useVoiceNoteComposer, VoiceNoteRecordingBar, voiceNoteComposerCopy } from '@/components/voice-note-composer';
  import { chatRequest } from '@/lib/timeline/chat-client';
  import { messageCopyText } from '@/lib/timeline/message-copy';
  import '@/app/globals.css';
  import '@/components/message-actions.css';
  const language=location.search?'ar':'en';
  const assistant={id:'assistant',role:'assistant',mood_tag:'anchor',content:'**You did it!** [[VOICE_NOTE]]'};
  document.documentElement.dir=language==='ar'?'rtl':'ltr';
  function Harness() {
    const [blocked,setBlocked]=useState(false);
    const voice=useVoiceNoteComposer(language,blocked,content=>void fetch('/api/chat',{method:'POST',...chatRequest({mode:'message',content,voiceNote:true})}));
    const player=useMessageListen('offline','aoede',language,blocked||voice.recording);
    const input={messageId:assistant.id,text:'You did it!',language,companionGender:'female',voicePreset:'aoede',pausable:true};
    return <main><audio ref={player.audio} hidden preload="none"/>
      <button onClick={()=>setBlocked(value=>!value)}>Change phase</button>
      <article className="message-thread"><div className="message assistant">
        <MessageActions id={assistant.id} language={language} open={false} onToggle={()=>{}} replyDisabled={false} replyUnavailable={false} onReply={()=>{}} copyText={messageCopyText(assistant)}/>
        <VoiceNotePlayer language={language} duration={player.state?.duration} listen={{phase:player.state?.phase,canPause:player.state?.canPause,disabled:blocked||voice.recording,onClick:()=>player.toggle(input)}}><p>You did it!</p></VoiceNotePlayer>
      </div></article>
      <footer className="compose">{voice.recording?<VoiceNoteRecordingBar language={language} reducedMotion={false} voice={voice}/>:<button disabled={blocked} onClick={voice.start}>{voiceNoteComposerCopy[language].mic}</button>}
        {voice.issue&&<div role="status">{voiceNoteComposerCopy[language][voice.issue]}</div>}
      </footer>
    </main>;
  }
  createRoot(document.querySelector('#root')).render(<Harness/>);
`);
const script=`const process={env:{NODE_ENV:'production'}};const defs=[${[...modules.values()].map(m=>`[function(module,exports,require){${m.code}\n},${JSON.stringify(m.deps)}]`).join(',')}];const cache={};function load(id){if(!cache[id]){const m=cache[id]={exports:{}};defs[id][0](m,m.exports,name=>load(defs[id][1][name]));}return cache[id].exports;}load(${entry});`;
const wave=Buffer.alloc(44+16_000*3);
wave.write('RIFF');wave.writeUInt32LE(wave.length-8,4);wave.write('WAVEfmt ',8);wave.writeUInt32LE(16,16);
wave.writeUInt16LE(1,20);wave.writeUInt16LE(1,22);wave.writeUInt32LE(8_000,24);wave.writeUInt32LE(16_000,28);wave.writeUInt16LE(2,32);wave.writeUInt16LE(16,34);wave.write('data',36);wave.writeUInt32LE(wave.length-44,40);
const browser=await chromium.launch({channel:process.env.MARED_BROWSER_CHANNEL||'chrome',args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']});
try {
  const context=await browser.newContext({viewport:{width:390,height:720},hasTouch:true,isMobile:true,permissions:['microphone','clipboard-read','clipboard-write']});
  const requests=[], page=await context.newPage(), errors=[];
  let speech='This is a synthetic voice note.';
  let delayed=false,unblock;
  page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(()=>{
    window.capture=[];
    const schedule=window.setTimeout.bind(window);
    window.setTimeout=(callback,ms,...args)=>schedule(callback,window.fastDeadline&&ms===90_000?750:ms,...args);
    const get=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia=async (...args)=>{
      const stream=await get(...args);window.capture.push(...stream.getTracks());return stream;
    };
  });
  await page.route('**/*',async route=>{
    const request=route.request(),url=new URL(request.url());
    if(url.hostname!=='voice.test') return route.abort();
    if(url.pathname==='/') return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style"><div id="root"></div><script src="/script"></script>'});
    if(url.pathname==='/script') return route.fulfill({contentType:'application/javascript',body:script});
    if(url.pathname==='/style') return route.fulfill({contentType:'text/css',body:css});
    if(url.pathname==='/api/voice/speak') {
      requests.push({path:url.pathname,body:request.postDataJSON()});
      return route.fulfill({contentType:'audio/wav',body:wave});
    }
    if(url.pathname==='/api/voice/transcribe') {
      requests.push({path:url.pathname,contentType:request.headers()['content-type'],body:request.postDataBuffer().toString('latin1')});
      if(delayed) await new Promise(resolve=>{unblock=resolve;});
      return route.fulfill({json:{text:speech}}).catch(()=>{});
    }
    if(url.pathname==='/api/chat') {
      requests.push({path:url.pathname,body:request.postDataJSON(),contentType:request.headers()['content-type']});
      return route.fulfill({json:{ok:true}});
    }
    return route.fulfill({status:404});
  });
  await page.goto('https://voice.test/');
  const button=name=>page.getByRole('button',{name,exact:true});
  const waitStopped=()=>page.waitForFunction(()=>window.capture.at(-1)?.readyState==='ended');
  await button('Show text').waitFor();
  assert.equal(requests.length,0);
  assert.equal(await page.getByText('You did it!',{exact:true}).isVisible(),false);
  await button('Show text').click();
  await page.getByText('You did it!',{exact:true}).waitFor();
  await button('Hide text').click();
  assert.equal(await page.getByText('You did it!',{exact:true}).isVisible(),false);

  const copiedAt=Date.now();
  await button('Copy message').click();
  await button('Copied').waitFor();
  assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'You did it!');
  await button('Copy message').waitFor();
  assert.ok(Date.now()-copiedAt>=1_700);
  await page.evaluate(async()=>{await navigator.clipboard.writeText('before fallback');window.nativeClipboard=navigator.clipboard;Object.defineProperty(navigator,'clipboard',{configurable:true,value:undefined});});
  await button('Copy message').click();
  await button('Copied').waitFor();
  assert.equal(await page.evaluate(()=>window.nativeClipboard.readText()),'You did it!');
  assert.equal(await page.locator('textarea').count(),0);
  await page.evaluate(()=>delete navigator.clipboard);

  await page.getByText('Duration unavailable',{exact:true}).waitFor();
  await button('Play voice note').click();
  await button('Pause voice note').waitFor();
  await page.locator('.voice-note-playback').getByText('00:03',{exact:true}).waitFor();
  await button('Pause voice note').click();
  await button('Resume voice note').click();
  await button('Pause voice note').waitFor();
  await button('Pause voice note').click();
  assert.equal(requests.filter(r=>r.path==='/api/voice/speak').length,1);
  assert.equal(requests[0].body.purpose,'listen');

  await button('Record voice note').click();
  await page.getByText('Recording voice note',{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>window.capture.at(-1).readyState),'live');
  for (const name of ['Cancel voice note','Send voice note']) {
    const bounds=await button(name).boundingBox();
    assert.ok(bounds.width>=44&&bounds.height>=44&&bounds.x>=0&&bounds.x+bounds.width<=390);
  }
  await button('Cancel voice note').click();
  await waitStopped();
  assert.equal(requests.length,1);
  await button('Record voice note').click();
  await page.getByText('Recording voice note',{exact:true}).waitFor();
  await button('Change phase').click();
  await waitStopped();
  assert.equal(requests.length,1);
  await button('Change phase').click();

  await button('Record voice note').click();
  await page.getByText('Recording voice note',{exact:true}).waitFor();
  await page.locator('.voice-note-recording').getByText('00:01',{exact:true}).waitFor();
  const chat=page.waitForResponse('**/api/chat');
  await button('Send voice note').click();
  await waitStopped();
  await chat;
  await button('Record voice note').waitFor();
  assert.deepEqual(requests.map(r=>r.path),['/api/voice/speak','/api/voice/transcribe','/api/chat']);
  assert.match(requests[1].contentType,/^multipart\/form-data; boundary=/);
  assert.match(requests[1].body,/filename="recording\.webm"/);
  assert.equal(requests[2].body.voiceNote,true);
  assert.equal(requests[2].body.content,speech);
  assert.equal(requests[2].body.replyToMessageId,undefined);
  assert.equal(requests[2].contentType,'application/json');

  speech=' ';
  await button('Record voice note').click();
  await page.locator('.voice-note-recording').getByText('00:01',{exact:true}).waitFor();
  await button('Send voice note').click();
  await page.getByText('No speech heard. Try recording again.',{exact:true}).waitFor();
  assert.equal(requests.filter(r=>r.path==='/api/chat').length,1);
  delayed=true;speech='This late transcript must not send.';
  await button('Record voice note').click();
  await page.locator('.voice-note-recording').getByText('00:01',{exact:true}).waitFor();
  const transcription=page.waitForRequest('**/api/voice/transcribe');
  await button('Send voice note').click();
  await page.getByText('Transcribing…',{exact:true}).waitFor();
  await transcription;
  const abort=page.waitForEvent('requestfailed',{predicate:r=>r.url().endsWith('/api/voice/transcribe'),timeout:5_000});
  await button('Cancel voice note').click();
  await abort;
  unblock?.();
  assert.equal(requests.filter(r=>r.path==='/api/chat').length,1);

  delayed=false;speech='Explicitly sent after the recording cap.';
  await page.evaluate(()=>{window.fastDeadline=true;});
  await button('Record voice note').click();
  await page.getByText('90-second limit reached. Send or cancel.',{exact:true}).waitFor();
  await page.locator('.voice-note-recording').getByText('01:30',{exact:true}).waitFor();
  await waitStopped();
  assert.equal(requests.filter(r=>r.path==='/api/voice/transcribe').length,3);
  const cappedChat=page.waitForResponse('**/api/chat');
  await button('Send voice note').click();
  await cappedChat;
  assert.equal(requests.filter(r=>r.path==='/api/chat').length,2);

  await page.goto('https://voice.test/?ar');
  await button('عرض النص').click();
  assert.equal(await page.locator('html').getAttribute('dir'),'rtl');
  await button('سجّل فويس نوت').click();
  await page.getByText('بنسجّل فويس نوت',{exact:true}).waitFor();
  await page.evaluate(()=>window.dispatchEvent(new Event('pagehide')));
  await waitStopped();
  assert.deepEqual(errors,[]);
  console.log('Chromium chat controls passed (native clipboard, synthetic microphone, on-demand cached audio, RTL).');
} finally {await browser.close();}
