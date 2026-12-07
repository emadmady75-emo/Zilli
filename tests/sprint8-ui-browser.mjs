import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { demoAccount, fixture } from './supabase-fixture.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'hermes', 'cache', 'scratch') : process.env.TMPDIR;
const original = '81000000-0000-4000-8000-000000000001';
const latest = '81000000-0000-4000-8000-000000000020';
const originalText = 'The original message about the garden.';
const bubble = (page, id) => page.locator(`article[data-message-id="${id}"]`);
let sandbox, backend, server, browser, origin, output = '';

before(async () => {
  assert.ok(scratch, 'Set TMPDIR to a writable scratch directory');
  await mkdir(scratch, { recursive: true });
  sandbox = await mkdtemp(join(scratch, 'mared-sprint8-ui-'));
  // Compile the actual UI without real environment files or data; isolate Next output from other work.
  for (const entry of ['src', 'public', 'package.json', 'next.config.mjs', 'postcss.config.mjs', 'tsconfig.json', 'node_modules']) {
    await cp(join(root, entry), join(sandbox, entry), { recursive: true });
  }
  const fonts = join(sandbox, 'fonts.cjs');
  await writeFile(fonts, 'module.exports = new Proxy({}, { get: (_, url) => `@font-face { font-family: "${new URL(url).searchParams.get("family").split(":")[0].replaceAll("+", " ")}"; src: local("Arial"); }` });');
  backend = await fixture();
  await backend.db.exec("select public.complete_onboarding('QA','Zilli','male','mared_classic','#6366F1','en','dark',null)");
  await backend.db.query("insert into public.messages(id,role,content,created_at) values($1,'assistant',$2,'2026-05-18T20:00:00Z'),($3,'user','Latest synthetic message.','2026-05-18T20:00:30Z')", [original, originalText, latest]);
  await backend.db.exec(`insert into public.messages(id,role,content,created_at)
    select ('81100000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'assistant','Synthetic history '||n,
      '2026-05-18T20:00:00Z'::timestamptz + n * interval '1 second' from generate_series(1,15) g(n)`);
  const socket = createServer();
  socket.listen(0, '127.0.0.1'); await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  origin = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [join(sandbox, 'node_modules/next/dist/bin/next'), 'dev', '--webpack', '-H', '127.0.0.1', '-p', String(port)], {
    cwd: sandbox, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|systemroot|windir|localappdata|userprofile|home|tmp|temp|tmpdir)$/i.test(key))),
      NEXT_TELEMETRY_DISABLED: '1', NEXT_FONT_GOOGLE_MOCKED_RESPONSES: fonts, MARED_APP_URL: origin,
      NEXT_PUBLIC_SUPABASE_URL: backend.url, NEXT_PUBLIC_SUPABASE_ANON_KEY: backend.apiKey,
      SUPABASE_SERVICE_ROLE_KEY: backend.serviceKey, MEMORY_AI_PROVIDER: 'off', AI_GOOGLE_SEARCH: 'off',
    },
  });
  server.stdout.on('data', chunk => { output += chunk; });
  server.stderr.on('data', chunk => { output += chunk; });
  for (let attempt = 0; attempt < 50 && server.exitCode === null; attempt++) {
    const response = await fetch(`${origin}/login`, { signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (response) { assert.ok(response.ok, `Login returned ${response.status}\n${output}`); break; }
    await sleep(300);
  }
  browser = await chromium.launch({ channel: process.env.MARED_BROWSER_CHANNEL || 'chrome', headless: true });
});

after(async () => {
  await browser?.close();
  if (server && server.exitCode === null) {
    const exited = once(server, 'exit');
    server.kill();
    await exited;
  }
  await backend?.close();
  if (sandbox) await rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function login(options) {
  const page = await browser.newPage(options);
  page.setDefaultTimeout(6_000);
  await page.route('**/*', route => route.request().url().startsWith(`${origin}/`) ? route.continue() : route.abort());
  await page.context().addCookies([{ name: 'mared_language', value: 'en', url: origin }]);
  await page.goto(`${origin}/login`);
  await page.locator('[name=email]').fill(demoAccount.email);
  await page.locator('[name=password]').fill(demoAccount.password);
  await page.locator('.auth-card form.fields button[type=submit]').click();
  await page.waitForURL(`${origin}/`, { timeout: 40_000 });
  await bubble(page, latest).waitFor({ timeout: 30_000 });
  return page;
}

test('keyboard reaction picker sends the exact emoji and the badge clears it', async () => {
  const page = await login({ viewport: { width: 1280, height: 850 } });
  try {
    const patches = [];
    await page.route(`**/api/messages/${latest}/reaction`, async route => {
      assert.equal(route.request().method(), 'PATCH');
      const { reaction } = route.request().postDataJSON();
      patches.push(reaction);
      await route.fulfill({ json: { id: latest, user_reaction: reaction } });
    });
    const message = bubble(page, latest);
    const trigger = message.getByRole('button', { name: 'React to message' });
    await trigger.focus();
    await page.keyboard.press('Enter');
    await page.getByRole('group', { name: 'Choose a reaction' }).waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
    assert.ok(await trigger.evaluate(button => button === document.activeElement));
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Laugh' }).click();
    const badge = message.getByRole('button', { name: 'Remove your reaction: Laugh' });
    await badge.waitFor();
    assert.equal(await badge.innerText(), '😂');
    await badge.click();
    await badge.waitFor({ state: 'detached' });
    assert.deepEqual(patches, ['😂', null]);
  } finally { await page.close(); }
});

test('touch picker fits its scrollport and a failed PATCH leaves the confirmed emoji intact', async () => {
  const page = await login({ viewport: { width: 320, height: 750 }, isMobile: true, hasTouch: true });
  try {
    let count = 0;
    await page.route(`**/api/messages/${latest}/reaction`, async route => {
      count++;
      const { reaction } = route.request().postDataJSON();
      await route.fulfill(count === 2 ? { status: 503, json: { code: 'storage_failed' } } : { json: { id: latest, user_reaction: reaction } });
    });
    const message = bubble(page, latest);
    const trigger = message.getByRole('button', { name: 'React to message' });
    await trigger.tap();
    const group = page.getByRole('group', { name: 'Choose a reaction' });
    assert.equal(await group.getByRole('button').count(), 7);
    assert.ok(await group.evaluate(el => {
      const a = el.getBoundingClientRect(), b = el.closest('.timeline').getBoundingClientRect();
      return a.left >= b.left && a.right <= b.right && ![...el.querySelectorAll('button')].some(button => button.getBoundingClientRect().width < 32);
    }));
    await group.getByRole('button', { name: 'Heart' }).tap();
    const badge = message.getByRole('button', { name: 'Remove your reaction: Heart' });
    await badge.waitFor();
    await badge.tap();
    await page.getByRole('status').getByText('Couldn’t save your reaction. Try again.', { exact: true }).waitFor();
    assert.ok(await badge.isVisible());
  } finally { await page.close(); }
});

function stream(...events) {
  return { contentType: 'text/event-stream', body: events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') };
}
const turn = (id, role, content, extra = {}) => ({ id, role, content, created_at: new Date().toISOString(), mood_tag: 'copilot', ...extra });

test('a failed send retains the reply draft; a saved turn retries via its canonical ID', async () => {
  const page = await login({ viewport: { width: 1280, height: 850 }, reducedMotion: 'reduce' });
  try {
    const posted = [];
    await page.route('**/api/chat', async route => {
      const body = route.request().postDataJSON();
      posted.push(body);
      if (posted.length === 1) return route.fulfill({ status: 503, json: { code: 'storage_failed' } });
      if (posted.length === 2) return route.fulfill(stream(
        { type: 'user', data: turn(body.messageId, 'user', body.content, { reply_to_message_id: original, reply_to_preview: 'Canonical garden snippet.' }) },
        { type: 'reaction', data: { id: body.messageId, companion_reaction: '🔥' } },
        { type: 'error', data: { code: 'stream_failed' } },
      ));
      return route.fulfill(stream({ type: 'done', data: turn(crypto.randomUUID(), 'assistant', 'Saved quote answered.') }));
    });
    const source = bubble(page, original);
    const preview = page.locator('.compose').getByRole('status').getByText('Replying to Zilli', { exact: true });
    await source.getByRole('button', { name: 'Reply to message' }).focus();
    await page.keyboard.press('Enter');
    await preview.waitFor();
    await page.locator('.compose').getByText(originalText, { exact: true }).waitFor();
    const composer = page.locator('#message');
    assert.ok(await composer.evaluate(el => document.activeElement === el));
    await page.getByRole('button', { name: 'Cancel reply' }).click();
    await preview.waitFor({ state: 'detached' });
    await source.getByRole('button', { name: 'Reply to message' }).focus();
    await page.keyboard.press('Enter');
    await composer.fill('Let’s do this.');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    const retry = page.getByRole('button', { name: 'Try again', exact: true });
    await retry.waitFor();
    assert.ok(await preview.isVisible());
    assert.equal(await composer.inputValue(), 'Let’s do this.');
    await retry.click();
    await preview.waitFor({ state: 'detached' });
    const message = bubble(page, posted[0].messageId);
    const quote = message.getByRole('button', { name: 'Jump to quoted message: Zilli' });
    assert.equal(await quote.innerText().then(text => text.trim()), 'Zilli\nCanonical garden snippet.');
    await message.getByRole('img', { name: 'Zilli reacted: Fire' }).waitFor();
    await page.route(`**/api/messages/${posted[0].messageId}/reaction`, route => route.fulfill({ json: { id: posted[0].messageId, user_reaction: '👍' } }));
    await message.getByRole('button', { name: 'React to message' }).click();
    await page.getByRole('button', { name: 'Thumbs up' }).click();
    await message.getByRole('button', { name: 'Remove your reaction: Thumbs up' }).waitFor();
    assert.ok(await message.getByRole('img', { name: 'Zilli reacted: Fire' }).isVisible());
    await quote.click();
    assert.equal(await source.getAttribute('data-quote-highlight'), 'true');
    assert.ok(await source.evaluate(el => {
      const a = el.getBoundingClientRect(), b = el.closest('.timeline').getBoundingClientRect();
      return a.top >= b.top && a.bottom <= b.bottom;
    }));
    await retry.click();
    await page.getByText('Saved quote answered.', { exact: true }).waitFor();
    assert.equal(posted.length, 3);
    assert.equal(posted[0].replyToMessageId, original);
    assert.deepEqual({ ...posted[1], clientIsoTime: '' }, { ...posted[0], clientIsoTime: '' });
    assert.equal(posted[2].mode, 'retry');
    assert.equal(posted[2].retryMessageId, posted[0].messageId);
    assert.equal('replyToMessageId' in posted[2], false);
  } finally { await page.close(); }
});

test('a quoted reply with a file sends the quote ID as a multipart text field', async () => {
  const page = await login({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    let submitted;
    await page.route('**/api/chat', async route => {
      const req = route.request();
      const form = await new Response(req.postDataBuffer(), { headers: { 'content-type': req.headers()['content-type'] } }).formData();
      submitted = { id: form.get('replyToMessageId'), file: form.get('files').name };
      return route.fulfill(stream(
        { type: 'user', data: turn(form.get('messageId'), 'user', 'Uploaded with a quote.', { reply_to_message_id: null, reply_to_preview: 'Saved snippet of an unavailable message.' }) },
        { type: 'done', data: turn(crypto.randomUUID(), 'assistant', 'File received.') },
      ));
    });
    await bubble(page, latest).getByRole('button', { name: 'Reply to message' }).tap();
    await page.locator('#message').fill('See the attached note.');
    await page.locator('input[type=file]').setInputFiles({ name: 'fixture.txt', mimeType: 'text/plain', buffer: Buffer.from('Synthetic file') });
    await page.getByRole('button', { name: 'Send', exact: true }).tap();
    await page.getByText('Saved snippet of an unavailable message.', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: /^Jump to quoted message/ }).count(), 0);
    assert.deepEqual(submitted, { id: latest, file: 'fixture.txt' });
  } finally { await page.close(); }
});

test('locking and erasing discard the quote draft and a late reaction receipt', async () => {
  const page = await login({ viewport: { width: 1280, height: 850 } });
  const pin = '2468';
  let delayed;
  try {
    const lock = page.getByRole('button', { name: 'Lock screen' });
    await lock.click();
    const drawer = page.locator('dialog.drawer');
    await drawer.locator('[name=next]').fill(pin);
    await drawer.getByRole('button', { name: 'Set PIN', exact: true }).click();
    await drawer.getByText('Your lock settings were updated.', { exact: true }).waitFor();
    await drawer.getByRole('button', { name: 'Close', exact: true }).click();
    const message = bubble(page, latest);
    async function stagePendingReaction() {
      await message.getByRole('button', { name: 'Reply to message' }).click();
      await page.getByRole('button', { name: 'Cancel reply' }).waitFor();
      const captured = Promise.withResolvers(), release = Promise.withResolvers();
      delayed = release;
      await page.route(`**/api/messages/${latest}/reaction`, async route => {
        captured.resolve();
        await release.promise;
        await route.fulfill({ json: { id: latest, user_reaction: '🌹' } }).catch(() => {}); // browser may already have aborted the request
      }, { times: 1 });
      await message.getByRole('button', { name: 'React to message' }).click();
      await page.getByRole('button', { name: 'Rose' }).click();
      await captured.promise;
    }
    await stagePendingReaction();
    await lock.click();
    await page.getByRole('heading', { name: 'Your space is locked' }).waitFor();
    delayed.resolve();
    await page.locator('#unlock-pin').fill(pin);
    await page.getByRole('button', { name: 'Unlock space', exact: true }).click();
    await message.waitFor();
    assert.equal(await page.getByRole('button', { name: 'Cancel reply' }).count(), 0);
    assert.equal(await message.getByRole('button', { name: 'Remove your reaction: Rose' }).count(), 0);

    await stagePendingReaction();
    await page.route('**/api/chat', route => route.fulfill(stream({ type: 'done', data: turn(crypto.randomUUID(), 'assistant', 'A fresh conversation.') })));
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const wipe = 'Erase everything between us';
    await drawer.getByRole('button', { name: wipe, exact: true }).click();
    await page.getByRole('dialog', { name: wipe }).getByRole('button', { name: wipe, exact: true }).click();
    await drawer.getByText('Your conversations and memory were erased.', { exact: true }).waitFor();
    delayed.resolve();
    await drawer.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByText('A fresh conversation.', { exact: true }).waitFor();
    assert.equal(await message.count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Cancel reply' }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Remove your reaction: Rose' }).count(), 0);
  } finally { delayed?.resolve(); await page.close(); }
});
