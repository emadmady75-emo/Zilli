import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { demoAccount, fixture } from './supabase-fixture.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'hermes', 'cache', 'scratch') : process.env.TMPDIR;
const mobile = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
const header = page => page.locator('.header');
const stage = page => page.getByRole('region', { name: 'Studio QA', exact: true });
const label = (page, name) => page.getByRole('button', { name, exact: true });
const screenshotDir = process.env.MARED_SPRINT86_SCREENSHOTS;
let sandbox, backend, server, browser, origin, output = '';

before(async () => {
  assert.ok(scratch, 'Set TMPDIR to a writable scratch directory');
  await mkdir(scratch, { recursive: true });
  if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
  sandbox = await mkdtemp(join(scratch, 'mared-sprint86-ui-'));
  // Exercise Next's actual CSS cascade and client hydration without credentials or shared build output.
  for (const entry of ['src', 'public', 'package.json', 'next.config.mjs', 'postcss.config.mjs', 'tsconfig.json', 'node_modules']) {
    await cp(join(root, entry), join(sandbox, entry), { recursive: true });
  }
  const config = join(sandbox, 'next.config.mjs');
  await writeFile(config, (await readFile(config, 'utf8')).replace('export default {', 'export default { devIndicators: false,'));
  const fonts = join(sandbox, 'fonts.cjs');
  await writeFile(fonts, 'module.exports = new Proxy({}, { get: (_, url) => `@font-face { font-family: "${new URL(url).searchParams.get("family").split(":")[0].replaceAll("+", " ")}"; src: local("Arial"); }` });');
  backend = await fixture();
  await backend.db.exec("select public.complete_onboarding('QA','Studio QA','male','mared_classic','#6366F1','ar','dark',null)");
  await backend.db.exec(`insert into public.messages(role,content,created_at)
    select 'assistant','Synthetic message '||n,'2026-05-18T20:00:00Z'::timestamptz + n * interval '1 second'
    from generate_series(1, 28) g(n)`);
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
  let ready = false;
  for (let attempt = 0; attempt < 50 && server.exitCode === null; attempt++) {
    const response = await fetch(`${origin}/login`, { signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (response?.ok) { ready = true; break; }
    await sleep(300);
  }
  assert.ok(ready, `Scratch Next dev did not serve login\n${output}`);
  browser = await chromium.launch({ channel: process.env.MARED_BROWSER_CHANNEL || 'chrome' });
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

async function login(t, options = mobile, language = 'ar') {
  const page = await browser.newPage(options);
  t.after(() => page.close());
  page.setDefaultTimeout(6_000);
  await page.route('**/*', route => route.request().url().startsWith(`${origin}/`) ? route.continue() : route.abort());
  await page.context().addCookies([{ name: 'mared_language', value: language, url: origin }]);
  await page.goto(`${origin}/login`);
  await page.locator('[name=email]').fill(demoAccount.email);
  await page.locator('[name=password]').fill(demoAccount.password);
  await page.locator('.auth-card form').filter({has:page.locator('[name=email]')}).locator('button[type=submit]').click();
  await page.waitForURL(`${origin}/`, { timeout: 40_000 });
  await page.getByText('Synthetic message 28', { exact: true }).waitFor({ timeout: 30_000 });
  assert.equal(await page.locator('html').getAttribute('dir'), language === 'ar' ? 'rtl' : 'ltr');
  return page;
}

async function screenshot(page, name) {
  if (screenshotDir) await page.screenshot({ path: join(screenshotDir, `${name}.png`), animations: 'disabled' });
}

async function assertComposerPinned(page) {
  const layout = await page.evaluate(() => {
    const rect = el => {
      const { left, right, top, bottom, height } = el.getBoundingClientRect();
      return { left, right, top, bottom, height };
    };
    const form = document.querySelector('.compose form');
    const screen = document.documentElement;
    return {
      viewport: { width: screen.clientWidth, height: screen.clientHeight, x: scrollX, y: scrollY },
      document: { width: screen.scrollWidth, height: screen.scrollHeight },
      footer: rect(form.closest('footer')),
      controls: [...form.querySelectorAll('textarea, button')].map(rect),
      timeline: rect(document.querySelector('[role=log]')),
    };
  });
  const { viewport, footer, controls, timeline } = layout;
  assert.equal(layout.document.width, viewport.width, 'the document does not scroll horizontally');
  assert.equal(layout.document.height, viewport.height, 'the document does not scroll vertically');
  assert.deepEqual([viewport.x, viewport.y], [0, 0], 'no scroll is needed to reveal the composer');
  assert.ok(footer.bottom <= viewport.height && viewport.height - footer.bottom <= 2, `footer at bottom: ${JSON.stringify(layout)}`);
  assert.ok(timeline.height > 0 && timeline.bottom <= footer.top + 1, 'the timeline ends before the composer');
  assert.equal(controls.length, 4);
  for (const control of controls) {
    assert.ok(control.left >= 0 && control.right <= viewport.width && control.top >= footer.top && control.height >= 44 && control.bottom <= viewport.height, JSON.stringify(control));
  }
  return layout;
}

test('RTL header shows Zilli and exactly three quick actions on one row', async t => {
  const page = await login(t);
  const bar = header(page);
  assert.ok((await bar.boundingBox()).height <= 53, 'mobile header must fit in one slim row');
  assert.equal((await bar.locator('.brand').textContent()).trim(), 'Zilli');
  const buttons = bar.getByRole('button');
  assert.deepEqual(await buttons.evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label'))), ['مساحات العمل', 'مكالمة', 'الإعدادات']);
  const brand = await bar.locator('.brand').boundingBox();
  for (const button of await buttons.all()) {
    const { y, height } = await button.boundingBox();
    assert.ok(Math.abs((brand.y + brand.height / 2) - (y + height / 2)) <= 1, 'brand and actions share one centerline');
  }
  await screenshot(page, 'mobile-rtl-collapsed');
});

test('mobile stage starts collapsed, can expand within 38dvh, and does not move the composer', async t => {
  const page = await login(t);
  const companion = stage(page);
  const toggle = companion.locator('button[aria-expanded]');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.ok((await companion.boundingBox()).height <= 50, 'collapsed strip is approximately 48px');
  const call = companion.getByRole('button', { name: 'مكالمة', exact: true });
  assert.ok(await call.isVisible() && await call.isEnabled(), 'the collapsed strip retains an active call shortcut');
  const collapsed = await assertComposerPinned(page);
  await toggle.focus();
  await page.keyboard.press('Enter');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-zilli-stage]');
    return el.getBoundingClientRect().height > 100 && el.getAnimations().every(animation => animation.playState !== 'running');
  });
  const expanded = await companion.boundingBox();
  assert.ok(expanded.height <= mobile.viewport.height * .38 + 1, `expanded stage height: ${expanded.height}px`);
  assert.equal((await assertComposerPinned(page)).footer.bottom, collapsed.footer.bottom);
  await screenshot(page, 'mobile-rtl-expanded');
  await page.keyboard.press('Enter');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  await page.waitForFunction(() => document.querySelector('[data-zilli-stage]').getBoundingClientRect().height <= 50);
  await assertComposerPinned(page);
});

test('a growing composer and a scrollable history fit a shorter mobile viewport', async t => {
  const page = await login(t);
  const start = await assertComposerPinned(page);
  await page.locator('#message').fill('سطر واحد\nسطرين\nسطر تالت\nسطر رابع\nسطر خامس\nسطر سادس');
  await page.locator('input[type=file]').setInputFiles({ name: 'fixture.txt', mimeType: 'text/plain', buffer: Buffer.from('Synthetic attachment') });
  await page.getByText('fixture.txt', { exact: true }).waitFor();
  assert.ok(await label(page, 'إرسال').isEnabled());
  const grown = await assertComposerPinned(page);
  assert.ok(grown.footer.height > start.footer.height, 'multiline and attachment expand the composer, not the page');
  await page.setViewportSize({ width: 390, height: 430 });
  await assertComposerPinned(page);
  const log = page.getByRole('log');
  assert.ok(await log.evaluate(el => el.scrollHeight > el.clientHeight));
  await log.evaluate(el => { el.scrollTop = 0; });
  await log.evaluate(el => { el.scrollBy(0, 75); });
  assert.ok(await log.evaluate(el => el.scrollTop > 0));
  await assertComposerPinned(page);
});

test('mobile Settings provides theme, language and app lock near the top', async t => {
  const page = await login(t);
  await label(page, 'الإعدادات').tap();
  const dialog = page.getByRole('dialog', { name: 'الإعدادات', exact: true });
  await dialog.waitFor();
  assert.ok(await dialog.getByRole('button', {name:'مرآة الذاكرة',exact:true}).isVisible());
  for (const name of ['غيّر المظهر', 'التبديل إلى الإنجليزية', 'اقفل الشاشة']) {
    const button = dialog.getByRole('button', { name, exact: true });
    assert.ok(await button.isVisible(), `${name} is reachable from Settings`);
    assert.ok((await button.boundingBox()).y < 240, `${name} is near the top`);
  }
  await dialog.getByRole('button', { name: 'اقفل الشاشة', exact: true }).tap();
  await page.waitForFunction(() => {
    const input = document.querySelector('dialog [name=next]');
    if (!input) return false;
    const rect = input.getBoundingClientRect();
    const drawerHeader = document.querySelector('dialog header').getBoundingClientRect();
    return rect.top >= drawerHeader.bottom && rect.bottom <= innerHeight && input.closest('section') === document.activeElement;
  });
});

test('desktop retains visible quick settings and an approximately 33/67 split', async t => {
  const page = await login(t, { viewport: { width: 1440, height: 900 } });
  const bar = header(page);
  for (const name of ['غيّر المظهر', 'التبديل إلى الإنجليزية', 'اقفل الشاشة']) {
    assert.ok(await bar.getByRole('button', { name, exact: true }).isVisible());
  }
  const companion = await stage(page).boundingBox();
  const chat = await page.getByRole('region', { name: 'مساحة الحديث', exact: true }).boundingBox();
  const ratio = companion.width / (companion.width + chat.width);
  assert.ok(Math.abs(ratio - .33) < .005, `stage width share: ${ratio}`);
  assert.ok(chat.x + chat.width <= companion.x && Math.abs(companion.y - chat.y) <= 1);
  await screenshot(page, 'desktop-rtl');
});
