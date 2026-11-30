import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/types';
import { attachmentExtension, MAX_ATTACHMENT_BYTES } from './accept.ts';
import { AttachmentError } from './errors.ts';
import { readLocal, removeLocal, writeLocal } from './local.ts';
import type { Attachment } from './types.ts';
import { ATTACHMENT_URL_PREFIX, attachmentPath, isAttachmentOwner, matchesAttachmentBytes, sanitizeAttachmentName } from './validation.ts';

export { AttachmentError } from './errors.ts';
type Db = Pick<SupabaseClient<Database>, 'storage'> | null;
const bucket='zilli-uploads';

function usesLocalStorage() {
  return process.env.MARED_LOCAL_MODE === '1' && process.env.NODE_ENV !== 'production' || isolatedUploads();
}
export function isolatedUploads() {
  return process.env.MARED_LOCAL_ATTACHMENTS==='1' && /^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.NEXT_PUBLIC_SUPABASE_URL??'');
}

async function storageOperation<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    if (error instanceof AttachmentError) throw error;
    throw new AttachmentError('storage_failed');
  }
}

export async function storeAttachment(db: Db, uid: string, file: File): Promise<Attachment> {
  if (!isAttachmentOwner(uid)) throw new AttachmentError('invalid_attachment');
  if (file.size > MAX_ATTACHMENT_BYTES) throw new AttachmentError('attachment_too_large');
  const ext = attachmentExtension(file.name);
  if (!ext || file.size < 1) throw new AttachmentError('invalid_attachment');
  const id = randomUUID();
  const target = attachmentPath(uid, [uid, `${id}.${ext}`]);
  if (!target) throw new AttachmentError('invalid_attachment');
  const bytes = await storageOperation(async () => new Uint8Array(await file.arrayBuffer()));
  if (bytes.byteLength !== file.size || !matchesAttachmentBytes(ext, bytes)) throw new AttachmentError('invalid_attachment');
  await storageOperation(async()=>{
    if(usesLocalStorage())return writeLocal(uid,target.object,bytes);
    if(!db)throw new AttachmentError('storage_failed');
    const {error}=await db.storage.from(bucket).upload(target.storagePath,bytes,{contentType:target.mimeType,cacheControl:'0',upsert:false});
    if(error)throw error;
  });
  return {
    id, name: sanitizeAttachmentName(file.name, ext), mimeType: target.mimeType, size: bytes.byteLength,
    storagePath: target.storagePath, url: ATTACHMENT_URL_PREFIX + target.storagePath,
  };
}

export async function readAttachment(db: Db, uid: string, meta: Attachment): Promise<Uint8Array<ArrayBuffer>> {
  const target = attachmentPath(uid, meta.storagePath.split('/'));
  if (!target || target.id !== meta.id || target.mimeType !== meta.mimeType || meta.url !== ATTACHMENT_URL_PREFIX + target.storagePath ||
      !Number.isSafeInteger(meta.size) || meta.size < 1 || meta.size > MAX_ATTACHMENT_BYTES) throw new AttachmentError('attachment_not_found');
  const bytes=await storageOperation(async()=>{
    if(usesLocalStorage())return readLocal(uid,target.object);
    if(!db)throw new AttachmentError('storage_failed');
    const {data,error}=await db.storage.from(bucket).download(target.storagePath,{}, {cache:'no-store'});
    if(error||!data||data.size!==meta.size)throw new AttachmentError('attachment_not_found');
    return new Uint8Array(await data.arrayBuffer());
  });
  if (bytes.byteLength !== meta.size || !matchesAttachmentBytes(target.ext, bytes)) throw new AttachmentError('attachment_not_found');
  return bytes;
}

export async function removeAttachments(db: Db, uid: string, attachments: readonly Attachment[]): Promise<void> {
  const objects = attachments.map(meta => {
    const target = attachmentPath(uid, meta.storagePath.split('/'));
    if (!target || target.id !== meta.id) throw new AttachmentError('attachment_not_found');
    return target.object;
  });
  if (!objects.length) return;
  await storageOperation(async()=>{
    const list=[...new Set(objects)];
    if(usesLocalStorage())return removeLocal(uid,list);
    if(!db)throw new AttachmentError('storage_failed');
    const {error}=await db.storage.from(bucket).remove(list.map(path=>`${uid}/${path}`));
    if(error)throw error;
  });
}
