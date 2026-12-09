import { sseData } from '../ai/sse.ts';
import { isVaultPlaceholder, vaultGate } from '../memory/vault.ts';
import type { Source } from '../ai/live-search.ts';
import type { Message } from '../supabase/types.ts';
import { MAX_AUDIO_BYTES } from './client.ts';

type Language = 'ar' | 'en';
type Gender = 'male' | 'female';
type ServerVoiceProvider = 'gemini_tts' | 'elevenlabs' | 'edge_tts';
export type VoiceProvider = ServerVoiceProvider | 'browser_fallback' | 'gemini_live';
type VoiceAudio = { blob: Blob; provider?: ServerVoiceProvider };
const SPEAK_TIMEOUT_MS = 18_000; // Allow the ~15s server waterfall to finish, with room for transfer.
const FILLER_TIMEOUT_MS = 8_000;
const MAX_FILLER_BYTES = 128 * 1024;
export type VoiceIssue = 'microphone' | 'unsupported' | 'recording' | 'clip' | 'transcribe' | 'private' | 'setup' | 'reply' | 'playback';
export class VoiceClientError extends Error {
  readonly code: VoiceIssue;
  constructor(code: VoiceIssue) {
    super(code);
    this.code = code;
  }
}

async function bounded<T>(ms: number, parent: AbortSignal | null, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const abort = new AbortController();
  const cancel = () => abort.abort();
  if (parent?.aborted) cancel();
  else parent?.addEventListener('abort', cancel, { once: true });
  const timeout = setTimeout(cancel, ms);
  try {
    abort.signal.throwIfAborted();
    const result = await work(abort.signal);
    abort.signal.throwIfAborted();
    return result;
  } finally {
    clearTimeout(timeout);
    parent?.removeEventListener('abort', cancel);
  }
}

const json = (data: object) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
function record(raw: unknown): Record<string, unknown> | null {
  return typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : null;
}
function messageFrom(raw: unknown, role: Message['role']): Message | null {
  const data = record(raw);
  if (!data || data.role !== role || typeof data.id !== 'string' || typeof data.content !== 'string' ||
    typeof data.mood_tag !== 'string' || typeof data.created_at !== 'string') return null;
  const { sessionText, sources, suggestions, provider, model, ...message } = data;
  return message as Message;
}

export function isPrivateSpeech(text: string) {
  // Transcription can insert a full stop or comma after a command's cue.
  const withoutSpokenPunctuation = text.replace(/[.!?؟,،؛;…]+\s*$/u, '').replace(/[.,،؛;]\s+/gu, ' ');
  return isVaultPlaceholder(text) || isVaultPlaceholder(withoutSpokenPunctuation) || !!vaultGate(text) || !!vaultGate(withoutSpokenPunctuation);
}

export async function requestTranscription(audio: Blob, language: Language, parent: AbortSignal, request = fetch) {
  if (!audio.size || audio.size > MAX_AUDIO_BYTES) throw new VoiceClientError('clip');
  const format = /^audio\/(webm|mp4|ogg|wav|x-wav)(;|$)/i.exec(audio.type)?.[1];
  if (!format) throw new VoiceClientError('recording');
  return bounded(22_000, parent, async signal => {
    const form = new FormData();
    form.set('audio', audio, `recording.${format === 'x-wav' ? 'wav' : format}`);
    form.set('language', language);
    const response = await request('/api/voice/transcribe', { method: 'POST', body: form, signal });
    if (!response.ok) throw new VoiceClientError(response.status === 413 ? 'clip' : 'transcribe');
    const data = record(await response.json());
    if (typeof data?.text !== 'string') throw new VoiceClientError('transcribe');
    return data.text.trim();
  });
}

function sourcesFrom(raw: unknown): Source[] {
  if (!Array.isArray(raw)) return [];
  const sources = new Map<string, Source>();
  for (const entry of raw.slice(0, 16)) {
    const source = record(entry);
    if (typeof source?.title !== 'string' || typeof source.url !== 'string') continue;
    try {
      const url = new URL(source.url);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) continue;
      sources.set(url.href, { title: source.title.trim().slice(0, 180) || url.hostname, url: url.href });
    } catch { /* not an absolute URL */ }
  }
  return [...sources.values()];
}

const privateIssue = (code: unknown) => typeof code === 'string' && /vault|private/i.test(code);
const replyIssue = (code:unknown):VoiceIssue => code==='voice_setup_required'?'setup':privateIssue(code)?'private':'reply';
export async function requestVoiceReply(
  fields: { messageId: string; callId: string; language: Language; content: string },
  parent: AbortSignal, onMessage: (message: Message) => void, request = fetch,
): Promise<{ text: string; sources: Source[] }> {
  if (isPrivateSpeech(fields.content)) throw new VoiceClientError('private');
  return bounded(58_000, parent, async signal => {
    const response = await request('/api/chat', {
      ...json({ ...fields, mode: 'message', channel: 'voice_call',
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Africa/Cairo', clientIsoTime: new Date().toISOString() }), signal,
    });
    if (!response.ok || !response.body || !response.headers.get('Content-Type')?.includes('text/event-stream')) {
      const issue = record(await response.json().catch(() => null));
      throw new VoiceClientError(replyIssue(issue?.code ?? issue?.error));
    }
    for await (const event of sseData(response.body)) {
      signal.throwIfAborted();
      const { type, data } = JSON.parse(event);
      if (type === 'error') throw new VoiceClientError(replyIssue(data?.code));
      if (type !== 'user' && type !== 'done') continue; // do not display or speak provisional deltas
      const message = messageFrom(data, type === 'user' ? 'user' : 'assistant');
      if (!message) throw new VoiceClientError('reply');
      if (isVaultPlaceholder(message.content)) throw new VoiceClientError('private');
      if (type === 'user') { onMessage(message); continue; }
      const text = typeof data.sessionText === 'string' && data.sessionText.trim() ? data.sessionText : message.content;
      if (isPrivateSpeech(text)) throw new VoiceClientError('private');
      onMessage(message);
      return { text, sources: sourcesFrom(data.sources) };
    }
    throw new VoiceClientError('reply');
  });
}

export function spokenText(text: string) {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/(?:[a-z][\w+.-]*:\/\/|www\.)[^\s<>]+/giu, '')
    .replace(/^\s*(?:[-+>]|\d+\.)\s+/gmu, '')
    .replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\u{1f3fb}-\u{1f3ff}\u200d\ufe0e\ufe0f\u20e3]/gu, '')
    .replace(/[*_`#~<>\[\]|]/gu, '')
    .replace(/\s+/gu, ' ').trim();
}

export async function requestVoiceFillers(language: Language, gender: Gender, parent: AbortSignal) {
  return bounded(FILLER_TIMEOUT_MS, parent, async signal => {
    const url = `/api/voice/filler?${new URLSearchParams({lang:language, gender})}`;
    const primary = await fetch(`${url}&check=primary`, {cache:'no-store',signal});
    const voice = primary.headers.get('X-Zilli-TTS-Voice');
    if (primary.status !== 204 || primary.headers.get('X-Zilli-TTS-Provider') !== 'edge_tts' || !voice) return null;
    signal.throwIfAborted();
    const clips = await Promise.all([0,1,2].map(async index => {
      try {
        const response = await fetch(`${url}&idx=${index}`, {signal});
        if (response.status !== 200 || response.headers.get('Content-Type') !== 'audio/mpeg' ||
            response.headers.get('X-Zilli-TTS-Provider') !== 'edge_tts' || response.headers.get('X-Zilli-TTS-Voice') !== voice ||
            Number(response.headers.get('Content-Length')) > MAX_FILLER_BYTES) return null;
        const blob = await response.blob();
        return blob.size > 0 && blob.size <= MAX_FILLER_BYTES ? blob : null;
      } catch {
        return null; // A failed clip is optional, never a call error.
      }
    }));
    return {voice, clips};
  });
}

export async function requestVoiceAudio(
  text: string, language: Language, companionGender: Gender, parent: AbortSignal, request = fetch,
  onResponse?: (provider: VoiceProvider | undefined, voice: string | null) => void,
): Promise<VoiceAudio | null> {
  if (isPrivateSpeech(text)) throw new VoiceClientError('private');
  return bounded(SPEAK_TIMEOUT_MS, parent, async signal => {
    const response = await request('/api/voice/speak', { ...json({ text, language, companionGender }), signal });
    signal.throwIfAborted();
    if (response.status === 401 || response.status === 403) throw new VoiceClientError('playback');
    const header = response.headers.get('X-Zilli-TTS-Provider');
    const provider = header === 'gemini_tts' || header === 'elevenlabs' || header === 'edge_tts' ? header : undefined;
    const mime = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
    if (!response.ok || (mime !== 'audio/wav' && mime !== 'audio/mpeg')) {
      onResponse?.(header === 'browser_fallback' ? header : undefined, null);
      return null;
    }
    onResponse?.(provider, response.headers.get('X-Zilli-TTS-Voice'));
    const blob = await response.blob();
    if (!blob.size) return null;
    return {
      blob: blob.type === mime ? blob : blob.slice(0, blob.size, mime),
      provider,
    };
  });
}

export async function requestCallSummary(callId: string, durationMs: number, request = fetch): Promise<Message | null> {
  return bounded(32_000, null, async signal => {
    const response = await request('/api/voice/summary', { ...json({ callId, durationMs }), signal });
    if (!response.ok || response.status === 204) return null;
    const message = messageFrom(record(await response.json())?.message, 'assistant');
    return message?.mood_tag === 'call_summary' ? message : null;
  });
}

export type LiveCredential = {token:string;model:string;searchEnabled?:boolean;spaceTasksEnabled?:boolean};
export type LiveTokenMode = 'default'|'withoutSearch'|'withoutTools';
export async function requestLiveToken(parent:AbortSignal,mode:LiveTokenMode='default'):Promise<LiveCredential|null> {
  return bounded(4_000,parent,async signal=>{
    const response=await fetch('/api/voice/live-token',{
      ...json({timezone:Intl.DateTimeFormat().resolvedOptions().timeZone||'Africa/Cairo',clientIsoTime:new Date().toISOString(),...(mode==='default'?{}:{[mode]:true})}),
      credentials:'same-origin',redirect:'error',cache:'no-store',signal,
    });
    if (!response.ok) return null;
    const data=record(await response.json());
    if (data?.fallback || typeof data?.token!=='string' || !data.token.startsWith('auth_tokens/')
      || typeof data.model!=='string' || !data.model || typeof data.expiresAt!=='string' || !(Date.parse(data.expiresAt)>Date.now())) return null;
    return {token:data.token,model:data.model,searchEnabled:mode==='default'&&data.searchEnabled===true,
      spaceTasksEnabled:mode!=='withoutTools'&&data.spaceTasksEnabled===true};
  });
}

export async function requestLiveTurn(fields:{callId:string;turnId:string;userText:string;assistantText:string},parent:AbortSignal) {
  for(let i=0;i<2;i++) {
    try {
      return await bounded(3_500,parent,async signal=>{
        const response=await fetch('/api/voice/live-turn',{...json(fields),signal});
        if ([409,502,503,504].includes(response.status)) throw new Error('Retryable voice persistence');
        if (!response.ok) return null;
        const data=record(await response.json());
        const user=messageFrom(data?.user,'user'), assistant=messageFrom(data?.assistant,'assistant');
        return user?.id===fields.turnId && assistant ? [user,assistant] as const:null;
      });
    } catch {
      if (parent.aborted || i===1) return null;
      await new Promise(resolve=>setTimeout(resolve,350));
    }
  }
  return null;
}
