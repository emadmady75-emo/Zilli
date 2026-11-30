import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';

const uid = '12345678-2435-4657-89ab-0123456789ab';
const other = '87654321-5432-4675-89ab-9876543210ab';

async function localUploads(t) {
  const scratch = await mkdtemp(join(process.env.MARED_ATTACHMENT_TEST_SCRATCH ?? tmpdir(), 'zilli-uploads-'));
  const previous = Object.fromEntries(['MARED_LOCAL_MODE', 'MARED_UPLOADS_DIR', 'NODE_ENV'].map(key => [key, process.env[key]]));
  Object.assign(process.env, { MARED_LOCAL_MODE: '1', MARED_UPLOADS_DIR: join(scratch, 'uploads'), NODE_ENV: 'test' });
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(scratch, { recursive: true, force: true });
  });
  return scratch;
}

async function storeModule() {
  return import('../src/lib/attachments/store.ts').catch(error => {
    if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url?.endsWith('/attachments/store.ts')) assert.fail('attachment store is not implemented');
    throw error;
  });
}

const textFile = (name = 'notes.txt') => new File(['Some notes\nأهلاً'], name, { type: 'application/octet-stream' });

test('local store writes immutable owner-scoped bytes and supports readback and removal', async t => {
  const scratch = await localUploads(t);
  const { storeAttachment, readAttachment, removeAttachments } = await storeModule();
  const file = textFile('meeting notes.TXT');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const meta = await storeAttachment(null, uid, file);
  assert.match(meta.id, /^[0-9a-f-]+$/);
  assert.deepEqual(meta, { id: meta.id, name: file.name, mimeType: 'text/plain', size: bytes.length,
    storagePath: `${uid}/${meta.id}.txt`, url: `/api/uploads/${uid}/${meta.id}.txt` });
  assert.deepEqual(new Uint8Array(await readFile(join(scratch, 'uploads', meta.storagePath))), bytes);
  assert.deepEqual(await readAttachment(null, uid, meta), bytes);
  assert.notEqual((await storeAttachment(null, uid, file)).storagePath, meta.storagePath);
  await removeAttachments(null, uid, [meta]);
  await assert.rejects(readFile(join(scratch, 'uploads', meta.storagePath)), { code: 'ENOENT' });
  await removeAttachments(null, uid, [meta]);
});

test('metadata cannot authorize another owner’s file or change the recorded size', async t => {
  await localUploads(t);
  const { storeAttachment, readAttachment, removeAttachments } = await storeModule();
  const owned = await storeAttachment(null, uid, textFile());
  const foreign = await storeAttachment(null, other, textFile());
  await assert.rejects(readAttachment(null, uid, foreign), { code: 'attachment_not_found' });
  await assert.rejects(readAttachment(null, uid, { ...owned, size: owned.size + 1 }), { code: 'attachment_not_found' });
  await assert.rejects(removeAttachments(null, uid, [owned, foreign]), { code: 'attachment_not_found' });
  assert.equal((await readAttachment(null, uid, owned)).length, owned.size);
  assert.equal((await readAttachment(null, other, foreign)).length, foreign.size);
});

test('local storage refuses owner junctions and file links', async t => {
  const scratch = await localUploads(t);
  const { storeAttachment, readAttachment, removeAttachments } = await storeModule();
  const meta = await storeAttachment(null, uid, textFile());
  const root = join(scratch, 'uploads');
  const original = join(root, meta.storagePath);
  const alternate = join(scratch, 'alternate');
  await rename(join(root, uid), alternate);
  await symlink(alternate, join(root, uid), 'junction');
  await assert.rejects(readAttachment(null, uid, meta), { code: 'attachment_not_found' });
  await assert.rejects(removeAttachments(null, uid, [meta]), { code: 'attachment_not_found' });
  await assert.rejects(storeAttachment(null, uid, textFile()), { code: 'attachment_not_found' });
  await rm(join(root, uid));
  await mkdir(join(root, uid));
  const sentinel = join(scratch, 'sentinel.txt');
  await writeFile(sentinel, 'Safe sentinel');
  try { await symlink(sentinel, original, 'file'); }
  catch (error) {
    if (error.code === 'EPERM' && process.platform === 'win32') {
      t.diagnostic('Windows disallowed creating a file symlink; owner-junction checks ran');
      return;
    }
    throw error;
  }
  await assert.rejects(readAttachment(null, uid, meta), { code: 'attachment_not_found' });
  await assert.rejects(removeAttachments(null, uid, [meta]), { code: 'attachment_not_found' });
  assert.equal(await readFile(sentinel, 'utf8'), 'Safe sentinel');
});

test('validation uses the extension and bytes, not the client MIME, and sanitizes filenames', async t => {
  await localUploads(t);
  const { storeAttachment } = await storeModule();
  const { acceptsAttachment, MAX_ATTACHMENT_BYTES } = await import('../src/lib/attachments/accept.ts');
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const cases = [['a.png', png, 'image/png'], ['a.jpeg', Buffer.from('ffd8ffe00010', 'hex'), 'image/jpeg'],
    ['a.webp', Buffer.from('524946460400000057454250', 'hex'), 'image/webp'], ['a.pdf', '%PDF-1.7\n', 'application/pdf'],
    ['a.md', '# Notes', 'text/markdown'], ['a.csv', 'a,b\n1,2', 'text/csv'], ['a.json', '{"ok":true}', 'application/json']];
  for (const [name, content, mimeType] of cases) {
    const file = new File([content], name, { type: 'application/octet-stream' });
    assert.equal(acceptsAttachment(file), true);
    assert.equal((await storeAttachment(null, uid, file)).mimeType, mimeType);
  }
  const meta = await storeAttachment(null, uid, textFile('somewhere\\مذكرة\u202e\rnotes.TXT'));
  assert.equal(meta.name, 'مذكرة__notes.TXT');
  for (const file of [textFile('notes.bin'), textFile('photo.png'), new File([png], 'photo.jpg'), new File([], 'empty.txt'),
    new File([Uint8Array.of(0xff, 0xfe)], 'bad.txt'), new File([Uint8Array.of(0x61, 0)], 'binary.csv')]) {
    await assert.rejects(storeAttachment(null, uid, file), { code: 'invalid_attachment' });
  }
  const large = new File([Buffer.alloc(MAX_ATTACHMENT_BYTES + 1)], 'large.txt');
  assert.equal(acceptsAttachment(large), false);
  await assert.rejects(storeAttachment(null, uid, large), { code: 'attachment_too_large' });
  const maximum = new File([Buffer.alloc(MAX_ATTACHMENT_BYTES, 0x61)], 'maximum.txt');
  assert.equal((await storeAttachment(null, uid, maximum)).size, MAX_ATTACHMENT_BYTES);
});

test('serving authenticates ownership and requires current metadata before providing bytes', async t => {
  await localUploads(t);
  const { storeAttachment } = await storeModule();
  const { serveAttachment } = await import('../src/lib/attachments/serve.ts').catch(error => {
    if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url?.endsWith('/attachments/serve.ts')) assert.fail('attachment serving is not implemented');
    throw error;
  });
  const rpcCalls = [];
  const active = new Map();
  const dbFor = sub => ({ auth: { getClaims: async () => ({ error: null, data: { claims: { sub } } }) },
    rpc: async (name, payload) => { rpcCalls.push({ name, payload }); return { error: null, data: active.get(payload.p_storage_path) ?? null }; } });
  const text = await storeAttachment(null, uid, textFile('ملف.txt'));
  const path = text.storagePath.split('/');
  for (const [db, segments, status] of [[null, path, 401], [dbFor(other), path, 404], [dbFor(uid), [uid, 'notes.txt'], 404],
    [dbFor(uid), [...path, 'extra'], 404]]) {
    const response = await serveAttachment(db, segments);
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
  assert.deepEqual(rpcCalls, []);
  assert.equal((await serveAttachment(dbFor(uid), path)).status, 404);
  active.set(text.storagePath, text);
  const response = await serveAttachment(dbFor(uid), path);
  assert.equal(response.status, 200);
  assert.deepEqual(rpcCalls.at(-1), { name: 'get_message_upload', payload: { p_storage_path: text.storagePath } });
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.match(response.headers.get('content-security-policy'), /sandbox/);
  assert.match(response.headers.get('content-disposition'), /^attachment;.*filename\*=UTF-8''%D9/);
  assert.equal(await response.text(), await textFile().text());
  active.clear();
  assert.equal((await serveAttachment(dbFor(uid), path)).status, 404);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR0sAAAAASUVORK5CYII=', 'base64');
  const image = await storeAttachment(null, uid, new File([png], 'avatar.png'));
  active.set(image.storagePath, image);
  const raster = await serveAttachment(dbFor(uid), image.storagePath.split('/'));
  assert.equal(raster.headers.get('content-type'), 'image/png');
  assert.match(raster.headers.get('content-disposition'), /^inline;/);
  assert.deepEqual(Buffer.from(await raster.arrayBuffer()), png);
});

test('production uses the authenticated private Storage client even with a local flag', async t => {
  await localUploads(t);
  process.env.NODE_ENV = 'production';
  const { storeAttachment, readAttachment, removeAttachments } = await storeModule();
  const calls = [];
  const objects = new Map();
  const db = createClient('https://storage.example.invalid', 'synthetic-publishable-key', {
    accessToken: async () => 'synthetic-user-token', global: { fetch: async (url, init) => {
      const request = new Request(url, init);
      const path = new URL(request.url).pathname;
      assert.equal(request.headers.get('authorization'), 'Bearer synthetic-user-token');
      const prefix = '/storage/v1/object/zilli-uploads';
      calls.push(request.method);
      if (request.method === 'DELETE') {
        assert.equal(path, prefix);
        const { prefixes } = await request.json();
        for (const key of prefixes) objects.delete(`${prefix}/${key}`);
        return Response.json([]);
      }
      assert.ok(path.startsWith(`${prefix}/${uid}/`));
      if (request.method === 'POST') {
        assert.equal(request.headers.get('x-upsert'), 'false');
        assert.equal(request.headers.get('content-type'), 'text/plain');
        assert.equal(request.headers.get('cache-control'), 'max-age=0');
        objects.set(path, await request.arrayBuffer());
        return Response.json({ Key: path.slice(prefix.length + 1) });
      }
      assert.equal(request.method, 'GET');
      assert.equal(request.cache, 'no-store');
      return objects.has(path) ? new Response(objects.get(path), { headers: { 'content-type': 'application/octet-stream' } })
        : Response.json({ statusCode: '404', error: 'not_found' }, { status: 404 });
    } },
  });
  const file = textFile();
  const meta = await storeAttachment(db, uid, file);
  assert.equal(objects.size, 1);
  assert.deepEqual(await readAttachment(db, uid, meta), new Uint8Array(await file.arrayBuffer()));
  await removeAttachments(db, uid, [meta]);
  await assert.rejects(readAttachment(db, uid, meta), { code: 'attachment_not_found' });
  assert.equal(objects.size, 0);
  assert.deepEqual(calls, ['POST', 'GET', 'DELETE', 'GET']);
});
