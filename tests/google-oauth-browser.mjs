import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { googleOAuthFixture } from './fixtures/google-oauth.mjs';
import { oauthNext } from './fixtures/oauth-next.mjs';

const desktop = { viewport: { width: 1440, height: 900 } };
const mobile = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
const labels = {
  ar: { google: 'المتابعة باستخدام Google', divider: 'أو', error: 'تعذّرت المتابعة. حاول مرة أخرى أو استخدم بريدك الإلكتروني.' },
  en: { google: 'Continue with Google', divider: 'or', error: 'Could not continue. Try again or sign in with email.' },
};

test('Chromium: Google entry in both languages, themes and sizes; cancellation, onboarding and return', { timeout: 480_000 }, async t => {
  const backend = await googleOAuthFixture();
  t.after(() => backend.close());
  const start = await oauthNext(t);
  const origin = await start({ backend });
  const browser = await chromium.launch({ channel: process.env.MARED_BROWSER_CHANNEL || 'chrome' });
  t.after(() => browser.close());
  const screenshotDir = process.env.MARED_GOOGLE_OAUTH_SCREENSHOTS;
  if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
  const errors = [];

  async function login(language, theme, options) {
    const context = await browser.newContext({ ...options, reducedMotion: 'reduce', serviceWorkers: 'block' });
    await context.route('**/*', route => [origin, backend.url].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
    await context.addCookies([{ name: 'mared_language', value: language, url: origin }, { name: 'mared_theme', value: theme, url: origin }]);
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    page.setDefaultNavigationTimeout(60_000);
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await page.goto(`${origin}/login`);
    return { context, page, entry: page.getByRole('button', { name: labels[language].google, exact: true }) };
  }

  for (const [size, options] of Object.entries({ desktop, mobile })) {
    for (const language of ['ar', 'en']) {
      for (const theme of ['light', 'dark']) {
        await t.test(`${size} ${language} ${theme}`, async () => {
          const { context, page, entry } = await login(language, theme, options);
          try {
            await entry.waitFor();
            assert.equal(await entry.locator('svg').count(), 1, 'Google mark is inline and has no external dependency');
            assert.equal(await page.locator('html').getAttribute('dir'), language === 'ar' ? 'rtl' : 'ltr');
            await page.getByText(labels[language].divider, { exact: true }).waitFor();
            assert.ok(await page.locator('[name=email]').isVisible());
            await page.locator('form.fields button[type=submit]:enabled').waitFor();
            const dimensions = await entry.evaluate(element => {
              const { left, right, height } = element.getBoundingClientRect();
              const css = getComputedStyle(element);
              return { left, right, height, width: document.documentElement.clientWidth, overflow: document.documentElement.scrollWidth, theme: getComputedStyle(document.documentElement).colorScheme, color: css.color, background: css.backgroundColor };
            });
            assert.equal(dimensions.theme, theme);
            assert.equal(dimensions.width, options.viewport.width);
            assert.equal(dimensions.overflow, dimensions.width, 'no root horizontal overflow');
            assert.ok(dimensions.height >= 44 && dimensions.left >= 0 && dimensions.right <= dimensions.width, JSON.stringify(dimensions));
            assert.notEqual(dimensions.color, dimensions.background);
            if (screenshotDir) await page.screenshot({ path: join(screenshotDir, `${size}-${language}-${theme}.png`), fullPage: true });
          } finally { await context.close(); }
        });
      }
    }
  }

  await t.test('cancellation shows only local feedback in Arabic and English', async () => {
    backend.setCancel(true);
    try {
      for (const language of ['ar', 'en']) {
        const { context, page, entry } = await login(language, 'light', mobile);
        try {
          await entry.click();
          await page.waitForURL(`${origin}/login?auth=oauth-error`);
          await page.getByRole('status').getByText(labels[language].error, { exact: true }).waitFor();
          assert.doesNotMatch(await page.locator('main').innerText(), /Synthetic provider detail/);
        } finally { await context.close(); }
      }
    } finally { backend.setCancel(false); }
    assert.equal(backend.events.exchanged, 0);
  });

  await t.test('keyboard sign-up reaches onboarding with editable Google nickname', async () => {
    const { context, page, entry } = await login('en', 'dark', mobile);
    try {
      await page.getByRole('button', { name: 'New here? Create an account', exact: true }).click();
      await page.locator('form.fields button[type=submit]:enabled').waitFor();
      await page.keyboard.press('Tab');
      await entry.focus();
      assert.ok(await entry.evaluate(element => element.matches(':focus-visible')));
      await entry.press('Enter');
      await page.waitForURL(`${origin}/onboarding`);
      const nickname = page.locator('input[name=nickname]');
      await nickname.waitFor();
      assert.equal(await nickname.inputValue(), 'Google Tester');
      await nickname.fill('My editable name');
      await page.locator('.setup-card form button.primary').click();
      await page.getByRole('heading', { name: 'Who would you like here with you?', exact: true }).waitFor();
      await page.locator('.setup-card form .text-button').click();
      assert.equal(await nickname.inputValue(), 'My editable name');
      const cookies = await context.cookies(origin);
      assert.ok(cookies.some(cookie => /-auth-token(?:\.0)?$/.test(cookie.name) && cookie.httpOnly && cookie.sameSite === 'Lax'));
      // With the exact callback allowlist, the SDK exchanges and clears the fixed verifier.
      // Its unused experimental multi-flow slots have no callback flow ID and cannot be used here.
      assert.ok(cookies.every(cookie => !/-auth-token-code-verifier(?:\.\d+)?$/.test(cookie.name)));
    } finally { await context.close(); }
  });

  await t.test('returning user arrives at the Main Room with saved theme and locale', async () => {
    await backend.db.exec("select public.complete_onboarding('QA','Studio QA','male','mared_classic','#6366F1','en','light',null)");
    const { context, page, entry } = await login('ar', 'dark', desktop);
    try {
      await entry.click({ timeout: 60_000 });
      await page.waitForURL(`${origin}/`, { timeout: 60_000 });
      assert.equal(await page.locator('html').getAttribute('lang'), 'en');
      assert.equal(await page.locator('html').evaluate(html => getComputedStyle(html).colorScheme), 'light');
      await page.getByRole('region', { name: 'Studio QA', exact: true }).waitFor();
    } finally { await context.close(); }
  });
  assert.deepEqual(errors, []);
});
