export type VoiceLanguage = 'ar' | 'en';
export type VoiceOwner = () => Promise<string | null>;
export type VoiceEnvironment = Readonly<Record<string, string | undefined>>;
export type VoiceFetcher = typeof fetch;

export const voiceHeaders = {
  'Cache-Control': 'private, no-store',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
};

export const voiceJson = (body: object, status = 200) => Response.json(body, {status, headers:voiceHeaders});
export const voiceIssue = (code: string, status: number) => voiceJson({code}, status);
export const isVoiceLanguage = (value: unknown): value is VoiceLanguage => value === 'ar' || value === 'en';
export const mediaType = (value: string | null) => value?.split(';', 1)[0].trim().toLowerCase();

export function guardVoicePost(owner: VoiceOwner, env: VoiceEnvironment, handle: (request: Request, ownerId: string) => Promise<Response>) {
  return async (request: Request) => {
    const expected = env.MARED_APP_URL || new URL(request.url).origin;
    const site = request.headers.get('sec-fetch-site');
    if (request.headers.get('origin') !== expected || (site && site !== 'same-origin')) {
      return voiceIssue('unauthorized', 403);
    }
    try {
      const ownerId = await owner();
      if (!ownerId) return voiceIssue('unauthorized', 401);
      return await handle(request, ownerId);
    } catch {
      return voiceIssue('unavailable', 503);
    }
  };
}

// Bound actual bytes even when Content-Length is absent or incorrect. A fresh
// Response lets the platform parse the bounded body with its multipart parser.
export async function readVoiceBody(request: Request, limit: number) {
  if (Number(request.headers.get('content-length')) > limit) return null;
  if (!request.body) return new Response(null, {headers:request.headers});
  const reader = request.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new Response(new Blob(chunks), {headers:request.headers});
}
