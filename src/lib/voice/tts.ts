import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { guardVoicePost, isVoiceLanguage, mediaType, readVoiceBody, voiceHeaders, voiceIssue, voiceJson } from './request.ts';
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
const fallback = () => voiceJson({fallback:'browser_speech'});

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

function deadline(parent: AbortSignal, timeoutMs: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('Speech deadline exceeded', 'TimeoutError')), timeoutMs);
  return {signal:AbortSignal.any([parent, controller.signal]), clear:() => clearTimeout(timer)};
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

export function createSpeakHandler({owner, env = process.env, edge = createEdgeRenderer(), fetcher = fetch, timeoutMs = 5000}: {
  owner: VoiceOwner; env?: VoiceEnvironment; edge?: EdgeRenderer; fetcher?: VoiceFetcher; timeoutMs?: number;
}) {
  const audioResponse = (audio: Audio) => new Response(audio, {headers:{...voiceHeaders, 'Content-Type':'audio/mpeg'}});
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

    // At most five seconds of provider work, not five seconds per provider.
    const total = deadline(request.signal, timeoutMs);
    try {
      const key = env.ELEVENLABS_API_KEY?.trim();
      if (key && env.VOICE_TTS_PROVIDER !== 'edge') {
        const paid = deadline(total.signal, Math.ceil(timeoutMs / 2));
        try {
          const audio = await abortable(paid.signal, () => elevenSpeech({text, language, companionGender}, key, env, fetcher, paid.signal));
          return audioResponse(audio);
        } catch {
          // A paid provider failure still leaves the remainder of the deadline for Edge.
        } finally {
          paid.clear();
        }
      }
      const audio = await abortable(total.signal, () => edge({text, voice:edgeVoices[language][companionGender]}, total.signal));
      if (audio.byteLength > 0 && audio.byteLength <= maxAudioBytes) return audioResponse(audio);
    } catch {
      // Deliberately do not surface provider errors, text or credentials.
    } finally {
      total.clear();
    }
    return fallback();
  });
}
