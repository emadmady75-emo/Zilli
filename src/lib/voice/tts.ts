import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { geminiSpeech, resolveGeminiTtsModel } from './gemini-tts.ts';
import { guardVoicePost, isVoiceLanguage, mediaType, readVoiceBody, voiceHeaders, voiceIssue } from './request.ts';
import type { VoiceEnvironment, VoiceFetcher, VoiceLanguage, VoiceOwner } from './request.ts';
import { sanitizeSpeechText } from './speech-text.ts';
import { findVoicePreset, maxVoicePreviewBytes, resolveVoicePreset, type VoicePreset } from './voices.ts';

export { sanitizeSpeechText } from './speech-text.ts';

type Gender = 'male' | 'female';
type Speech = { text: string; language: VoiceLanguage; companionGender: Gender };
type SpeechInput = Partial<Speech> & {purpose?: unknown; voicePreset?: unknown};
type ReadVoiceSettings = (ownerId: string, signal: AbortSignal) => Promise<{companion_gender: Gender; voice_preset: string | null} | null>;
type EdgeVoice = (typeof edgeVoices)[VoiceLanguage][Gender];
type Audio = Uint8Array<ArrayBuffer>;
export type EdgeRenderer = (input: {text: string; voice: EdgeVoice}, signal: AbortSignal) => Promise<Audio>;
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
const listenGeminiBudgetMs = 8_000;
const settingsBudgetMs = 1_500;
const edgePrimaryBudgetMs = 5_000;
const fallbackReserveMs = 2_000;
type ServerProvider = 'elevenlabs' | 'gemini_tts' | 'edge_tts';
const providerHeaders = (provider: ServerProvider | 'browser_fallback') => ({
  ...voiceHeaders, 'X-Zilli-TTS-Provider':provider,
});
const fallback = () => Response.json({fallback:'browser_speech'}, {headers:providerHeaders('browser_fallback')});
const previewText = {ar:'أهلاً، ده صوتي. إيه رأيك؟', en:'Hi, this is my voice. What do you think?'};
const isGender = (value: unknown): value is Gender => value === 'male' || value === 'female';

function speechConfig(env: VoiceEnvironment) {
  const elevenKey = env.ELEVENLABS_API_KEY?.trim();
  const geminiKey = env.GEMINI_API_KEY?.trim();
  const geminiModel = resolveGeminiTtsModel(env.GEMINI_TTS_MODEL);
  const providers: ServerProvider[] = [];
  // Preserve the original explicit, exclusive overrides even if keys are set.
  const legacy = env.VOICE_TTS_PROVIDER?.trim();
  if (legacy === 'edge') providers.push('edge_tts');
  else if (legacy !== 'browser') {
    if (elevenKey) providers.push('elevenlabs');
    const geminiReady = !!(geminiKey && geminiModel);
    const geminiFirst = env.VOICE_TTS_PRIMARY?.trim() === 'gemini_tts';
    if (geminiFirst && geminiReady) providers.push('gemini_tts');
    providers.push('edge_tts');
    if (!geminiFirst && geminiReady) providers.push('gemini_tts');
  }
  return {providers, elevenKey, geminiKey, geminiModel} as const;
}

export function primaryEdgeVoice(env: VoiceEnvironment, language: VoiceLanguage, gender: Gender) {
  return speechConfig(env).providers[0] === 'edge_tts' ? edgeVoices[language][gender] : undefined;
}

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

export async function attemptBefore<T>(parent: AbortSignal, endsAt: number, run: (signal: AbortSignal) => Promise<T>) {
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

export function createSpeakHandler({owner, readSettings, env = process.env, edge = createEdgeRenderer(), fetcher = fetch, timeoutMs = totalBudgetMs}: {
  owner: VoiceOwner; readSettings?: ReadVoiceSettings; env?: VoiceEnvironment; edge?: EdgeRenderer; fetcher?: VoiceFetcher; timeoutMs?: number;
}) {
  const audioResponse = (audio: Audio, provider: ServerProvider, voice: EdgeVoice) => new Response(audio, {
    headers:{...providerHeaders(provider), 'Content-Type':provider === 'gemini_tts' ? 'audio/wav' : 'audio/mpeg',
      ...(provider === 'edge_tts' ? {'X-Zilli-TTS-Voice':voice} : {})},
  });
  return guardVoicePost(owner, env, async (request, ownerId) => {
    if (mediaType(request.headers.get('content-type')) !== 'application/json') return voiceIssue('invalid', 415);
    let input: SpeechInput | null;
    try {
      const body = await readVoiceBody(request, 64 * 1024);
      if (!body) return voiceIssue('invalid', 413);
      input = await body.json();
    } catch {
      return voiceIssue('invalid', 400);
    }
    if (!input || typeof input !== 'object' || !isVoiceLanguage(input.language) || !isGender(input.companionGender)
        || (input.purpose !== undefined && input.purpose !== 'listen' && input.purpose !== 'preview')) {
      return voiceIssue('invalid', 400);
    }
    const {language,purpose} = input;
    let companionGender = input.companionGender;
    let text: string;
    let preset: VoicePreset | undefined;
    // All attempts share one deadline and preceding providers leave a reserve for their fallback.
    const endsAt = performance.now() + timeoutMs;
    const scaled = (ms: number) => Math.min(ms, ms * timeoutMs / totalBudgetMs);
    if (purpose === 'preview') {
      if (Object.hasOwn(input,'text') || !(preset = findVoicePreset(companionGender,input.voicePreset))) return voiceIssue('invalid',400);
      text = previewText[language];
    } else {
      if (typeof input.text !== 'string' || !input.text.trim() || [...input.text].length > 4000) return voiceIssue('invalid',400);
      text = sanitizeSpeechText(input.text);
      if (!/[\p{L}\p{N}]/u.test(text)) return new Response(null, {status:204, headers:voiceHeaders});
      if (purpose === 'listen') {
        if (!readSettings) return voiceIssue('unavailable',503);
        const settings = await attemptBefore(request.signal, performance.now() + scaled(settingsBudgetMs), signal => readSettings(ownerId,signal));
        if (!isGender(settings?.companion_gender)) return voiceIssue('unavailable',503);
        companionGender = settings.companion_gender;
        preset = resolveVoicePreset(companionGender,settings.voice_preset);
      }
    }
    const {providers:classicProviders, elevenKey, geminiKey, geminiModel} = speechConfig(env);
    const geminiProviders: ServerProvider[] = geminiKey && geminiModel ? ['gemini_tts'] : [];
    // Only the selected voice is a valid preview. Listen may use a different engine;
    // classic call traffic keeps its existing ordered provider selection.
    const providers = purpose === 'preview' ? geminiProviders
      : purpose === 'listen' ? [...geminiProviders,'edge_tts' as const] : classicProviders;
    const speech = {text, language, companionGender, preset};
    const voice = edgeVoices[language][companionGender];
    const audioLimit = purpose === 'preview' ? maxVoicePreviewBytes : maxAudioBytes;
    for (const [index, provider] of providers.entries()) {
      if (request.signal.aborted) break;
      const hasFallback = index < providers.length - 1;
      const budget = provider === 'elevenlabs' ? elevenBudgetMs
        : provider === 'gemini_tts' ? (purpose ? listenGeminiBudgetMs : geminiBudgetMs) : hasFallback ? edgePrimaryBudgetMs : totalBudgetMs;
      const deadlineAt = Math.min(endsAt - (hasFallback ? scaled(fallbackReserveMs) : 0), performance.now() + scaled(budget));
      try {
        const audio = await attemptBefore(request.signal, deadlineAt, signal => {
          if (provider === 'elevenlabs' && elevenKey) return elevenSpeech(speech, elevenKey, env, fetcher, signal);
          if (provider === 'gemini_tts' && geminiKey && geminiModel) return geminiSpeech(speech, geminiKey, geminiModel, fetcher, signal, audioLimit);
          return edge({text, voice}, signal);
        });
        if (audio.byteLength > 0 && audio.byteLength <= audioLimit) return audioResponse(audio, provider, voice);
      } catch {
        // Continue without surfacing provider errors, text or credentials.
      }
    }
    return purpose === 'preview' ? voiceIssue('unavailable',503) : fallback();
  });
}
