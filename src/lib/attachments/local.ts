import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { MAX_ATTACHMENT_BYTES } from './accept.ts';
import { AttachmentError } from './errors.ts';

const noFollow = constants.O_NOFOLLOW ?? 0;
const nonBlock = constants.O_NONBLOCK ?? 0;
const one=BigInt(1);
const notFound = () => new AttachmentError('attachment_not_found');

function hasCode(error: unknown, ...codes: string[]) {
  return typeof error === 'object' && error !== null && 'code' in error && codes.some(code => code === error.code);
}

type Identity = { dev: bigint; ino: bigint };
const sameFile = (a: Identity, b: Identity) => a.dev === b.dev && a.ino === b.ino;

async function directory(path: string, create: boolean) {
  if (create) {
    try { await mkdir(path, { mode: 0o700 }); }
    catch (error) { if (!hasCode(error, 'EEXIST')) throw error; }
  }
  const info = await lstat(path, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink() || relative(path, await realpath(path)) !== '') throw notFound();
  return { path, info };
}

async function ownerDirectory(uid: string, create: boolean) {
  const override = (process.env.NODE_ENV === 'test'||(process.env.MARED_LOCAL_ATTACHMENTS==='1'&&/^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.NEXT_PUBLIC_SUPABASE_URL??''))) && process.env.MARED_UPLOADS_DIR;
  const root = override
    ? join(await realpath(dirname(resolve(override))), basename(resolve(override)))
    : join((await directory(join(await realpath(process.cwd()), 'data'), create)).path, 'uploads');
  await directory(root, create);
  return directory(join(root, uid), create);
}

async function regularFile(path: string) {
  const info = await lstat(path, { bigint: true });
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== one || relative(path, await realpath(path)) !== '') throw notFound();
  return info;
}

export async function writeLocal(uid: string, object: string, bytes: Uint8Array) {
  const owner = await ownerDirectory(uid, true);
  const path = join(owner.path, object);
  // Exclusive creation makes UUID paths immutable and does not follow a pre-existing leaf link.
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
  const created = await file.stat({ bigint: true }).catch(() => null);
  try {
    if (!created || !sameFile(owner.info, (await ownerDirectory(uid, false)).info) || !sameFile(created, await regularFile(path))) throw notFound();
    await file.writeFile(bytes);
    if (!sameFile(owner.info, (await ownerDirectory(uid, false)).info) || !sameFile(created, await regularFile(path))) throw notFound();
  } catch (error) {
    await file.close();
    const present = await regularFile(path).catch(() => null);
    const currentOwner = await ownerDirectory(uid, false).catch(() => null);
    if (created && present && currentOwner && sameFile(created, present) && sameFile(owner.info, currentOwner.info)) await unlink(path).catch(() => {});
    throw error;
  } finally { await file.close(); }
}

export async function readLocal(uid: string, object: string): Promise<Uint8Array<ArrayBuffer>> {
  try {
    const owner = await ownerDirectory(uid, false);
    const path = join(owner.path, object);
    const expected = await regularFile(path);
    const file = await open(path, constants.O_RDONLY | noFollow | nonBlock);
    try {
      const actual = await file.stat({ bigint: true });
      if (!actual.isFile() || actual.nlink !== one || !sameFile(expected, actual) || !sameFile(actual, await regularFile(path)) ||
          !sameFile(owner.info, (await ownerDirectory(uid, false)).info) || actual.size < one || Number(actual.size) > MAX_ATTACHMENT_BYTES) throw notFound();
      const bytes = new Uint8Array(Number(actual.size));
      for (let offset = 0; offset < bytes.length;) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) throw notFound();
        offset += bytesRead;
      }
      if ((await file.stat({ bigint: true })).size !== actual.size) throw notFound();
      return bytes;
    } finally { await file.close(); }
  } catch (error) { if (hasCode(error, 'ENOENT', 'ENOTDIR', 'ELOOP')) throw notFound(); throw error; }
}

export async function removeLocal(uid: string, objects: string[]) {
  try {
    const owner = await ownerDirectory(uid, false);
    for (const object of objects) {
      const path = join(owner.path, object);
      try {
        await regularFile(path);
        if (!sameFile(owner.info, (await ownerDirectory(uid, false)).info)) throw notFound();
        await unlink(path);
      } catch (error) { if (!hasCode(error, 'ENOENT')) throw error; }
    }
  } catch (error) { if (!hasCode(error, 'ENOENT')) throw error; }
}
