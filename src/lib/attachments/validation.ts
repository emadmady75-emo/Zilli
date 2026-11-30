import { ATTACHMENT_MIME, isAttachmentExtension, type AttachmentExtension } from './accept.ts';

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ownerPattern = new RegExp(`^${uuid}$`);
const objectPattern = new RegExp(`^(${uuid})\\.([a-z0-9]+)$`);
export const ATTACHMENT_URL_PREFIX = '/api/uploads/';

export function isAttachmentOwner(uid: string): boolean {
  return uid.length === 36 && ownerPattern.test(uid);
}

export function attachmentPath(uid: string, segments: readonly string[]) {
  if (!isAttachmentOwner(uid) || segments.length !== 2 || segments[0] !== uid) return null;
  const match = objectPattern.exec(segments[1]);
  if (!match || match[0] !== segments[1] || !isAttachmentExtension(match[2])) return null;
  const id=match[1], ext=match[2];
  const object = segments[1];
  const storagePath = `${uid}/${object}`;
  return { id, ext, object, storagePath, mimeType: ATTACHMENT_MIME[ext] };
}

export function sanitizeAttachmentName(name: string, ext: AttachmentExtension): string {
  const leaf = name.split(/[/\\]/).at(-1) ?? '';
  const safe = leaf.normalize('NFC').replace(/[\p{Cc}\p{Cf}<>:"|?*]/gu, '_').trim();
  const lastDot = safe.lastIndexOf('.');
  const stem = [...(lastDot < 0 ? safe : safe.slice(0, lastDot)).trim().replace(/^[. ]+|[. ]+$/g, '')].slice(0, 120).join('').trim();
  const suffix = safe.slice(lastDot + 1);
  return `${stem || 'attachment'}.${suffix.toLowerCase() === ext ? suffix : ext}`;
}

export function matchesAttachmentBytes(ext: AttachmentExtension, bytes: Uint8Array): boolean {
  const starts = (signature: number[], offset = 0) =>
    bytes.byteLength >= offset + signature.length && signature.every((byte, index) => bytes[offset + index] === byte);
  switch (ext) {
    case 'png': return starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'jpg': case 'jpeg': return starts([0xff, 0xd8, 0xff]);
    case 'webp': return starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8);
    case 'pdf': return starts([0x25, 0x50, 0x44, 0x46, 0x2d]);
    default:
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        return text.length > 0 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(text);
      } catch { return false; }
  }
}
