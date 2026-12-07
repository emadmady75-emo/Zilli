import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './supabase-fixture.mjs';
import { googleOAuthFixture } from './fixtures/google-oauth.mjs';
import { oauthNext } from './fixtures/oauth-next.mjs';

async function start(origin, source = origin) {
  return fetch(`${origin}/auth/google?next=https://untrusted.example.test`, {
    method: 'POST', headers: { origin: source }, redirect: 'manual',
  });
}

async function authorize(origin, backend) {
  const begin = await start(origin);
  assert.equal(begin.status, 303, 'sign-in begins with a POST redirect');
  assert.match(begin.headers.get('cache-control'), /no-store/);
  const cookies = begin.headers.getSetCookie();
  assert.ok(cookies.some(value => value.includes('-code-verifier=')));
  for (const cookie of cookies) {
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Lax/i);
    assert.match(cookie, /Path=\//i);
  }
  const provider = new URL(begin.headers.get('location'));
  assert.equal(provider.origin, backend.url);
  const auth = await fetch(provider, { redirect: 'manual' });
  assert.equal(auth.status, 303);
  return { callback: auth.headers.get('location'), verifier: cookies.map(value => value.split(';')[0]).join('; ') };
}

const follow = (callback, verifier) => fetch(callback, { redirect: 'manual', headers: verifier ? { cookie: verifier } : {} });
const landing = response => new URL(response.headers.get('location'), response.url).pathname;
const feedback = response => new URL(response.headers.get('location'), response.url).searchParams.get('auth');

test('Google PKCE, canonical callback routing and unavailable modes (real Next + Supabase SDK and SQL fixture)', { timeout: 480_000 }, async t => {
  const backend = await googleOAuthFixture();
  t.after(() => backend.close());
  const next = await oauthNext(t);
  const origin = await next({ backend });

  await t.test('a new Google account receives a private session and editable nickname on onboarding', async () => {
    const { callback, verifier } = await authorize(origin, backend);
    const result = await follow(callback, verifier);
    assert.equal(landing(result), '/onboarding');
    assert.equal(new URL(result.headers.get('location'), result.url).origin, origin);
    assert.match(result.headers.get('cache-control'), /no-store/);
    assert.match(result.headers.get('referrer-policy'), /no-referrer/);
    const cookies = result.headers.getSetCookie();
    assert.ok(cookies.some(value => value.includes('-code-verifier=') && /Max-Age=0/i.test(value)), 'verifier cleared');
    const session = cookies.filter(value => /-auth-token(?:\.\d+)?=/.test(value));
    assert.ok(session.length);
    assert.match(session.join('\n'), /HttpOnly/i);
    assert.match(session.join('\n'), /SameSite=Lax/i);
    const page = await fetch(`${origin}/onboarding?nickname=Query+must+not+win`, { headers: { cookie: session.map(value => value.split(';')[0]).join('; ') } });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<input[^>]*name="nickname"[^>]*value="Google Tester"/);
    assert.equal(backend.events.exchanged, 1);
    const replay = await follow(callback, verifier);
    assert.equal(landing(replay), '/login');
    assert.equal(feedback(replay), 'oauth-error');
  });

  await t.test('a completed account returns to the Main Room and restores preferences', async () => {
    await backend.db.exec("select public.complete_onboarding('QA','Studio QA','male','mared_classic','#6366F1','en','light',null)");
    const { callback, verifier } = await authorize(origin, backend);
    const result = await follow(callback, verifier);
    assert.equal(landing(result), '/');
    assert.match(result.headers.getSetCookie().join('\n'), /mared_language=en/);
    assert.match(result.headers.getSetCookie().join('\n'), /mared_theme=light/);
  });

  await t.test('a valid code without its verifier cannot create a session', async () => {
    const { callback } = await authorize(origin, backend);
    const exchanged = backend.events.exchanged;
    const result = await follow(callback);
    assert.equal(landing(result), '/login');
    assert.equal(feedback(result), 'oauth-error');
    assert.doesNotMatch(result.headers.getSetCookie().join('\n'), /-auth-token(?:\.0)?=./);
    assert.equal(backend.events.exchanged, exchanged);
  });

  await t.test('provider denial skips token exchange and uses a fixed login error', async () => {
    backend.setCancel(true);
    try {
      const { callback, verifier } = await authorize(origin, backend);
      const exchanged = backend.events.exchanged;
      const result = await follow(`${callback}&code=ignored`, verifier);
      assert.equal(landing(result), '/login');
      assert.equal(feedback(result), 'oauth-error');
      assert.doesNotMatch(result.headers.get('location'), /provider|untrusted|description/);
      assert.equal(backend.events.exchanged, exchanged);
    } finally { backend.setCancel(false); }
  });

  await t.test('a foreign Origin cannot initiate a Google login', async () => {
    const res = await start(origin, 'https://untrusted.example.test');
    assert.equal(res.status, 403);
    assert.equal(res.headers.getSetCookie().length, 0);
  });

  await t.test('without Supabase config no Google control is shown and the endpoint is closed', async () => {
    const offline = await next();
    const page = await fetch(`${offline}/login`);
    assert.doesNotMatch(await page.text(), /action="\/auth\/google"/);
    const res = await start(offline);
    assert.equal(landing(res), '/login');
    assert.equal(res.headers.getSetCookie().length, 0);
  });

  await t.test('the local fixture retains password login but cannot initiate Google OAuth', async () => {
    const local = await fixture();
    try {
      const preview = await next({ backend: local, localPreview: true });
      const page = await fetch(`${preview}/login`);
      const html = await page.text();
      assert.doesNotMatch(html, /action="\/auth\/google"/);
      assert.match(html, /name="password"/);
      const res = await start(preview);
      assert.equal(landing(res), '/login');
      assert.equal(res.headers.getSetCookie().length, 0);
    } finally { await local.close(); }
  });
});
