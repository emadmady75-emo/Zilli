// Browser-safe picker hints. The server independently validates the file bytes.
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export const ATTACHMENT_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  log:'text/plain', js:'text/plain', ts:'text/plain', jsx:'text/plain', tsx:'text/plain', css:'text/plain', html:'text/plain',
  py:'text/plain', php:'text/plain', sql:'text/plain', sh:'text/plain', yaml:'text/plain', yml:'text/plain', xml:'text/plain',
} as const;

export type AttachmentExtension = keyof typeof ATTACHMENT_MIME;
export const ATTACHMENT_ACCEPT = ['image/png','image/jpeg','image/webp',...Object.keys(ATTACHMENT_MIME).map(ext=>`.${ext}`)].join(',');

export function isAttachmentExtension(ext: string): ext is AttachmentExtension {
  return Object.hasOwn(ATTACHMENT_MIME, ext);
}

export function attachmentExtension(name: string): AttachmentExtension | null {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase();
  return ext && isAttachmentExtension(ext) ? ext : null;
}

export function acceptsAttachment(file: Pick<File, 'name' | 'size'>): boolean {
  return file.size > 0 && file.size <= MAX_ATTACHMENT_BYTES && attachmentExtension(file.name) !== null;
}
