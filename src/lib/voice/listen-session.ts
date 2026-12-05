import type { Gender, Language } from '../preferences.ts';

export type MessageListenInput = {
  messageId: string;
  text: string;
  language: Language;
  companionGender: Gender;
  voicePreset: string;
  pausable?: boolean;
};
export type MessageListenPhase = 'loading' | 'playing' | 'paused' | 'retry' | 'failed';
export type MessageListenState = {messageId: string; phase: MessageListenPhase; duration?: number; canPause?: boolean} | null;

type SpeechCallbacks = {start: () => void; end: () => void; fail: () => void};
type ListenOptions = {
  audio: Pick<HTMLAudioElement, 'src' | 'play' | 'pause' | 'removeAttribute' | 'load' | 'onended' | 'onerror' | 'onloadedmetadata' | 'currentSrc' | 'duration' | 'readyState'>;
  onState: (state: MessageListenState) => void;
  render?: typeof requestMessageListenAudio;
  speak?: (input: MessageListenInput, callbacks: SpeechCallbacks) => (() => void) | null;
  createUrl?: (blob: Blob) => string;
  revokeUrl?: (url: string) => void;
};

const CACHE_LIMIT = 25;
const SPEAK_TIMEOUT_MS = 18_000;
const BROWSER_START_TIMEOUT_MS = 5_000;
// Use the same (unmuted) element for the gesture and the reply, as in Calls.
const SILENT_WAV = 'data:audio/wav;base64,UklGRiwAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQgAAAAAAAAAAAAAAA==';

class ListenDenied extends Error {}

export async function requestMessageListenAudio(
  {text, language, companionGender}: MessageListenInput, parent: AbortSignal, request = fetch,
): Promise<Blob | null> {
  const abort = new AbortController();
  const cancel = () => abort.abort();
  if (parent.aborted) cancel();
  else parent.addEventListener('abort', cancel, {once: true});
  const timeout = setTimeout(cancel, SPEAK_TIMEOUT_MS);
  try {
    abort.signal.throwIfAborted();
    const response = await request('/api/voice/speak', {
      method: 'POST', headers: {'Content-Type': 'application/json'}, signal: abort.signal, cache: 'no-store',
      body: JSON.stringify({text, language, companionGender, purpose: 'listen'}),
    });
    abort.signal.throwIfAborted();
    if ([400, 401, 403, 413, 415].includes(response.status)) throw new ListenDenied();
    const mime = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
    if (!response.ok || (mime !== 'audio/wav' && mime !== 'audio/mpeg')) return null;
    const blob = await response.blob();
    abort.signal.throwIfAborted();
    if (!blob.size) return null;
    return blob.type === mime ? blob : blob.slice(0, blob.size, mime);
  } finally {
    clearTimeout(timeout);
    parent.removeEventListener('abort', cancel);
  }
}

type Attempt = {
  input: MessageListenInput;
  key: string;
  signal: AbortController;
  cancelSpeech?: () => void;
  phase: MessageListenPhase;
  duration?: number;
  retry?: 'audio' | 'browser';
};

export function createMessageListenSession({
  audio, onState, render = requestMessageListenAudio, speak,
  createUrl = blob => URL.createObjectURL(blob), revokeUrl = url => URL.revokeObjectURL(url),
}: ListenOptions) {
  const cache = new Map<string, string>();
  let active: Attempt | undefined;

  function clearAudio() {
    audio.onended = null;
    audio.onerror = null;
    audio.onloadedmetadata = null;
    audio.pause();
    if (audio.src) {audio.removeAttribute('src'); audio.load();}
  }
  function stop(notify = true) {
    const previous = active;
    active = undefined;
    previous?.signal.abort();
    previous?.cancelSpeech?.();
    clearAudio();
    if (notify) onState(null);
  }
  function update(attempt: Attempt, phase: MessageListenPhase) {
    if (active !== attempt) return;
    attempt.phase = phase;
    onState({messageId: attempt.input.messageId, phase, ...(attempt.duration===undefined?{}:{duration:attempt.duration}),
      ...(attempt.input.pausable&&audio.src===cache.get(attempt.key)?{canPause:true}:{})});
  }
  function remove(key: string) {
    const url = cache.get(key);
    if (url) revokeUrl(url);
    cache.delete(key);
  }
  function shutdown(notify = true) {
    stop(notify);
    for (const key of cache.keys()) remove(key);
  }
  function browserSpeech(attempt: Attempt) {
    if (active !== attempt) return;
    attempt.duration = undefined; // Browser speech does not report its total duration.
    clearAudio();
    let finished = false;
    let cancelOutput: (() => void) | null | undefined;
    const startDeadline = setTimeout(fail, BROWSER_START_TIMEOUT_MS);
    function cancel() {
      finished = true;
      clearTimeout(startDeadline);
      cancelOutput?.();
      cancelOutput = undefined;
    }
    function fail() {
      if (finished || active !== attempt) return;
      cancel();
      if (attempt.retry === 'browser' || attempt.phase === 'playing') update(attempt, 'failed');
      else {attempt.retry = 'browser'; update(attempt, 'retry');}
    }
    attempt.cancelSpeech = cancel;
    try {
      cancelOutput = speak?.(attempt.input, {
        start: () => {
          if (finished) return;
          clearTimeout(startDeadline);
          update(attempt, 'playing');
        },
        end: () => {if (!finished && active === attempt) stop();},
        fail,
      });
      if (finished) cancel();
      else if (!cancelOutput) {cancel(); update(attempt, 'failed');}
    } catch {
      cancel();
      update(attempt, 'failed');
    }
  }
  function play(attempt: Attempt, url: string) {
    if (active !== attempt) return;
    if (audio.src!==url) audio.src = url;
    audio.onloadedmetadata = () => {
      if (active!==attempt || audio.currentSrc!==url || audio.readyState<1) return;
      if (Number.isFinite(audio.duration) && audio.duration>0) {
        attempt.duration=audio.duration;
        update(attempt,attempt.phase);
      }
    };
    audio.onended = () => {if (active === attempt && audio.src === url) stop();};
    function unavailable(error?: unknown) {
      if (active !== attempt || audio.src !== url) return;
      if (error instanceof Error && error.name === 'NotAllowedError' && attempt.retry !== 'audio') {
        clearAudio();
        attempt.retry = 'audio';
        update(attempt, 'retry');
      } else {
        clearAudio();
        remove(attempt.key);
        attempt.retry = undefined;
        browserSpeech(attempt);
      }
    }
    audio.onerror = () => unavailable();
    try {
      void audio.play().then(() => {if (audio.src === url) update(attempt, 'playing');}, unavailable);
    } catch (error) {unavailable(error);}
  }
  async function synthesize(attempt: Attempt) {
    let blob: Blob | null;
    try {
      blob = await render(attempt.input, attempt.signal.signal);
    } catch (error) {
      if (active !== attempt) return;
      if (error instanceof ListenDenied) {
        clearAudio();
        update(attempt, 'failed');
        return;
      }
      blob = null;
    }
    if (active !== attempt) return;
    if (!blob) {browserSpeech(attempt); return;}
    try {
      const url = createUrl(blob);
      cache.set(attempt.key, url);
      if (cache.size > CACHE_LIMIT) remove(cache.keys().next().value!);
      play(attempt, url);
    } catch {browserSpeech(attempt);}
  }
  function toggle(input: MessageListenInput) {
    if (!input.text) return;
    const key = `${input.messageId}:${input.voicePreset}:${input.language}`;
    const previous = active?.key === key ? active : undefined;
    const available=previous&&input.pausable?cache.get(key):undefined;
    if (previous && available && audio.src===available) {
      if (previous.phase==='playing') {audio.pause();update(previous,'paused');return;}
      if (previous.phase==='paused') {update(previous,'loading');play(previous,available);return;}
    }
    if (previous?.phase === 'loading' || previous?.phase === 'playing') {stop(); return;}
    const retry = previous?.phase === 'retry' ? previous.retry : undefined;
    stop(false);
    const attempt: Attempt = {input, key, signal: new AbortController(), phase: 'loading', retry};
    active = attempt;
    update(attempt, 'loading');
    if (retry === 'browser') {browserSpeech(attempt); return;}
    const cached = cache.get(key);
    if (cached) {
      cache.delete(key);
      cache.set(key, cached);
      play(attempt, cached);
      return;
    }
    audio.src = SILENT_WAV;
    // Must run synchronously in the click handler, before any network await.
    try {void audio.play().catch(() => {});} catch {/* offer a playback retry if needed */}
    void synthesize(attempt);
  }
  return {toggle, stop, shutdown};
}
