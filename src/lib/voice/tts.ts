import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { geminiSpeech, resolveGeminiTtsModel } from './gemini-tts.ts';
import { guardVoicePost, isVoiceLanguage, mediaType, readVoiceBody, voiceHeaders, voiceIssue } from './request.ts';
import type { VoiceEnvironment, VoiceFetcher, VoiceLanguage, VoiceOwner } from './request.ts';
import { sanitizeSpeechText } from './speech-text.ts';

export { sanitizeSpeechText } from './speech-text.ts';

type Gender = 'male' | 'female';
type Speech = { text: string; language: VoiceLanguage; companionGender: Gender };
type EdgeVoice = (typeof edgeVoices)[VoiceLanguage][Gender];
type Audio = Uint8Array<ArrayBuffer>;
type EdgeRenderer = (input: {text: string; voice: EdgeVoice}, signal: AbortSignal) => Promise<Audio>;
type EdgeClient = Pick<MsEdgeTTS, 'setMetadata' | 'close'> & {
  toStream: (text: string) => Pick<ReturnType<MsEdgeTTS['toStream']>, 'audioStream'>;
};

const edgeVoices = {
  ar: {female:'ar-EG-SalmaNeural', male:'ar-EG-ShakirNeural'},
  en: {female:'en-US-AriaNeural', male:'en-US-AndrewNeural'},
} as const;
const elevenDefaults = {female:'OZ0L6eISlOejga3XjDFt', male:'gOupLcAkjEnguROwi4oS'};
const maxAudioBytes = 4 * 1024 * 1024;
const totalBudgetMs = 13_000;
const elevenBudgetMs = 2_500;
const geminiBudgetMs = 8_500;
const edgeReserveMs = 2_000;
const providerHeaders = (provider: 'elevenlabs' | 'gemini_tts' | 'edge_tts' | 'browser_fallback') => ({
  ...voiceHeaders, 'X-Zilli-TTS-Provider':provider,
});
const fallback = () => Response.json({fallback:'browser_speech'}, {headers:providerHeaders('browser_fallback')});

async function abortable<T>(signal: AbortSignal, run: () => Promise<T>) {
  signal.throwIfAborted();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {onAbort = () => reject(signal.reason);});
  signal.addEventListener('abort', onAbort, {once:true});
  try {
    return await Promise.race([aborted, Promise.resolve().then(() => {
      signal.throwIfAborted();
      return run();
    })]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

const speechTimeout = () => new DOMException('Speech deadline exceeded', 'TimeoutError');

function deadline(parent: AbortSignal, endsAt: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(speechTimeout()), Math.max(0, Math.ceil(endsAt - performance.now())));
  return {signal:AbortSignal.any([parent, controller.signal]), clear:() => clearTimeout(timer)};
}

async function attemptBefore(parent: AbortSignal, endsAt: number, run: (signal: AbortSignal) => Promise<Audio>) {
  if (performance.now() >= endsAt) throw speechTimeout();
  const attempt = deadline(parent, endsAt);
  try {
    const result = await abortable(attempt.signal, () => run(attempt.signal));
    if (performance.now() >= endsAt) throw speechTimeout();
    return result;
  } finally {
    attempt.clear();
  }
}

async function collectAudio(stream: AsyncIterable<Uint8Array>): Promise<Audio> {
  let size = 0;
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > maxAudioBytes) throw new Error('Audio too large');
    chunks.push(chunk);
  }
  if (!size) throw new Error('Empty audio');
  const audio = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    audio.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return audio;
}

const xmlEntities: Record<string, string> = {'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&apos;'};

export function createEdgeRenderer(makeClient: () => EdgeClient = () => new MsEdgeTTS({
  connectionTimeoutMs:5000, synthesisTimeoutMs:5000,
})): EdgeRenderer {
  return async ({text, voice}, signal) => {
    signal.throwIfAborted();
    const client = makeClient();
    try {
      return await abortable(signal, async () => {
        await client.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
        signal.throwIfAborted();
        // The library interpolates this into SSML. Send spoken text, never raw markup.
        const {audioStream} = client.toStream(text.replace(/[&<>"']/g, c => xmlEntities[c]));
        return collectAudio(audioStream);
      });
    } finally {
      client.close();
    }
  };
}

async function* readAudioStream(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  let complete = false;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) {
        complete = true;
        break;
      }
      yield value;
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function elevenSpeech(input: Speech, key: string, env: VoiceEnvironment, fetcher: VoiceFetcher, signal: AbortSignal) {
  const {text, language, companionGender} = input;
  const gender = companionGender.toUpperCase();
  const configured = env[`ELEVENLABS_VOICE_ID_${language.toUpperCase()}_${gender}`]?.trim()
    || env[`ELEVENLABS_VOICE_ID_${gender}`]?.trim();
  const voice = configured || elevenDefaults[companionGender];
  if (!/^[a-zA-Z0-9]{20}$/.test(voice)) throw new Error('Invalid voice configuration');
  const response = await fetcher(`https://api.elevenlabs.io/v1/text-to-speech/${voice}?output_format=mp3_44100_128`, {
    method:'POST', redirect:'error', signal,
    headers:{'xi-api-key':key, 'Content-Type':'application/json', Accept:'audio/mpeg'},
    body:JSON.stringify({text, model_id:'eleven_flash_v2_5', language_code:language}),
  });
  if (!response.ok || mediaType(response.headers.get('content-type')) !== 'audio/mpeg' || !response.body
      || Number(response.headers.get('content-length')) > maxAudioBytes) {
    void response.body?.cancel().catch(() => {});
    throw new Error('No ElevenLabs audio');
  }
  return collectAudio(readAudioStream(response.body));
}

export function createSpeakHandler({owner, env = process.env, edge = createEdgeRenderer(), fetcher = fetch, timeoutMs = totalBudgetMs}: {
  owner: VoiceOwner; env?: VoiceEnvironment; edge?: EdgeRenderer; fetcher?: VoiceFetcher; timeoutMs?: number;
}) {
  const audioResponse = (audio: Audio, provider: 'elevenlabs' | 'gemini_tts' | 'edge_tts') => new Response(audio, {
    headers:{...providerHeaders(provider), 'Content-Type':provider === 'gemini_tts' ? 'audio/wav' : 'audio/mpeg'},
  });
  return guardVoicePost(owner, env, async request => {
    if (mediaType(request.headers.get('content-type')) !== 'application/json') return voiceIssue('invalid', 415);
    let input: Partial<Speech> | null;
    try {
      const body = await readVoiceBody(request, 64 * 1024);
      if (!body) return voiceIssue('invalid', 413);
      input = await body.json();
    } catch {
      return voiceIssue('invalid', 400);
    }
    if (!input || typeof input.text !== 'string' || !input.text.trim() || [...input.text].length > 4000
        || !isVoiceLanguage(input.language) || (input.companionGender !== 'male' && input.companionGender !== 'female')) {
      return voiceIssue('invalid', 400);
    }
    const {language, companionGender} = input;
    const text = sanitizeSpeechText(input.text);
    if (!/[\p{L}\p{N}]/u.test(text)) return new Response(null, {status:204, headers:voiceHeaders});
    if (env.VOICE_TTS_PROVIDER === 'browser' || request.signal.aborted) return fallback();

    // All attempts share one absolute end time. Remote speech may not run into Edge's reserve.
    const endsAt = performance.now() + timeoutMs;
    const scaled = (ms: number) => Math.min(ms, ms * timeoutMs / totalBudgetMs);
    const edgeStartBy = endsAt - scaled(edgeReserveMs);
    const speech = {text, language, companionGender};
    const edgeOnly = env.VOICE_TTS_PROVIDER === 'edge';
    try {
      const key = env.ELEVENLABS_API_KEY?.trim();
      if (key && !edgeOnly) {
        try {
          const audio = await attemptBefore(request.signal, Math.min(edgeStartBy, performance.now() + scaled(elevenBudgetMs)),
            signal => elevenSpeech(speech, key, env, fetcher, signal));
          return audioResponse(audio, 'elevenlabs');
        } catch {
          // A paid provider failure leaves time for the next provider.
        }
      }
      const geminiKey = env.GEMINI_API_KEY?.trim();
      const geminiModel = resolveGeminiTtsModel(env.GEMINI_TTS_MODEL);
      if (geminiKey && geminiModel && !edgeOnly) {
        try {
          const audio = await attemptBefore(request.signal, Math.min(edgeStartBy, performance.now() + scaled(geminiBudgetMs)),
            signal => geminiSpeech(speech, geminiKey, geminiModel, fetcher, signal, maxAudioBytes));
          return audioResponse(audio, 'gemini_tts');
        } catch {
          // Unavailable Gemini audio still allows Edge if time remains.
        }
      }
      const audio = await attemptBefore(request.signal, endsAt,
        signal => edge({text, voice:edgeVoices[language][companionGender]}, signal));
      if (audio.byteLength > 0 && audio.byteLength <= maxAudioBytes) return audioResponse(audio, 'edge_tts');
    } catch {
      // Deliberately do not surface provider errors, text or credentials.
    }
    return fallback();
  });
}
