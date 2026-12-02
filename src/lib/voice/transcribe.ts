import { guardVoicePost, isVoiceLanguage, mediaType, readVoiceBody, voiceIssue, voiceJson } from './request.ts';
import type { VoiceEnvironment, VoiceFetcher, VoiceOwner } from './request.ts';

const maxAudioBytes = 10 * 1024 * 1024;
const maxMultipartBytes = maxAudioBytes + 64 * 1024;
const extensions: ReadonlyMap<string, string> = new Map([
  ['audio/webm', 'webm'], ['audio/mp4', 'mp4'], ['audio/ogg', 'ogg'], ['audio/wav', 'wav'], ['audio/x-wav', 'wav'],
]);
const groqEndpoint = 'https://api.groq.com/openai/v1/audio/transcriptions';
const arabicPrompt = 'حوار مصري عامي طبيعي، بعلامات ترقيم خفيفة.';
export type WhisperPersona = {nickname:string;companionName:string;userGender:'male'|'female';companionGender:'male'|'female'};

export function egyptianWhisperPrompt(persona?: WhisperPersona | null) {
  if (!persona) return arabicPrompt;
  const name = (value:string) => Array.from(value.replace(/[^\p{L}\p{M}\p{N} ]+/gu,' ').replace(/\s+/gu,' ').trim()).slice(0,28).join('');
  const nickname = name(persona.nickname), companion = name(persona.companionName);
  if (!nickname || !companion) return arabicPrompt;
  const state = persona.userGender==='female'?'كويسة':'كويس';
  const check = persona.companionGender==='female'?'طمنيني عليكي':'طمني عليك';
  return `محادثة بالعامية المصرية بين ${nickname} و${companion}. إزيك يا ${companion}، أخبارك إيه؟ أنا ${state} الحمد لله، ${check}.`;
}

type Segment = { no_speech_prob?: unknown; avg_logprob?: unknown; end?: unknown };
type GroqResult = { text?: unknown; duration?: unknown; segments?: unknown };
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function transcription(result: GroqResult) {
  if (!result || typeof result.text !== 'string') throw new Error('Invalid transcription response');
  const text = result.text.trim();
  const segments: (Segment | null)[] | undefined = Array.isArray(result.segments) ? result.segments : undefined;
  // Use Whisper's joint no-speech/low-confidence heuristic, never a phrase blacklist.
  const silent = segments?.every(segment => finite(segment?.no_speech_prob) && segment.no_speech_prob > 0.6
    && finite(segment.avg_logprob) && segment.avg_logprob < -1);
  if (!text || silent) return {text:'', durationMs:undefined};
  const seconds = finite(result.duration) && result.duration >= 0 ? result.duration : segments?.reduce(
    (end, segment) => finite(segment?.end) ? Math.max(end, segment.end) : end, 0,
  ) ?? 0;
  return {text, durationMs:Math.round(seconds * 1000)};
}

export function createTranscribeHandler({owner, loadPersona, env = process.env, fetcher = fetch}: {
  owner: VoiceOwner; loadPersona?: (id:string,signal:AbortSignal)=>Promise<WhisperPersona|null>;
  env?: VoiceEnvironment; fetcher?: VoiceFetcher;
}) {
  return guardVoicePost(owner, env, async (request,ownerId) => {
    if (mediaType(request.headers.get('content-type')) !== 'multipart/form-data') return voiceIssue('invalid', 415);
    let form: FormData;
    try {
      const body = await readVoiceBody(request, maxMultipartBytes);
      if (!body) return voiceIssue('audio_too_large', 413);
      form = await body.formData();
    } catch {
      return voiceIssue('invalid', 400);
    }
    const files = form.getAll('audio');
    const hints = form.getAll('language');
    const audio = files[0];
    const language = hints[0];
    if (files.length !== 1 || !(audio instanceof File) || !audio.size || hints.length > 1
      || (language !== undefined && !isVoiceLanguage(language))) return voiceIssue('invalid', 400);
    if (audio.size > maxAudioBytes) return voiceIssue('audio_too_large', 413);
    const mime = mediaType(audio.type) ?? '';
    const extension = extensions.get(mime);
    if (!extension) return voiceIssue('invalid', 415);
    const key = env.GROQ_API_KEY?.trim();
    if (!key) return voiceIssue('unavailable', 503);

    const body = new FormData();
    body.set('file', audio.slice(0, audio.size, mime), `recording.${extension}`);
    body.set('model', 'whisper-large-v3-turbo');
    body.set('response_format', 'verbose_json');
    body.set('timestamp_granularities[]', 'segment');
    if (language) body.set('language', language);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);
    try {
      if (language === 'ar') {
        const profileSignal=AbortSignal.any([signal,AbortSignal.timeout(1200)]);
        const persona=await loadPersona?.(ownerId,profileSignal).catch(()=>null);
        body.set('prompt',egyptianWhisperPrompt(persona));
      }
      signal.throwIfAborted();
      const upstream = await fetcher(groqEndpoint, {
        method:'POST', headers:{Authorization:`Bearer ${key}`}, body, signal, redirect:'error',
      });
      if (!upstream.ok) {
        void upstream.body?.cancel().catch(() => {});
        return voiceIssue('transcription_failed', 502);
      }
      return voiceJson(transcription(await upstream.json()));
    } catch {
      return voiceIssue('transcription_failed', 502);
    }
  });
}
