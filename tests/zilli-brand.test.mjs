import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const require = createRequire(import.meta.url);
function loadComponent(path, imports = {}, context = {}) {
  const module = { exports: {} };
  const { outputText } = ts.transpileModule(read(path), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } });
  runInNewContext(outputText, {
    ...context,
    exports: module.exports,
    require: id => id in imports ? imports[id] : id.endsWith('.module.css') ? {} : require(id),
  }, { filename: path });
  return module.exports;
}

test('the header renders the wordmark beside a decorative layered Z', async () => {
  const { Brand } = loadComponent('src/components/brand.tsx', { './language-provider': {} });
  const {translations}=await import('../src/lib/i18n/translations.ts');
  for (const {brand:label} of [translations.ar,translations.en]) {
    const markup = renderToStaticMarkup(createElement(Brand, { label }));
    assert.ok(markup.includes('<span lang="en" dir="ltr">Zilli</span>'));
    assert.match(markup, /<svg[^>]*aria-hidden="true"/);
    const paths = [...markup.matchAll(/<path d="([^"]+)"/g)].map(([,path]) => path);
    assert.equal(paths.length, 3, 'one face and two shadow layers');
    assert.equal(new Set(paths).size, 1, 'all shadow layers follow the same geometry');
  }
});

test('login hero and onboarding share the Zilli logo without replacing the companion preview', () => {
  assert.match(read('src/components/login-panel.tsx'), /<ZilliLogo\b[^>]*variant="hero"/);
  const onboarding = read('src/components/onboarding.tsx');
  assert.match(onboarding, /<ZilliLogo\b[^>]*variant="onboarding"/);
  assert.match(onboarding, /<CompanionStage\b/);
});

test('the install manifest names Zilli without changing its identity or entry point', () => {
  const manifest = JSON.parse(read('public/manifest.json'));
  assert.equal(manifest.name, 'Zilli');
  assert.equal(manifest.short_name, 'Zilli');
  assert.deepEqual([manifest.id, manifest.scope, manifest.start_url], ['/', '/', '/']);
  assert.deepEqual(manifest.icons.map(({ sizes, purpose }) => [sizes, purpose ?? 'any']), [
    ['192x192', 'any'], ['512x512', 'any'], ['512x512', 'maskable'],
  ]);
  for (const { src, sizes } of [...manifest.icons, { src: '/icons/apple-180.png', sizes: '180x180' }]) {
    const png = readFileSync(new URL(`../public${src}`, import.meta.url));
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, sizes);
  }
  assert.deepEqual(readFileSync(new URL('../src/app/apple-icon.png', import.meta.url)), readFileSync(new URL('../public/icons/apple-180.png', import.meta.url)));
});

test('the Next favicon uses the same three paths as the in-app logo', () => {
  const { ZilliLogo } = loadComponent('src/components/brand.tsx', { './language-provider': {} });
  const markup = renderToStaticMarkup(createElement(ZilliLogo));
  const paths = svg => [...svg.matchAll(/<path d="([^"]+)"/g)].map(([,path]) => path);
  assert.deepEqual(paths(read('src/app/icon.svg')), paths(markup));
  assert.match(read('src/app/icon.svg'), /prefers-color-scheme: light/);
  assert.throws(() => read('public/icon.svg'), { code: 'ENOENT' }, 'no public asset may collide with the app icon route');
});

test('the male UI suggestion is Adam/آدم and Nour/نور is unchanged', async () => {
  const { defaultName } = await import('../src/lib/preferences.ts');
  assert.deepEqual(['ar', 'en'].map(lang => defaultName('male', lang)), ['آدم', 'Adam']);
  assert.deepEqual(['ar', 'en'].map(lang => defaultName('female', lang)), ['نور', 'Nour']);
});

test('page metadata uses Zilli and lets Next serve the favicon', () => {
  const { metadata } = loadComponent('src/app/layout.tsx', {
    'next/font/google': { IBM_Plex_Sans_Arabic: () => ({}), Plus_Jakarta_Sans: () => ({}) },
    '@/components/language-provider': {}, '@/components/pwa-setup': {},
    '@/lib/preferences': {}, '@/lib/server-preferences': {}, './globals.css': {},
  });
  assert.equal(metadata.title, 'Zilli');
  assert.equal(metadata.appleWebApp.title, 'Zilli');
  assert.equal(metadata.manifest, '/manifest.json');
  assert.equal(metadata.icons, undefined, 'a configured icons object suppresses Next file-based icons');
});

test('Arabic and English product copy keeps the classic avatar ID but not the old names', async () => {
  const { translations } = await import('../src/lib/i18n/translations.ts');
  assert.deepEqual(['ar', 'en'].map(lang => {
    const { brand, privateSpace, mared_classic } = translations[lang];
    return [brand, privateSpace, mared_classic];
  }), [ ['Zilli', 'مساحتك مع ظلّك', 'آدم'], ['Zilli', 'Your space with Zilli', 'Adam'] ]);
  assert.doesNotMatch(Object.values(translations.ar).join('\n'),/رفيق|رفيقت/u);
});

test('passkey enrollment changes only the RP display name, not the hostname-bound RP ID', async () => {
  const origin = 'https://existing.example.test';
  const { beginEnrollment } = loadComponent('src/app/biometrics.ts', {
    'next/headers': { headers: async () => new Headers({ origin }) },
    '@/lib/preferences': {},
    '@/lib/session': { workspaceSession: async () => ({ uid: 'synthetic-user', sessionId: 'synthetic-session',
      db: { rpc: async name => name === 'has_privacy_pin' ? { data: true } : { error: null } },
    }) },
  }, { URL, TextEncoder, process: { env: { MARED_APP_URL: origin } } });
  const { rp } = await beginEnrollment();
  assert.equal(rp.name, 'Zilli');
  assert.equal(rp.id, 'existing.example.test');
});
