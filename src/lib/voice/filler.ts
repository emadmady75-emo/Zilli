import { attemptBefore, createEdgeRenderer, primaryEdgeVoice, type EdgeRenderer } from './tts.ts';
import { isVoiceLanguage, voiceHeaders, voiceIssue, type VoiceEnvironment } from './request.ts';

const phrases = {
  ar: ['اممم...', 'ثانية...', 'آه...'],
  en: ['Hmm...', "Let's see...", 'Right...'],
} as const;
const cacheControl = 'public, max-age=604800, immutable';
const timeoutMs = 5_000;
const retryMs = 60_000;
const clipMaxBytes = 128 * 1024;

type Clip = {
  audio: Promise<Uint8Array<ArrayBuffer> | null>;
  retryAt: number;
};

export function createFillerHandler({env = process.env, edge = createEdgeRenderer()}: {
  env?: VoiceEnvironment; edge?: EdgeRenderer;
} = {}) {
  // Exactly twelve possible entries per process. The promise also coalesces cold requests.
  const cache = new Map<string, Clip>();
  return async (request: Request) => {
    const query = new URL(request.url).searchParams;
    const lang = query.get('lang');
    const gender = query.get('gender');
    const idx = query.get('idx');
    const check = query.get('check') === 'primary';
    if (query.size !== 3 || query.getAll('lang').length !== 1 || query.getAll('gender').length !== 1 ||
        !isVoiceLanguage(lang) || (gender !== 'male' && gender !== 'female') ||
        (idx !== '0' && idx !== '1' && idx !== '2' && !check)) return voiceIssue('invalid', 400);

    const voice = primaryEdgeVoice(env, lang, gender);
    if (!voice) return new Response(null, {status:204, headers:voiceHeaders});
    const headers = {...voiceHeaders, 'X-Zilli-TTS-Provider':'edge_tts', 'X-Zilli-TTS-Voice':voice};
    // Only the immutable clip is cacheable, not the runtime provider decision.
    if (check) return new Response(null, {status:204, headers});

    const key = `${lang}:${gender}:${idx}`;
    let entry = cache.get(key);
    if (!entry || performance.now() >= entry.retryAt) {
      const text = phrases[lang][Number(idx)];
      // Shared work has its own deadline; one disconnected client cannot cancel it.
      const current: Clip = {
        retryAt: Infinity,
        audio: attemptBefore(new AbortController().signal, performance.now() + timeoutMs,
          signal => edge({text, voice}, signal)).then(audio => {
            if (!audio.byteLength || audio.byteLength > clipMaxBytes) throw new Error('Invalid filler size');
            return audio;
          }).catch(() => {
            current.retryAt = performance.now() + retryMs;
            return null;
          }),
      };
      cache.set(key, current);
      entry = current;
    }
    const audio = await entry.audio;
    return audio ? new Response(audio, {headers:{...headers, 'Content-Type':'audio/mpeg', 'Cache-Control':cacheControl}})
      : voiceIssue('unavailable', 503);
  };
}
