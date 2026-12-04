// Optional synthetic Chromium smoke: node tests/voice-client-browser.mjs
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import ts from 'typescript';
import { transform } from 'lightningcss';

const root = fileURLToPath(new URL('../', import.meta.url));
const modules = new Map();
let css = '';
function bundle(file, inline) {
  if (modules.has(file)) return modules.get(file).id;
  const info = { id: modules.size, code: '', deps: {} };
  modules.set(file, info);
  if (file.endsWith('.css')) {
    const sheet = transform({ filename: file, code: readFileSync(file), cssModules: file.endsWith('.module.css') });
    css += `${sheet.code.toString()}\n`;
    info.code = `module.exports = ${JSON.stringify(Object.fromEntries(Object.entries(sheet.exports || {}).map(([key, value]) => [key, value.name])))};`;
    return info.id;
  }
  const source = inline ?? readFileSync(file, 'utf8');
  info.code = file.endsWith('.tsx') || file.endsWith('.ts') ? ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText : source;
  for (const [, name] of info.code.matchAll(/\brequire\(['"]([^'"]+)['"]\)/g)) {
    const candidate = name.startsWith('@/') ? join(root, 'src', name.slice(2)) : resolve(dirname(file), name);
    const resolved = /^(\.|@\/)/.test(name)
      ? [candidate, `${candidate}.ts`, `${candidate}.tsx`].find(existsSync)
      : createRequire(file).resolve(name);
    assert.ok(resolved && existsSync(resolved), `Harness could not resolve ${name} from ${file}`);
    info.deps[name] = bundle(resolved);
  }
  return info.id;
}
const entry = bundle(join(root, 'tests', 'voice-harness-entry.tsx'), `
  import { useState } from 'react';
  import { createRoot } from 'react-dom/client';
  import { VoiceCall } from '../src/components/voice-call';
  const ar = location.search.includes('ar');
  window.delivered = [];
  function Lab() {
    const [open, setOpen] = useState(false);
    window.forceLock = () => setOpen(false);
    return <><button onClick={() => setOpen(true)}>Open test call</button>{open && <VoiceCall language={ar ? 'ar' : 'en'} name={ar ? 'نور' : 'Nour'} gender="female" avatar="nour_classic" aura="#7c3aed" reducedMotion={ar} onClose={() => setOpen(false)} onMessages={items => window.delivered.push(...items)} />}</>;
  }
  createRoot(document.querySelector('#root')).render(<Lab />);
`);
const js = `const process={env:{NODE_ENV:'production'}};const defs=[${[...modules.values()].map(m => `[function(module,exports,require){${m.code}\n},${JSON.stringify(m.deps)}]`).join(',')}];const cache={};function load(id){if(!cache[id]){const m=cache[id]={exports:{}};defs[id][0](m,m.exports,name=>load(defs[id][1][name]));}return cache[id].exports;}load(${entry});`;
// A short tone followed by silence exercises the real Chromium capture/encoding/VAD path.
function wave(seconds, audibleSeconds) {
  const rate = 48_000;
  const bytes = Buffer.alloc(44 + 2 * rate * seconds);
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24); bytes.writeUInt32LE(rate * 2, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36); bytes.writeUInt32LE(bytes.length - 44, 40);
  for (let sample = 0; sample < rate * audibleSeconds; sample++) bytes.writeInt16LE(Math.round(Math.sin(sample * 2 * Math.PI * 240 / rate) * 10_000), 44 + 2 * sample);
  return bytes;
}
// Repeat a silent MPEG-1 Layer III frame (~1 second total); no encoder dependency.
const mp3Frame = Buffer.alloc(417);
mp3Frame.set([0xff, 0xfb, 0x90, 0xc4]); // 128 kbps, 44.1 kHz, mono, no padding
const mp3 = Buffer.concat(Array(40).fill(mp3Frame));
const scratch = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'hermes', 'cache', 'scratch') : process.env.TMPDIR;
assert.ok(scratch, 'Set TMPDIR to a scratch directory');
const temp = mkdtempSync(join(scratch, 'mared-voice-client-'));
const seed = join(temp, 'fake-mic.wav');
writeFileSync(seed, wave(9, 1));
const requests = [];
let fillerMode = false;
const edgeHeaders = {'X-Zilli-TTS-Provider':'edge_tts', 'X-Zilli-TTS-Voice':'en-US-AriaNeural'};
const server = createServer(async (req, res) => {
  if (req.url === '/script') { res.writeHead(200, { 'Content-Type':'text/javascript; charset=utf-8' }); return res.end(js); }
  if (req.url === '/style') { res.writeHead(200, { 'Content-Type':'text/css' }); return res.end(css); }
  if (req.url === '/' || req.url === '/?ar' || req.url === '/?fillers') {
    res.writeHead(200, { 'Content-Type':'text/html; charset=utf-8' });
    return res.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style"><main id="root"></main><script src="/script"></script>');
  }
  if (!req.url.startsWith('/api/')) { res.writeHead(204); return res.end(); }
  if (req.url.startsWith('/api/voice/filler?')) {
    if (!fillerMode) { res.writeHead(204); return res.end(); }
    requests.push({url:req.url});
    const query = new URL(req.url,'http://fixture.test').searchParams;
    if (query.get('check') === 'primary') { res.writeHead(204,edgeHeaders); return res.end(); }
    res.writeHead(200, {...edgeHeaders,'Content-Type':'audio/mpeg'});
    return res.end(mp3);
  }
  const parts = [];
  for await (const chunk of req) parts.push(chunk);
  const raw = Buffer.concat(parts).toString();
  const body = req.url.endsWith('/transcribe') ? raw : JSON.parse(raw);
  requests.push({ url: req.url, body });
  const row = (role, content, extra = {}) => ({ id: crypto.randomUUID(), role, content, created_at: new Date().toISOString(), mood_tag: 'copilot', ...extra });
  if (req.url === '/api/chat') {
    res.writeHead(200, { 'Content-Type':'text/event-stream' });
    const sse = (type, data) => `data: ${JSON.stringify({ type, data })}\n\n`;
    return res.end(sse('user', row('user', body.content, { id: body.messageId })) + sse('done', row('assistant', '[Persisted live search marker]', {
      sessionText: 'The garden looks good.', sources: [{ title:'Garden Guide', url:'https://example.test/guide' }],
    })));
  }
  if (req.url === '/api/voice/speak') {
    if (fillerMode) {
      await new Promise(resolve=>setTimeout(resolve,1650));
      res.writeHead(200, {...edgeHeaders,'Content-Type':'audio/mpeg'});
      return res.end(mp3);
    }
    const turn = requests.filter(item => item.url === req.url).length;
    if (turn === 2) {
      res.writeHead(200, { 'Content-Type':'audio/mpeg', 'X-Zilli-TTS-Provider':'edge_tts' });
      return res.end(mp3);
    }
    res.writeHead(200, { 'Content-Type':'audio/wav', 'X-Zilli-TTS-Provider':'gemini_tts' });
    return res.end(turn === 1 ? wave(5, 5) : 'not valid WAV');
  }
  res.writeHead(200, { 'Content-Type':'application/json' });
  return res.end(JSON.stringify(req.url.endsWith('/summary') ? { message:row('assistant','Garden summary',{ mood_tag:'call_summary' }) } : { text:'How is the garden?' }));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
let page;
const errors = [];
try {
  browser = await chromium.launch({ channel: process.env.MARED_BROWSER_CHANNEL || 'chrome', args: ['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${seed}%%noloop`] });
  page = await browser.newPage({ viewport:{ width:390,height:844 }, isMobile:true, hasTouch:true });
  page.setDefaultTimeout(10_000);
  page.on('pageerror', error => errors.push(error));
  await page.addInitScript(() => {
    window.streams = [];
    window.audioUrls = [];
    window.revokedUrls = [];
    window.speechUtterances = [];
    window.wakeRequests = 0;
    window.wakeReleases = 0;
    if (location.search === '?ar') {
      Object.defineProperty(navigator, 'userAgent', { value:'iPhone' });
      const permission = window.micPermission = Object.assign(new EventTarget(), { state:'granted' });
      const query = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = descriptor => descriptor.name === 'microphone' ? Promise.resolve(permission) : query(descriptor);
      Object.defineProperty(navigator, 'wakeLock', { value:{ async request(type) {
        if (type !== 'screen') throw new Error('Unexpected lock type');
        window.wakeRequests++;
        return Object.assign(new EventTarget(), { released:false, async release() {
          this.released = true;
          window.wakeReleases++;
          this.dispatchEvent(new Event('release'));
        } });
      } } });
    }
    // Use the real decoder to reject a corrupt WAV, but stub system speech events.
    const synth = speechSynthesis;
    synth.getVoices = () => [];
    synth.speak = utterance => {
      window.speechUtterances.push(utterance.text);
      setTimeout(() => utterance.onstart?.(), 0);
      setTimeout(() => utterance.onend?.(), 500);
    };
    const { createObjectURL, revokeObjectURL } = URL;
    URL.createObjectURL = blob => {
      const url = createObjectURL.call(URL, blob);
      window.audioUrls.push({ url, type:blob.type });
      return url;
    };
    URL.revokeObjectURL = url => {
      window.revokedUrls.push(url);
      return revokeObjectURL.call(URL, url);
    };
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (...args) => {
      try { const stream = await real(...args); window.streams.push(stream); return stream; }
      catch (error) { window.mediaError = String(error); throw error; }
    };
  });
  await page.goto(origin);
  await page.getByRole('button',{name:'Open test call'}).click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  await dialog.getByText('Talk with your shadow, without typing.', {exact:true}).waitFor();
  assert.equal(await page.evaluate(() => window.streams.length),0);
  const start = page.getByRole('button',{name:'Start call'});
  assert.equal(await start.evaluate(el=>el===document.activeElement),true);
  await start.click();
  await page.getByRole('status').filter({ hasText:'Listening…' }).waitFor();
  // A transform and the actual microphone both respond to the synthetic waveform.
  await page.waitForFunction(() => Number(getComputedStyle(document.querySelector('[class*="outerRing"]')).transform.split('(')[1].split(',')[0])>1.005);
  await page.waitForFunction(() => document.querySelector('audio')?.src.startsWith('blob:') && document.querySelector('audio').currentTime > 0);
  const firstUrl = await page.evaluate(() => window.audioUrls[0]);
  assert.equal(firstUrl.type, 'audio/wav');
  assert.deepEqual(await page.evaluate(() => window.revokedUrls), []);
  const badge = dialog.getByText('Gemini TTS', { exact:true });
  assert.equal(await badge.count(), 0);
  await page.getByRole('button',{name:'Captions'}).click();
  await page.getByRole('link',{name:'Garden Guide'}).waitFor();
  await badge.waitFor({timeout:2_000});
  await page.getByRole('button',{name:'Captions'}).click();
  await badge.waitFor({state:'hidden'});
  await page.getByRole('button',{name:'Captions'}).click();
  assert.equal(await page.evaluate(() => window.streams[0].getAudioTracks()[0].enabled),false);
  assert.ok(requests.find(item=>item.url.endsWith('/transcribe')).body.includes('recording.webm'));
  await page.getByRole('button',{name:'Interrupt & talk'}).last().click();
  await page.getByRole('status').filter({ hasText:'Listening…' }).waitFor();
  assert.equal(await page.locator('audio').evaluate(el=>el.paused),true);
  assert.deepEqual(await page.evaluate(() => window.revokedUrls), [firstUrl.url]);
  await page.getByRole('button',{name:'Manual mode'}).click();
  assert.equal(await page.evaluate(() => window.streams[0].getAudioTracks()[0].enabled),false);
  await page.getByRole('button',{name:'Mute mic'}).click();
  assert.equal(await page.getByRole('button',{name:'Mute mic'}).getAttribute('aria-pressed'),'true');
  await page.getByRole('button',{name:'Mute mic'}).click();
  await page.getByRole('button',{name:'Tap to talk'}).click();
  await page.waitForTimeout(350); // manual minimum duration
  await page.getByRole('button',{name:'Send recording'}).click();
  await page.waitForFunction(() => window.audioUrls.length === 2 && document.querySelector('audio')?.currentTime > 0);
  const secondUrl = await page.evaluate(() => window.audioUrls[1]);
  assert.equal(secondUrl.type, 'audio/mpeg');
  assert.deepEqual(await page.evaluate(() => window.revokedUrls), [firstUrl.url]);
  await page.getByRole('status').filter({hasText:'Ready to listen'}).waitFor();
  assert.deepEqual(await page.evaluate(() => window.revokedUrls), [firstUrl.url, secondUrl.url]);
  assert.equal(await dialog.getByText('Edge TTS', {exact:true}).isVisible(),true);
  await page.getByRole('button',{name:'Tap to talk'}).click();
  await page.waitForTimeout(350);
  await page.getByRole('button',{name:'Send recording'}).click();
  await dialog.getByText('Browser voice', {exact:true}).waitFor();
  assert.equal(await badge.count(), 0);
  assert.deepEqual(await page.evaluate(() => window.speechUtterances), ['The garden looks good.']);
  const thirdUrl = await page.evaluate(() => window.audioUrls[2].url);
  assert.deepEqual(await page.evaluate(() => window.revokedUrls), [firstUrl.url, secondUrl.url, thirdUrl]);
  await page.getByRole('status').filter({hasText:'Ready to listen'}).waitFor();
  await page.getByRole('button',{name:'End call'}).last().click();
  await dialog.waitFor({state:'hidden'});
  await page.waitForFunction(() => window.delivered.length===7);
  const delivered = await page.evaluate(()=>window.delivered);
  assert.ok(delivered.some(row=>row.content==='[Persisted live search marker]'));
  assert.ok(delivered.every(row=>!('sessionText' in row)));
  assert.equal(delivered.at(-1).mood_tag,'call_summary');
  assert.equal(await page.evaluate(() => window.streams[0].getAudioTracks()[0].readyState),'ended');

  await page.goto(`${origin}/?ar`);
  await page.getByRole('button',{name:'Open test call'}).click();
  await dialog.getByText('اتكلم مع ظلّك من غير كتابة.', {exact:true}).waitFor();
  assert.equal(await page.evaluate(() => window.wakeRequests),0);
  const permissionPrompt = dialog.getByText('المتصفح هيطلب إذن استخدام الميكروفون.', {exact:true});
  await permissionPrompt.waitFor({state:'hidden'});
  await page.evaluate(() => {
    window.micPermission.state = 'prompt';
    window.micPermission.dispatchEvent(new Event('change'));
  });
  await permissionPrompt.waitFor();
  await page.evaluate(() => {
    window.micPermission.state = 'granted';
    window.micPermission.dispatchEvent(new Event('change'));
  });
  await permissionPrompt.waitFor({state:'hidden'});
  await dialog.getByText('بيطلب الإذن كل مرة على آيفون؟', {exact:true}).click();
  await dialog.getByText(/قائمة الصفحة ← إعدادات الموقع/).waitFor();
  await dialog.getByText(/السماح \(Allow\) بيأثر على كل المواقع/).waitFor();
  assert.equal(await page.evaluate(() => window.streams.length),0);
  await page.getByRole('button',{name:'بدء المكالمة'}).click();
  await page.getByRole('status').filter({hasText:'بسمعك…'}).waitFor();
  await page.waitForFunction(() => window.wakeRequests === 1);
  assert.equal(await dialog.getAttribute('dir'),'rtl');
  assert.equal(await dialog.getAttribute('data-reduced-motion'),'true');
  assert.equal(await dialog.evaluate(el=>el.scrollWidth===el.clientWidth),true);
  const controls = dialog.getByRole('group',{name:'أدوات المكالمة'}).getByRole('button');
  assert.equal(await controls.count(),5);
  for (const button of await controls.all()) {
    const box = await button.boundingBox();
    assert.ok(box && box.x>=0 && box.x+box.width<=390 && box.y>=0 && box.y+box.height<=844 && box.width>=44 && box.height>=44);
  }
  const mute = dialog.getByRole('button',{name:'كتم الميكروفون',exact:true});
  await mute.click();
  await dialog.getByRole('button',{name:'سبيكر',exact:true}).click();
  const quiet = dialog.getByRole('button',{name:'وضع خاص',exact:true});
  assert.equal(await quiet.getAttribute('aria-pressed'),'true');
  await dialog.getByText(/مركز التحكم/).waitFor();
  assert.equal(await mute.getAttribute('aria-pressed'),'true');
  assert.deepEqual(await page.evaluate(() => window.streams.map(stream => stream.getAudioTracks()[0].enabled)),[false]);
  await quiet.click();
  await dialog.getByRole('button',{name:'سبيكر',exact:true}).waitFor();
  assert.equal(await page.locator('[class*="outerRing"]').evaluate(el=>getComputedStyle(el).transform),'matrix(1, 0, 0, 1, 0, 0)');
  await page.evaluate(()=>window.forceLock());
  await dialog.waitFor({state:'hidden'});
  await page.waitForFunction(() => window.wakeReleases === 1);
  assert.equal(await page.evaluate(() => window.streams[0].getAudioTracks()[0].readyState),'ended');
  assert.equal(requests.filter(item=>item.url.endsWith('/summary')).length,1);

  fillerMode = true;
  await page.goto(`${origin}/?fillers`);
  await page.getByRole('button',{name:'Open test call'}).click();
  await page.getByRole('button',{name:'Start call'}).click();
  await page.waitForFunction(() => {
    const audio = document.querySelector('audio');
    return window.audioUrls.length === 3 && audio?.volume === .85 && !audio.paused && audio.currentTime > .03;
  });
  assert.equal(await dialog.getAttribute('data-phase'),'thinking');
  assert.deepEqual(requests.filter(item=>item.url.startsWith('/api/voice/filler?')).map(item=>item.url).sort(),
    ['check=primary','idx=0','idx=1','idx=2'].map(part=>`/api/voice/filler?lang=en&gender=female&${part}`));
  await page.waitForFunction(() => {
    const audio = document.querySelector('audio');
    return window.audioUrls.length === 4 && audio?.currentSrc === window.audioUrls[3].url &&
      audio.volume === 1 && !audio.paused && audio.currentTime > .03;
  });
  assert.equal(await dialog.getAttribute('data-phase'),'speaking');
  await page.getByRole('button',{name:'End call'}).last().click();
  await dialog.waitFor({state:'hidden'});
  const cleaned = await page.evaluate(() => window.audioUrls.every(({url})=>window.revokedUrls.includes(url)));
  assert.equal(cleaned,true);
  assert.deepEqual(errors,[]);
  console.log('PASS: Chromium 390px call controls, RTL, granted mic UX, wake-lock wiring, fake-device capture, VAD, WAV/MP3, speech fallback, fillers and teardown.');
} catch (error) {
  console.error(await page?.evaluate(() => ({ UI:document.body.innerText, mediaError:window.mediaError, streams:window.streams?.length })), errors);
  throw error;
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  rmSync(temp, {recursive:true,force:true});
}
