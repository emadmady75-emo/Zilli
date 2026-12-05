import type { Gender, Language } from '../preferences.ts';
import { maxVoicePreviewBytes, type VoicePresetId } from './voices.ts';

export type VoicePreviewInput = {language: Language; companionGender: Gender; voicePreset: VoicePresetId};
export type VoicePreviewState = {voicePreset: VoicePresetId; phase: 'loading' | 'playing' | 'retry' | 'failed'} | null;

type PreviewOptions = {
  audio: Pick<HTMLAudioElement,'src'|'play'|'pause'|'removeAttribute'|'load'|'onended'|'onerror'>;
  onState: (state: VoicePreviewState) => void;
  render?: typeof requestVoicePreview;
  cache?: Map<string, Blob>;
  createUrl?: (blob: Blob) => string;
  revokeUrl?: (url: string) => void;
};

const samples = new Map<string, Blob>();
const maxSamples = 12; // six curated voices × two languages
const silentWav = 'data:audio/wav;base64,UklGRiwAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQgAAAAAAAAAAAAAAA==';

export async function requestVoicePreview(input: VoicePreviewInput, parent: AbortSignal, request = fetch) {
  const signal = AbortSignal.any([parent,AbortSignal.timeout(12_000)]);
  const {language,companionGender,voicePreset} = input;
  const response = await request('/api/voice/speak',{
    method:'POST',headers:{'Content-Type':'application/json'},cache:'no-store',signal,
    body:JSON.stringify({purpose:'preview',language,companionGender,voicePreset}),
  });
  if (!response.ok || response.headers.get('content-type')?.split(';',1)[0] !== 'audio/wav'
      || Number(response.headers.get('content-length')) > maxVoicePreviewBytes || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new Error('Voice preview unavailable');
  }
  const reader = response.body.getReader();
  const cancel = () => {void reader.cancel().catch(() => {});};
  signal.addEventListener('abort',cancel,{once:true});
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  let complete = false;
  try {
    signal.throwIfAborted();
    while (true) {
      const {done,value} = await reader.read();
      signal.throwIfAborted();
      if (done) {complete = true; break;}
      size += value.byteLength;
      if (size > maxVoicePreviewBytes) throw new Error('Voice preview too large');
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener('abort',cancel);
    if (!complete) cancel();
    reader.releaseLock();
  }
  if (!size) throw new Error('Empty voice preview');
  return new Blob(chunks,{type:'audio/wav'});
}

export function createVoicePreview({audio,onState,render = requestVoicePreview,cache = samples,
  createUrl = blob => URL.createObjectURL(blob),revokeUrl = url => URL.revokeObjectURL(url),
}: PreviewOptions) {
  type Attempt = {input: VoicePreviewInput; key: string; controller: AbortController; url?: string};
  let active: Attempt | undefined;
  function stop(notify = true) {
    const previous = active;
    active = undefined;
    if (previous) {
      previous.controller.abort();
      audio.onended = audio.onerror = null;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      if (previous.url) revokeUrl(previous.url);
    }
    if (notify) onState(null);
  }
  function play(attempt: Attempt, blob: Blob) {
    const {key,input:{voicePreset}} = attempt;
    function failed(error?: unknown) {
      if (active !== attempt) return;
      const blocked = error instanceof Error && error.name === 'NotAllowedError';
      stop(false);
      if (!blocked) cache.delete(key);
      onState({voicePreset,phase:blocked?'retry':'failed'});
    }
    try {
      const url = attempt.url = createUrl(blob);
      audio.src = url;
      audio.onended = () => {if (active === attempt) stop();};
      audio.onerror = () => failed();
      void audio.play().then(() => {
        if (active === attempt) onState({voicePreset,phase:'playing'});
      },failed);
    } catch (error) {failed(error);}
  }
  function toggle(input: VoicePreviewInput) {
    const {voicePreset,companionGender,language} = input;
    const key = `${companionGender}:${voicePreset}:${language}`;
    if (active?.key === key) {stop(); return;}
    stop(false);
    const attempt = active = {input,key,controller:new AbortController()};
    onState({voicePreset,phase:'loading'});
    const cached = cache.get(key);
    if (cached) {play(attempt,cached); return;}
    // A synchronous play on the same element unlocks audio on iOS Safari.
    audio.src = silentWav;
    try {void audio.play().catch(() => {});} catch {/* The cached result can be retried. */}
    void render(input,attempt.controller.signal).then(blob => {
      if (active !== attempt) return;
      cache.set(key,blob);
      if (cache.size > maxSamples) cache.delete(cache.keys().next().value!);
      play(attempt,blob);
    },() => {
      if (active !== attempt) return;
      stop(false);
      onState({voicePreset,phase:'failed'});
    });
  }
  return {toggle,clear:stop};
}
