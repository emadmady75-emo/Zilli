import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { demoAccount, fixture } from './supabase-fixture.mjs';

const markdown = [
  '## Steps', '', '**Important**: `npm test`', '', 'اختبر التنسيق.', '', '- [x] Check', '- [ ] Follow up', '',
  '| Stage | Result |', '| --- | --- |', '| Local | Pass |', '',
  '```js', 'console.log("synthetic");', '```', '',
  '[Read the docs](https://example.test/docs) [Not a link](mailto:blocked@example.test)', '',
  '[Unsafe scheme](javascript:void) [Protocol-relative](//example.test) [Local path](/api/chat)', '',
  '![Picture withheld](https://markdown-tracker.invalid/image.png)', '',
  '<img src="https://markdown-tracker.invalid/raw.png" alt="Raw HTML">',
].join('\n');
const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'hermes', 'cache', 'scratch') : process.env.TMPDIR;
assert.ok(scratch, 'Set TMPDIR to a writable scratch directory');
await mkdir(scratch, { recursive: true });
const sandbox = await mkdtemp(join(scratch, 'mared-sprint6-'));
let backend, server, browser, output = '';
try {
  // Compile the real application in its own Next directory, without copying .env or data.
  for (const entry of ['src', 'public', 'package.json', 'package-lock.json', 'next.config.mjs', 'postcss.config.mjs', 'tsconfig.json']) {
    await cp(join(root, entry), join(sandbox, entry), { recursive: true });
  }
  // A Windows junction across drives breaks webpack's entry resolution.
  await cp(join(root, 'node_modules'), join(sandbox, 'node_modules'), { recursive: true });
  const fonts = join(sandbox, 'fonts.cjs');
  await writeFile(fonts, 'module.exports = new Proxy({}, { get: (_, url) => `@font-face { font-family: "${new URL(url).searchParams.get("family").split(":")[0].replaceAll("+", " ")}"; src: local("Arial"); }` });');
  backend = await fixture();
  await backend.db.exec("select public.complete_onboarding('QA','Zilli','male','mared_classic','#6366F1','en','dark',null)");
  await backend.db.query("insert into public.messages(id,role,content,created_at) values($1,'assistant',$2,'2026-05-18T21:00:01Z'),($3,'user',$4,'2026-05-18T21:00:00Z')",[
    '61000000-0000-4000-8000-000000000001', markdown,
    '61000000-0000-4000-8000-000000000002', 'Keep **this literal**.\nSecond line.',
  ]);
  await backend.db.exec(`insert into public.messages(id,role,content,created_at)
    select ('61100000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'assistant','Synthetic history '||n,
      '2026-05-18T20:00:00Z'::timestamptz + n * interval '1 second' from generate_series(1,42) g(n)`);
  const owner='20000000-0000-4000-8000-000000000001';
  const attachmentId='61000000-0000-4000-8000-000000000099';
  const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRgAAAABJRU5ErkJggg==','base64');
  const storagePath=`${owner}/${attachmentId}.png`;
  const uploads=join(sandbox,'synthetic-uploads');
  await mkdir(join(uploads,owner),{recursive:true});
  await writeFile(join(uploads,owner,`${attachmentId}.png`),bytes);
  await backend.db.query("update public.messages set attachments=$1::jsonb where id='61000000-0000-4000-8000-000000000002'",[JSON.stringify([
    {id:attachmentId,name:'fixture.png',mimeType:'image/png',size:bytes.length,storagePath,url:`/api/uploads/${storagePath}`},
  ])]);
  const fakeGemini=join(sandbox,'visual-fixture.cjs');
  await writeFile(fakeGemini,`const native=globalThis.fetch;
    globalThis.fetch=(input,init)=>{
      const url=new URL(input instanceof Request?input.url:input);
      if(url.hostname!=='generativelanguage.googleapis.com')return native(input,init);
      const data=JSON.parse(init.body);
      if(!JSON.stringify(data).includes('inlineData'))throw Error('Expected a visual pin request');
      const text=JSON.stringify({title:'Garden plan',summary:'The diagram shows two raised garden beds.'});
      return Promise.resolve(new Response('data: '+JSON.stringify({candidates:[{content:{parts:[{text}]},finishReason:'STOP'}]})+'\\n\\n',{headers:{'content-type':'text/event-stream'}}));
    };`);
  const socket = createServer();
  socket.listen(0, '127.0.0.1'); await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [join(sandbox, 'node_modules/next/dist/bin/next'), 'dev', '--webpack', '-H', '127.0.0.1', '-p', String(port)], {
    cwd: sandbox, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|systemroot|windir|localappdata|userprofile|home|tmp|temp|tmpdir)$/i.test(key))),
      NEXT_TELEMETRY_DISABLED: '1', NEXT_FONT_GOOGLE_MOCKED_RESPONSES: fonts, MARED_APP_URL: origin,
      NEXT_PUBLIC_SUPABASE_URL: backend.url, NEXT_PUBLIC_SUPABASE_ANON_KEY: backend.apiKey,
      SUPABASE_SERVICE_ROLE_KEY:backend.serviceKey, MARED_LOCAL_ATTACHMENTS:'1', MARED_UPLOADS_DIR:uploads,
      NODE_OPTIONS:`--require "${fakeGemini.replaceAll('\\','/')}"`, GEMINI_API_KEY:'synthetic-test-key',
      MEMORY_AI_PROVIDER: 'off', AI_GOOGLE_SEARCH: 'off',
    },
  });
  server.stdout.on('data', chunk => { output += chunk; });
  server.stderr.on('data', chunk => { output += chunk; });
  let ready = false;
  for (let attempt = 0; attempt < 40 && server.exitCode === null; attempt++) {
    let response;
    try { response = await fetch(`${origin}/login`, { signal: AbortSignal.timeout(30_000) }); } catch {}
    if (response) { assert.ok(response.ok, `Login returned ${response.status}`); ready = true; break; }
    await sleep(300);
  }
  assert.ok(ready, 'Next dev did not become ready');
  browser = await chromium.launch({ channel: process.env.MARED_BROWSER_CHANNEL || 'chrome', headless: true });
  const errors = [], outbound = [];
  async function logIn(options) {
    const page = await browser.newPage(options);
    page.setDefaultTimeout(15_000);
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error' && !(message.location().url === `${origin}/api/chat` && message.text().includes('400'))) errors.push(message.text());
    });
    await page.route('**/*', route => {
      const url = route.request().url();
      if (url.startsWith(`${origin}/`)) return route.continue();
      outbound.push(url);
      return route.abort();
    });
    await page.context().addCookies([{ name: 'mared_language', value: 'en', url: origin }]);
    await page.goto(`${origin}/login`);
    await page.locator('[name=email]').fill(demoAccount.email);
    await page.locator('[name=password]').fill(demoAccount.password);
    await page.locator('.auth-card form.fields button[type=submit]').click();
    await page.waitForURL(`${origin}/`,{timeout:45_000});
    await page.locator('.timeline article.assistant[data-message-id]').first().waitFor();
    return page;
  }
  const page = await logIn({ viewport: { width: 1280, height: 900 } });
  const assistant = page.locator('article[data-message-id="61000000-0000-4000-8000-000000000001"]');
  const user = page.locator('article[data-message-id="61000000-0000-4000-8000-000000000002"]');
  assert.equal(await assistant.getByRole('heading', { name: 'Steps' }).count(), 1, 'assistant message should render a Markdown heading');
  assert.equal(await assistant.locator('strong').textContent(), 'Important');
  assert.equal(await assistant.getByText('اختبر التنسيق.', { exact: true }).evaluate(el => getComputedStyle(el).direction), 'rtl');
  assert.equal(await assistant.locator('pre code').textContent(), 'console.log("synthetic");\n');
  assert.equal(await assistant.getByRole('table').count(), 1);
  assert.equal(await assistant.getByRole('checkbox', { name: '' }).count(), 2);
  assert.ok(await assistant.getByRole('checkbox').first().isChecked());
  assert.ok(await assistant.getByRole('checkbox').first().isDisabled());
  const link = assistant.getByRole('link', { name: 'Read the docs' });
  assert.equal(await link.getAttribute('href'), 'https://example.test/docs');
  assert.equal(await link.getAttribute('target'), '_blank');
  assert.match(await link.getAttribute('rel'), /\bnoopener\b/);
  assert.match(await link.getAttribute('rel'), /\bnoreferrer\b/);
  assert.equal(await assistant.getByRole('link').count(), 1, 'disallowed URLs must not become links');
  assert.equal(await assistant.locator('img').count(), 0, 'neither Markdown nor raw HTML may load images');
  assert.equal(await user.locator('p').textContent(), 'Keep **this literal**.\nSecond line.');
  await user.getByRole('button',{name:'Pin to Memory: fixture.png'}).click();
  await user.getByRole('button',{name:'Pinned: fixture.png'}).waitFor();
  await page.reload();
  await user.getByRole('button',{name:'Pinned: fixture.png'}).waitFor();
  await page.getByRole('button',{name:/open visual memories/i}).click();
  const mirror=page.getByRole('dialog');
  await mirror.getByText('Garden plan',{exact:true}).waitFor();
  assert.equal(await mirror.getByText('The diagram shows two raised garden beds.').count(),1);
  const preview=mirror.getByRole('button',{name:'Enlarge image: fixture.png'}).locator('img');
  await preview.waitFor();
  assert.equal(await preview.getAttribute('src'),`/api/uploads/${storagePath}`);
  await mirror.getByRole('button',{name:'Unpin',exact:true}).click();
  await mirror.getByText('Garden plan',{exact:true}).waitFor({state:'detached',timeout:35_000});
  assert.deepEqual((await backend.db.query('select public.list_visual_memories() as pins')).rows,[{pins:[]}]);
  await mirror.getByRole('button',{name:'Close',exact:true}).click();
  await user.getByRole('button',{name:'Pin to Memory: fixture.png'}).waitFor();

  const input = page.locator('#message');
  const timeline = page.locator('.timeline');
  const bottomGap = () => timeline.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
  assert.ok(await bottomGap() <= 2, 'history is initially pinned to the newest message');
  const measure = locator => locator.evaluate(el => ({ height: el.clientHeight, scroll: el.scrollHeight,
    line: parseFloat(getComputedStyle(el).lineHeight) }));
  const lines = count => Array.from({ length: count }, (_, i) => `line ${i + 1}`).join('\n');
  assert.equal(await input.evaluate(el => el.tagName), 'TEXTAREA', 'composer must be a multiline control');
  const one = await measure(input);
  await input.fill('اختبار\n');
  assert.equal(await input.evaluate(el => getComputedStyle(el).direction), 'rtl');
  assert.ok((await measure(input)).height > one.height, 'a trailing newline should expand the composer');
  await input.fill(lines(6));
  const six = await measure(input);
  assert.ok(Math.abs(six.height - one.height - 5 * six.line) <= 4, 'composer must grow by five lines');
  assert.ok(six.scroll - six.height <= 2, 'six lines should fit');
  await input.fill(lines(9));
  const nine = await measure(input);
  assert.equal(nine.height, six.height, 'composer must stop growing at six lines');
  assert.ok(nine.scroll - nine.height >= 2 * nine.line, 'extra lines should scroll');
  await input.fill('');
  assert.equal((await measure(input)).height, one.height, 'composer should shrink after clearing');

  const frame = (type, data) => `data: ${JSON.stringify({ type, data })}\n\n`;
  const turn = (response, text, messageId, content) => frame('user', {
    id: messageId, role: 'user', content, created_at: '2026-05-18T21:00:01.5Z', mood_tag: null, attachments: [],
  }) + frame('delta', { text }) + frame('done', {
    id: response, role: 'assistant', content: text, created_at: '2026-05-18T21:00:02Z', mood_tag: 'anchor', attachments: [],
  });
  const requests = [];
  const desktopReply = '61000000-0000-4000-8000-000000000003';
  const desktopText = '## Live steps\n\n' + 'One step at a time.\n'.repeat(28) + '\n**Finished.**';
  await page.route('**/api/chat', route => {
    const request = route.request().postDataJSON();
    requests.push(request);
    return route.fulfill({ contentType: 'text/event-stream', body: turn(desktopReply, desktopText, request.messageId, request.content) });
  });
  await input.fill('first');
  await input.press('Shift+Enter');
  await page.keyboard.insertText('second');
  assert.equal(await input.inputValue(), 'first\nsecond');
  assert.ok(await input.evaluate(el => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }))));
  assert.equal(requests.length, 0, 'Shift+Enter and composing Enter may not submit');
  await input.press('Enter');
  const live = page.locator('.live-reply');
  await live.waitFor();
  await live.getByRole('heading', { name: 'Live steps' }).waitFor({ timeout: 2500 });
  assert.ok(await bottomGap() <= 2, 'streaming Markdown must keep the newest text in view');
  await timeline.evaluate(el => { el.scrollTop = 40; });
  await live.locator('p').filter({ hasText: /One step at a time/ }).waitFor();
  const final = page.locator(`article[data-message-id="${desktopReply}"]`);
  await final.locator('strong').waitFor();
  assert.equal(await final.locator('strong').textContent(), 'Finished.');
  assert.equal(await timeline.evaluate(el => el.scrollTop), 40, 'streaming and final render must not move a reader in history');
  assert.deepEqual(requests.map(request => request.content), ['first\nsecond']);
  assert.equal(await input.inputValue(), '', 'accepted messages must clear the draft');
  await page.close();

  const mobile = await logIn({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
  const phoneInput = mobile.locator('#message');
  const phoneTimeline = mobile.locator('.timeline');
  await phoneInput.focus();
  await phoneInput.fill(lines(6));
  await mobile.waitForFunction(() => {
    const el = document.querySelector('.timeline');
    return el.scrollHeight - el.clientHeight - el.scrollTop <= 2;
  }, undefined, { timeout: 8000 });
  await phoneInput.fill('');
  await phoneTimeline.evaluate(el => { el.scrollTop = 0; });
  const older = mobile.getByRole('button', { name: 'Load older messages', exact: true });
  const anchor = mobile.getByText('Synthetic history 10', { exact: true });
  await older.focus();
  const anchorTop = (await anchor.boundingBox()).y;
  await older.press('Enter');
  await mobile.getByText('Synthetic history 1', { exact: true }).waitFor({ state: 'attached' });
  assert.ok(Math.abs((await anchor.boundingBox()).y - anchorTop) <= 2, 'prepending older messages must preserve the visible anchor');
  const sent = [];
  const mobileReply = '61000000-0000-4000-8000-000000000004';
  const mobileText = 'mobile\nnewline';
  await mobile.route('**/api/chat', route => {
    const body = route.request().postData();
    const messageId = body.match(/name="messageId"\r?\n\r?\n([\da-f-]+)/i)?.[1];
    sent.push({ body, messageId, contentType: route.request().headers()['content-type'] });
    if (sent.length === 1) return route.fulfill({ json: { code: 'vision_unavailable' }, status: 400 });
    return route.fulfill({ contentType: 'text/event-stream', body: turn(mobileReply, 'Mobile reply.', messageId, mobileText) });
  });
  await phoneInput.fill('mobile');
  await phoneInput.press('Enter');
  await mobile.keyboard.insertText('newline');
  assert.equal(await phoneInput.inputValue(), mobileText);
  assert.deepEqual(sent, [], 'mobile Enter may not submit');
  await phoneInput.evaluate(target => {
    const files = new DataTransfer();
    files.items.add(new File(['synthetic fixture'], 'pasted.png', { type: 'image/png' }));
    target.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: files }));
  });
  await mobile.locator('.conversation').evaluate(target => {
    const files = new DataTransfer();
    files.items.add(new File(['synthetic fixture'], 'dropped.txt', { type: 'text/plain' }));
    target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: files }));
  });
  assert.equal(await mobile.locator('.attachment-strip .attachment-pill').count(), 2);
  await mobile.getByRole('button', { name: 'Send', exact: true }).tap();
  await mobile.getByText(/Gemini is needed for images and PDFs/).waitFor();
  assert.equal(await phoneInput.inputValue(), mobileText, 'a rejected attempt must keep the draft');
  await mobile.getByRole('button', { name: 'Try again', exact: true }).tap();
  await mobile.locator(`article[data-message-id="${mobileReply}"]`).waitFor();
  assert.equal(sent.length, 2);
  assert.match(sent[0].messageId, /^[\da-f-]{36}$/i);
  assert.equal(sent[1].messageId, sent[0].messageId, 'retry must reuse the idempotency ID');
  for (const request of sent) {
    assert.match(request.contentType, /^multipart\/form-data;/);
    assert.match(request.body, /mobile\r?\nnewline/);
    assert.match(request.body, /filename="pasted\.png"/);
    assert.match(request.body, /filename="dropped\.txt"/);
  }
  assert.equal(await phoneInput.inputValue(), '');
  assert.equal(await mobile.locator('.attachment-strip .attachment-pill').count(), 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(outbound, []);
  console.log('PASS: secure Markdown and scroll anchoring, 1–6 line composer, desktop/mobile Enter, and multipart draft retry with pasted/dropped files.');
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
