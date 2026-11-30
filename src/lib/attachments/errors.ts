export class AttachmentError extends Error {
  readonly code: 'invalid_attachment' | 'attachment_too_large' | 'attachment_not_found' | 'storage_failed';

  constructor(code: AttachmentError['code']) {
    super(code);
    this.name = 'AttachmentError';
    this.code = code;
  }
}
