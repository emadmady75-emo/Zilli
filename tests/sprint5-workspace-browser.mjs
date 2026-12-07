import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { demoAccount, fixture } from './supabase-fixture.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = process.env.LOCALAPPDATA?join(process.env.LOCALAPPDATA,'hermes','cache','scratch'):process.env.TMPDIR;
assert.ok(scratch, 'Set TMPDIR to a writable scratch directory');
await mkdir(scratch, { recursive: true });
const sandbox = await mkdtemp(join(scratch, 'mared-sprint5-'));
let backend, server, browser, output = '';
try {
  const jsonPath=join(sandbox,'local-db.json');
  backend = await fixture({jsonPath});
  const socket = createServer();
  socket.listen(0, '127.0.0.1'); await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['--require',join(root,'tests/fixtures/gemini-attachments.cjs'),join(root,'node_modules/next/dist/bin/next'),'start','-H','127.0.0.1','-p',String(port)], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|systemroot|windir|localappdata|userprofile|home|tmp|temp|tmpdir)$/i.test(key))),
      NEXT_TELEMETRY_DISABLED:'1',MARED_APP_URL:origin,MARED_LOCAL_MODE:'0',MARED_LOCAL_ATTACHMENTS:'1',MARED_UPLOADS_DIR:join(sandbox,'uploads'),
      NEXT_PUBLIC_SUPABASE_URL:backend.url,NEXT_PUBLIC_SUPABASE_ANON_KEY:backend.apiKey,GEMINI_API_KEY:'synthetic',GEMINI_MODEL:'gemini-2.5-flash',GEMINI_FALLBACK_MODEL:'gemini-3.1-flash-lite',GROQ_API_KEY:'',OPENROUTER_API_KEY:'',AI_FALLBACK_ORDER:'gemini',MEMORY_AI_PROVIDER:'off',AI_GOOGLE_SEARCH:'off' },
  });
  server.stdout.on('data', chunk => { output += chunk; });
  server.stderr.on('data', chunk => { output += chunk; });
  let live = false;
  for (let attempt = 0; attempt < 50 && server.exitCode === null; attempt++) {
    try { if ((await fetch(`${origin}/login`, { signal: AbortSignal.timeout(10_000) })).ok) { live = true; break; } } catch {}
    await sleep(250);
  }
  assert.ok(live, output);
  browser = await chromium.launch({ channel: process.env.MARED_BROWSER_CHANNEL || 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(12000);
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true });
  await page.goto(`${origin}/login`);
  await page.context().addCookies([{ name: 'mared_language', value: 'en', url: origin }]);
  await page.reload();
  await page.locator('[name=email]').fill(demoAccount.email);
  await page.locator('[name=password]').fill(demoAccount.password);
  await page.locator('.auth-card form.fields button[type=submit]').click();
  await page.waitForURL(`${origin}/onboarding`);
  await page.locator('[name=nickname]').fill('Browser QA');
  await button('Continue').click();
  const input = page.locator('[name=companionName]');
  const stage = page.locator('.stage h1');
  const gender = name => button(name, page.getByRole('group', { name: 'Your shadow' }));
  assert.equal(await input.inputValue(), 'Adam');
  await gender('Female').click();
  assert.equal(await input.inputValue(), 'Nour');
  await gender('Male').click();
  await input.selectText();
  await page.keyboard.insertText('Adam');
  await gender('Female').click();
  assert.equal(await input.inputValue(), 'Adam', 'first edit with unchanged visible value must claim the default as custom');
  assert.equal(await input.getAttribute('dir'), 'auto');
  await page.getByLabel('Name your shadow', { exact: true }).waitFor();
  await input.fill('رَفيق Star');
  await button('Halo').click();
  assert.equal(await stage.textContent(), 'رَفيق Star');
  await button('Switch to Arabic').click();
  await page.getByLabel('سمّي ظلّك', { exact: true }).waitFor();
  assert.equal(await input.inputValue(), 'رَفيق Star');
  await button('التبديل إلى الإنجليزية').click();
  await button('Continue').click();
  await button('Skip for now').click();
  await page.waitForURL(`${origin}/`);
  await page.getByText('Synthetic greeting for Orbit QA testing.',{exact:true}).waitFor();
  await button('Settings').click();
  const drawer = page.getByRole('dialog', { name: 'Settings' });
  await drawer.getByLabel('Name your shadow').fill('Orbit QA');
  await button('Male', drawer.getByRole('group', { name: 'Your shadow' })).click();
  await button('Echo', drawer).click();
  assert.equal(await stage.textContent(), 'Orbit QA');
  await button('Save changes', drawer).click();
  await drawer.getByText('Changes saved.', { exact: true }).waitFor();
  await page.reload();
  await stage.getByText('Orbit QA', { exact: true }).waitFor();
  await button('Settings').click();
  await page.getByRole('dialog',{name:'Settings',exact:true}).getByRole('button',{name:'Memory Mirror',exact:true}).click();
  await page.getByRole('dialog',{name:'How Orbit QA Sees Me'}).waitFor();await page.keyboard.press('Escape');
  const png=await page.evaluate(()=>{
    const canvas=document.createElement('canvas');canvas.width=420;canvas.height=230;
    const ctx=canvas.getContext('2d');ctx.fillStyle='#171827';ctx.fillRect(0,0,420,230);
    ctx.fillStyle='#292642';ctx.fillRect(0,0,420,43);ctx.fillStyle='#e5e2f7';ctx.font='bold 17px Arial';ctx.fillText('Zilli  /  Synthetic screenshot',20,28);
    ctx.fillStyle='#ffb0b9';ctx.font='bold 18px Arial';ctx.fillText('Example error: view did not load',20,100);
    ctx.fillStyle='#b4afca';ctx.font='15px Arial';ctx.fillText('Fixture image. No real service or data.',20,133);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  const inputBar=page.locator('#message');await inputBar.focus();
  await inputBar.evaluate((target,base64)=>{
    const data=new DataTransfer();data.items.add(new File([Uint8Array.from(atob(base64),x=>x.charCodeAt(0))],'screenshot.png',{type:'image/png'}));
    target.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
  },png);
  assert.equal(await inputBar.inputValue(),'');
  const send=()=>button('Send').click();
  assert.ok(await button('Send').isEnabled());await send();
  await page.getByText(/Gemini is needed for images and PDFs/).waitFor();
  const image=page.getByRole('button',{name:'Enlarge image: screenshot.png'});await image.waitFor();
  await image.locator('img').evaluate(img=>img.decode());
  await image.click();await page.getByRole('dialog',{name:'screenshot.png'}).waitFor();await page.keyboard.press('Escape');
  await button('Try again').click();
  await page.getByText('Orbit QA · Thinking…',{exact:true}).waitFor();
  await page.getByText('Synthetic screenshot action: check the visible error first.',{exact:true}).waitFor();
  const load=async()=>JSON.parse(await readFile(jsonPath,'utf8')).tables['public.messages'];
  const pictureRows=(await load()).filter(m=>m.attachments.some(a=>a.name==='screenshot.png'));assert.equal(pictureRows.length,1);
  assert.equal(pictureRows[0].content,'');const picture=pictureRows[0].attachments[0];
  assert.deepEqual(await readFile(join(sandbox,'uploads',picture.storagePath)),Buffer.from(png,'base64'));
  assert.equal((await page.request.get(origin+picture.url)).status(),200);
  const anon=await browser.newContext();assert.equal((await anon.request.get(origin+picture.url)).status(),401);await anon.close();
  const conversation=page.locator('.conversation');
  await conversation.evaluate(target=>{
    const data=new DataTransfer();data.items.add(new File(['Use only synthetic notes'],'note.txt',{type:'text/plain'}));
    data.items.add(new File(['{"fixture":true}'],'config.json',{type:'application/json'}));
    for(const name of ['dragenter','dragover','drop'])target.dispatchEvent(new DragEvent(name,{bubbles:true,cancelable:true,dataTransfer:data}));
  });
  await send();await page.getByText('Synthetic text and JSON understood.',{exact:true}).waitFor();
  const chooser=page.waitForEvent('filechooser');await button('Attach an image or file').click();
  await (await chooser).setFiles({name:'terms.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.4\n% synthetic fixture\n%%EOF\n')});
  await send();await page.getByText('Synthetic PDF action: review the payment terms.',{exact:true}).waitFor();
  assert.equal(await page.getByRole('link',{name:/terms\.pdf/}).count(),1);
  assert.equal((await load()).filter(m=>m.attachments.length).length,3);
  assert.ok(!(await readFile(jsonPath,'utf8')).includes(png));
  await mkdir(join(root,'test-results/zilli'),{recursive:true});
  await page.screenshot({path:join(root,'test-results/zilli/sprint5-attachments.png'),fullPage:true});
  console.log('PASS: custom onboarding and settings name, Gemini mock vision and retry, PNG paste/lightbox, TXT/JSON drop, PDF picker, owner-only file serving, no binaries in snapshot.');
} catch (error) {
  console.error(output);
  throw error;
} finally {
  await browser?.close();
  if (server && server.exitCode === null) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
    else server.kill('SIGTERM');
    if (server.exitCode === null) await once(server, 'exit');
  }
  await backend?.close();
  await rm(sandbox, { recursive: true, force: true, maxRetries: 3 });
}
