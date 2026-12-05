import { Buffer } from 'node:buffer';
import { mediaType } from './request.ts';
import type { VoiceFetcher, VoiceLanguage } from './request.ts';
import { resolveVoicePreset, type VoicePreset } from './voices.ts';

const legacyModel = 'gemini-2.5-flash-preview-tts';
const defaultModel = 'gemini-3.8-flash-lite-tts';
const wavHeaderBytes = 44;
const defaultSampleRate = 24000;

type Speech = {text: string; language: VoiceLanguage; companionGender: 'female' | 'male'; preset?: VoicePreset};
type GeminiResponse = {candidates?: {finishReason?: string; content?: {parts?: {
  inlineData?: {mimeType?: unknown; data?: unknown};
}[]}}[]};

async function readGeminiJson(response: Response, limit: number, signal: AbortSignal): Promise<GeminiResponse> {
  if (signal.aborted || !response.ok || mediaType(response.headers.get('content-type')) !== 'application/json'
      || Number(response.headers.get('content-length')) > limit || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new Error('No Gemini audio response');
  }
  const reader = response.body.getReader();
  const cancel = () => {void reader.cancel().catch(() => {});};
  signal.addEventListener('abort', cancel, {once:true});
  const decoder = new TextDecoder('utf-8', {fatal:true});
  let size = 0;
  let json = '';
  let complete = false;
  try {
    while (true) {
      const {done, value} = await reader.read();
      signal.throwIfAborted();
      if (done) {
        complete = true;
        return JSON.parse(json + decoder.decode());
      }
      size += value.byteLength;
      if (size > limit) throw new Error('Gemini response too large');
      json += decoder.decode(value, {stream:true});
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!complete) cancel();
    reader.releaseLock();
  }
}

function pcmSampleRate(mimeType: string) {
  const [type, ...params] = mimeType.toLowerCase().split(';').map(part => part.trim());
  const values = new Map<string, string>();
  for (const param of params) {
    const match = /^([a-z0-9_-]+)\s*=\s*([a-z0-9_-]+)$/.exec(param);
    if (!match || values.has(match[1])) throw new Error('Invalid Gemini audio metadata');
    values.set(match[1], match[2]);
  }
  const rate = values.get('rate') ?? String(defaultSampleRate);
  if (!['audio/l16','audio/pcm','audio/x-pcm'].includes(type)
      || (values.has('codec') && values.get('codec') !== 'pcm')
      || (values.has('channels') && values.get('channels') !== '1')
      || !/^\d{4,5}$/.test(rate) || Number(rate) < 8000 || Number(rate) > 48000) {
    throw new Error('Unsupported Gemini audio format');
  }
  return Number(rate);
}

function wrapPcmInWav(pcm: Buffer, sampleRate: number) {
  if (!pcm.byteLength || pcm.byteLength % 2) throw new Error('Incomplete Gemini PCM');
  const wav = Buffer.alloc(wavHeaderBytes + pcm.byteLength);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.byteLength - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); // PCM format chunk size
  wav.writeUInt16LE(1, 20); // uncompressed PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32); // bytes per sample frame
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(pcm.byteLength, 40);
  // Gemini's L16 variant is already signed little-endian PCM.
  wav.set(pcm, wavHeaderBytes);
  return wav;
}

export function resolveGeminiTtsModel(configured: string | undefined) {
  const model = configured?.trim() || defaultModel;
  return model === defaultModel || model === legacyModel ? model : null;
}

export async function geminiSpeech({text, language, companionGender, preset}: Speech, key: string,
  model: typeof defaultModel | typeof legacyModel, fetcher: VoiceFetcher, signal: AbortSignal, maxAudioBytes: number) {
  const dialect = language === 'ar'
    ? 'Speak naturally in warm, authentic modern Egyptian Arabic. Do not add Classical Arabic tanween or formal news-anchor intonation. Speak casually like a close friend on a phone call.'
    : 'Speak in natural, warm English, casually like a close friend on a phone call.';
  const style = preset ? `${dialect} ${preset.style}` : dialect;
  // The legacy model takes instructions in the prompt; 3.8 treats text as a verbatim transcript.
  const structured = model === defaultModel;
  const part = structured ? {text, speechMetadata:{style}} : {text:`${style} Read only the following text aloud:\n\n${text}`};
  const response = await fetcher(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method:'POST', redirect:'error', signal,
    headers:{'x-goog-api-key':key, 'Content-Type':'application/json', Accept:'application/json'},
    body:JSON.stringify({
      contents:[{parts:[part]}],
      generationConfig:{
        responseModalities:['AUDIO'],
        speechConfig:{voiceConfig:{prebuiltVoiceConfig:{voiceName:(preset ?? resolveVoicePreset(companionGender,null)).voiceName}}},
        ...(structured && {responseFormat:{audio:{mimeType:'AUDIO_L16', sampleRate:defaultSampleRate}}}),
      },
    }),
  });
  const pcmLimit = maxAudioBytes - wavHeaderBytes;
  const base64Limit = 4 * Math.ceil(pcmLimit / 3);
  const result = await readGeminiJson(response, base64Limit + 64 * 1024, signal);
  const candidate = result?.candidates?.[0];
  const audio = candidate?.content?.parts?.find(part => part.inlineData)?.inlineData;
  if ((candidate?.finishReason && candidate.finishReason !== 'STOP') || typeof audio?.mimeType !== 'string'
      || typeof audio.data !== 'string' || !audio.data.length || audio.data.length > base64Limit) {
    throw new Error('No supported Gemini audio');
  }
  const sampleRate = pcmSampleRate(audio.mimeType);
  const pcm = Buffer.from(audio.data, 'base64');
  if (pcm.byteLength > pcmLimit || pcm.toString('base64') !== audio.data) throw new Error('Invalid Gemini PCM');
  return wrapPcmInWav(pcm, sampleRate);
}
