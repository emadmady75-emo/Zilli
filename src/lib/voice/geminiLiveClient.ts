import { createLiveCapture, createLivePlayback } from './gemini-live-audio.ts';
import { createLivePcmResampler, decodeLivePcm, LIVE_INPUT_MIME, livePcmBase64 } from './gemini-live-pcm.ts';
import { isPrivateSpeech } from './client-api.ts';
import { parseSpaceId } from '../spaces/contracts.ts';
import { spaceTextKey } from '../spaces/name.ts';
import { authorizeLiveSpaceTask, INSPECT_SPACE_TOOL, liveSpaceTaskResult, parseLiveSpaceTask, SPACE_TASK_TOOL, TASK_NOT_AUTHORIZED, TASK_OUTCOME_UNKNOWN, type AuthorizedLiveSpaceTask, type LiveToolDiagnostic, type SpaceTaskTool, type TaskResult } from './live-space-task.ts';

const ENDPOINT = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained';
const SETUP_TIMEOUT_MS = 5_000;
const SOCKET_HIGH_WATER_BYTES = 64 * 1024;
const MAX_SERVER_FRAME = 4 * 1024 * 1024;
const INPUT_TRANSCRIPT_GRACE_MS = 400;
const SEARCH_TIMEOUT_MS = 6_000; // Leave room for the API's 4.5 s provider deadline and auth.
const MAX_SEARCH_RESPONSE_BYTES = 32 * 1024;
const TASK_TRANSCRIPT_TIMEOUT_MS = 800;
const TASK_REQUEST_TIMEOUT_MS = 6_000;
const MAX_TASK_RESPONSE_BYTES = 12 * 1024;
const MAX_TASK_LIST_RESPONSE_BYTES = 20 * 1024; // Ten titles up to 400 Unicode code points, plus the receipt envelope.
const MAX_TASK_BRIEF_RESPONSE_BYTES = 64 * 1024;
const MAX_PENDING_SEARCHES = 2;
const MAX_TOOLS_PER_FRAME = 8;
const RECENT_TOOL_IDS = 64;
const SEARCH_UNAVAILABLE = { error: 'search_unavailable' };
const publicSearchPrefix=/^(?:(?:please[ ,]+)?(?:search (?:the web )?for|look up|find online)|(?:ممكن[ ،]+)?(?:[اأ]بحثي? عن|دور(?:ي)? عل[ىي]))\s+(.+)$/iu;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

async function readToolResponse(response: Response, signal: AbortSignal, limit: number): Promise<unknown> {
  if (!response.body || signal.aborted || Number(response.headers.get('content-length')) > limit) {
    void response.body?.cancel().catch(() => {});
    return null;
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0, json = '';
    while (true) {
      const { done, value } = await reader.read();
      if (signal.aborted) return null;
      if (done) return JSON.parse(json + decoder.decode());
      bytes += value.byteLength;
      if (bytes > limit) return null;
      json += decoder.decode(value, { stream: true });
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

async function fetchWebSearch(query: string, signal: AbortSignal) {
  const response = await fetch('/api/search/live', {
    method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, language: /\p{Script=Arabic}/u.test(query) ? 'ar' : 'en' }),
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    return SEARCH_UNAVAILABLE;
  }
  const payload = record(await readToolResponse(response, signal, MAX_SEARCH_RESPONSE_BYTES));
  if (!payload || !(payload.answer === null || typeof payload.answer === 'string') ||
      !Array.isArray(payload.items) || payload.items.length > 5) return SEARCH_UNAVAILABLE;
  const items = payload.items.flatMap(raw => {
    const item = record(raw);
    if (typeof item?.title !== 'string' || typeof item.snippet !== 'string' || typeof item.link !== 'string') return [];
    const date = item.date === null ? null : typeof item.date === 'string' ? item.date.slice(0, 64) : undefined;
    return [{ title: item.title.slice(0, 160), snippet: item.snippet.slice(0, 480), link: item.link.slice(0, 1024), ...(date === undefined ? {} : { date }) }];
  });
  return { answer: payload.answer?.slice(0, 640) ?? null, items };
}

type SpaceTaskArgs = NonNullable<ReturnType<typeof parseLiveSpaceTask>>;
async function fetchSpaceTask(args: AuthorizedLiveSpaceTask, signal: AbortSignal) {
  const write = args.action === 'create_task' || args.action === 'complete_task';
  const response = await fetch('/api/spaces/live-action', {
    method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal,
    headers: { 'Content-Type': 'application/json', ...(write ? { 'Idempotency-Key': crypto.randomUUID() } : {}) },
    body: JSON.stringify(args),
  });
  const limit = write ? MAX_TASK_RESPONSE_BYTES : args.action === 'list_tasks' && args.spaceName ? MAX_TASK_LIST_RESPONSE_BYTES : MAX_TASK_BRIEF_RESPONSE_BYTES;
  return liveSpaceTaskResult(await readToolResponse(response, signal, limit), response.ok, args.action);
}

export type GeminiLiveClientOptions = {
  context: AudioContext;
  stream: MediaStream;
  /** Passive shared meter. Do not route this analyser to destination. */
  analyser: AnalyserNode | null;
  /** Playback-only gain, never shared with the mic graph. */
  output?: AudioNode;
  token: string;
  model: string;
  searchEnabled?: boolean;
  spaceTasksEnabled?: boolean;
  onInput: (nextFull: string) => void;
  onOutput: (nextFull: string) => void;
  onSpeaking: (speaking: boolean) => void;
  onTurn: (userText: string, assistantText: string) => void;
  onSpaceTaskChange?: (spaceId: string) => void;
  onToolDiagnostic?: (tool: LiveToolDiagnostic['tool'], outcome: LiveToolDiagnostic['outcome'], action?: LiveToolDiagnostic['action']) => void;
  onFailure: () => void;
};

type ServerContent = {
  inputTranscription?: { text?: unknown; languageCode?: string; startOffset?: string; endOffset?: string; finished?: boolean };
  interimInputTranscription?: { text?: unknown };
  outputTranscription?: { text?: unknown };
  modelTurn?: { parts?: { inlineData?: { mimeType?: unknown; data?: unknown } }[] };
  interrupted?: boolean;
  turnComplete?: boolean;
  interactionStatus?: string;
  groundingMetadata?: unknown;
};
type ServerMessage = {
  setupComplete?: object;
  error?: unknown;
  serverContent?: ServerContent;
  toolCall?: { functionCalls?: unknown };
  toolCallCancellation?: { ids?: unknown };
};

type PendingSearch = { abort: AbortController; timer: ReturnType<typeof setTimeout> };
type PendingTask = { id: string; name: SpaceTaskTool; args: SpaceTaskArgs; turn: Turn; namedScope?: boolean; abort?: AbortController; timer?: ReturnType<typeof setTimeout> };

type Turn = {
  input: string; output: string; audio: number;
  responding: boolean; dropped: boolean; complete: boolean;
  taskInput: string; taskInputFinished: boolean; taskInputStale: boolean; micSent: boolean; taskBlocked: boolean; privateReceipt: boolean;
};
const newTurn = (): Turn => ({ input: '', output: '', audio: 0, responding: false, dropped: false, complete: false,
  taskInput: '', taskInputFinished: false, taskInputStale: false, micSent: false, taskBlocked: false, privateReceipt: false });

export class GeminiLiveClient {
  private readonly options: Omit<GeminiLiveClientOptions, 'token'>;
  private token: string;
  private state: 'idle' | 'starting' | 'ready' | 'closed' = 'idle';
  private socket?: WebSocket;
  private startPromise?: Promise<void>;
  private settleStart?: { resolve: () => void; reject: (error: Error) => void };
  private setupTimer?: ReturnType<typeof setTimeout>;
  private setupComplete = false;
  private readonly abort = new AbortController();
  private capture?: Awaited<ReturnType<typeof createLiveCapture>>;
  private readonly playback: ReturnType<typeof createLivePlayback>;
  private readonly resampler: ReturnType<typeof createLivePcmResampler>;
  private readonly decoder = new TextDecoder();
  private micActive = false;
  private sentInput = false;
  private turn = newTurn();
  private readonly pendingTurns = new Set<Turn>();
  private readonly pendingSearches = new Map<string, PendingSearch>();
  private pendingTask?: PendingTask;
  private contextSpaceId?: string;
  private hasPrivateReceipt = false;
  private lateTaskInput = false;
  private readonly recentToolIds = new Set<string>();
  private awaitingInput?: { turn: Turn; timer: ReturnType<typeof setTimeout> };

  constructor({ token, ...options }: GeminiLiveClientOptions) {
    this.options = options;
    this.token = token;
    this.resampler = createLivePcmResampler(options.context.sampleRate);
    this.playback = createLivePlayback(options.context, options.analyser, options.onSpeaking, options.output);
  }

  start(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    if (this.state === 'closed') return Promise.reject(new Error('Gemini Live is closed.'));
    this.state = 'starting';
    this.startPromise = new Promise((resolve, reject) => { this.settleStart = { resolve, reject }; });
    this.setupTimer = setTimeout(this.fail, SETUP_TIMEOUT_MS);
    const { context, stream, analyser, model } = this.options;
    try {
      if (!this.token || !model) throw new Error('Gemini Live is not configured.');
      const url = new URL(ENDPOINT);
      url.searchParams.set('access_token', this.token);
      this.token = '';
      const socket = this.socket = new WebSocket(url);
      socket.binaryType = 'arraybuffer';
      // The remaining setup fields are supplied and locked by the token.
      socket.onopen = () => this.send({ setup: { model: model.startsWith('models/') ? model : `models/${model}` } });
      socket.onmessage = this.receive;
      socket.onerror = this.fail;
      socket.onclose = this.fail;
    } catch {
      this.fail();
      return this.startPromise;
    }
    void createLiveCapture(context, stream, analyser, this.abort.signal, this.sendSamples, this.fail).then(capture => {
      if (this.state === 'closed') { capture?.dispose(); return; }
      this.capture = capture;
      this.markReady();
    }).catch(this.fail);
    return this.startPromise;
  }

  private markReady() {
    if (this.state !== 'starting' || !this.setupComplete || !this.capture) return;
    this.state = 'ready';
    clearTimeout(this.setupTimer);
    this.setupTimer = undefined;
    this.capture.setActive(this.micActive);
    this.settleStart?.resolve();
    this.settleStart = undefined;
  }

  setMic(active: boolean) {
    if (this.state === 'closed' || active === this.micActive) return;
    this.micActive = active;
    this.resampler.reset();
    try {
      if (this.state === 'ready') this.capture?.setActive(active);
    } catch { this.fail(); }
    if (!active) this.finishInput();
  }

  /** Flush Gemini's default server VAD; later audio will reopen the input stream. */
  finishInput() {
    if (this.state !== 'ready' || !this.sentInput) return;
    this.sentInput = false;
    this.send({ realtimeInput: { audioStreamEnd: true } });
  }

  private sendSamples = (samples: Float32Array) => {
    if (this.state !== 'ready' || !this.micActive) return;
    const bytes = this.resampler.push(samples);
    if (!bytes.length) return;
    this.sentInput = this.send({ realtimeInput: { audio: { mimeType: LIVE_INPUT_MIME, data: livePcmBase64(bytes) } } });
    if (this.sentInput) this.turn.micSent = true;
  };

  private send(value: object): boolean {
    if (this.state === 'closed') return false;
    if (this.socket?.readyState !== 1 || this.socket.bufferedAmount >= SOCKET_HIGH_WATER_BYTES) {
      this.fail(); // Stale speech is worse than switching to the classic pipeline.
      return false;
    }
    try {
      this.socket.send(JSON.stringify(value));
      return true;
    } catch {
      this.fail();
      return false;
    }
  }

  private receive = ({ data }: MessageEvent<unknown>) => {
    if (this.state === 'closed') return;
    try {
      if (typeof data !== 'string' && !(data instanceof ArrayBuffer)) return;
      const size = typeof data === 'string' ? data.length : data.byteLength;
      if (size > MAX_SERVER_FRAME) throw new Error('Gemini Live message is too large.');
      const message: ServerMessage = JSON.parse(typeof data === 'string' ? data : this.decoder.decode(data));
      if (message.error) { this.fail(); return; }
      if (message.setupComplete) {
        this.setupComplete = true;
        this.markReady();
      }
      if (this.state !== 'ready') return;
      const calls = message.toolCall?.functionCalls, cancellations = message.toolCallCancellation?.ids;
      if (Array.isArray(cancellations)) {
        const pending = this.pendingTask;
        if (pending && cancellations.includes(pending.id)) this.cancelTask(true);
        for (const id of this.pendingSearches.keys()) if (cancellations.includes(id)) this.cancelSearch(id, true);
      }
      if (Array.isArray(calls) && calls.length > MAX_TOOLS_PER_FRAME) { this.fail(); return; }
      const grounded = message.serverContent?.groundingMetadata != null;
      if (grounded || (Array.isArray(calls) && calls.some(value => record(value)?.name === 'web_search'))) this.blockTask();
      const frameTurn = this.turn;
      if (message.serverContent) this.receiveContent(message.serverContent);
      if (this.state === 'ready' && (this.options.searchEnabled === true || this.options.spaceTasksEnabled === true)) {
        this.receiveTools(calls, cancellations, frameTurn === this.turn);
        this.advanceTask();
      }
    } catch { this.fail(); }
  };

  private receiveTools(calls: unknown, cancellations: unknown, currentTurn: boolean) {
    if (!Array.isArray(calls)) return;
    for (const value of calls) {
      if (this.state !== 'ready') return;
      const call = record(value);
      const id = call?.id, name = call?.name;
      if (typeof id !== 'string' || !id || id.length > 128 || typeof name !== 'string' ||
          !/^[a-zA-Z_][\w.:-]{0,127}$/.test(name) || this.pendingTask?.id === id || this.pendingSearches.has(id) || this.recentToolIds.has(id)) continue;
      this.recentToolIds.add(id);
      if (this.recentToolIds.size > RECENT_TOOL_IDS) this.recentToolIds.delete(this.recentToolIds.values().next().value!);
      if (Array.isArray(cancellations) && cancellations.includes(id)) continue;

      if (name === SPACE_TASK_TOOL || name === INSPECT_SPACE_TOOL) {
        if (this.options.spaceTasksEnabled === true) this.queueTask(id, name, currentTurn ? parseLiveSpaceTask(call?.args, name) : null);
        continue;
      }

      const input = record(call?.args)?.query;
      const proposed = typeof input === 'string' && input.length <= 1000 ? input.trim() : '';
      // A task-enabled token may include a private snapshot before any tool receipt arrives.
      const query = this.options.spaceTasksEnabled || this.hasPrivateReceipt ? this.spokenSearch(proposed, currentTurn) : proposed;
      if (name !== 'web_search' || this.options.searchEnabled !== true || this.pendingSearches.size >= MAX_PENDING_SEARCHES || !query ||
          [...query].length > 500 || /[\u0000-\u001f\u007f]/.test(query) || isPrivateSpeech(query)) {
        if (name === 'web_search') this.diagnose(name, 'blocked');
        this.sendToolResponse(id, name, SEARCH_UNAVAILABLE);
        continue;
      }
      const abort = new AbortController();
      const finish = (response: Awaited<ReturnType<typeof fetchWebSearch>>, timeout = false) => {
        if (this.pendingSearches.get(id)?.abort !== abort) return; // Canceled, completed, or replaced.
        this.cancelSearch(id);
        this.diagnose(name, timeout ? 'timeout' : 'error' in response ? 'search_unavailable' : 'ok');
        this.sendToolResponse(id, name, response);
      };
      const timer = setTimeout(() => finish(SEARCH_UNAVAILABLE, true), SEARCH_TIMEOUT_MS);
      this.pendingSearches.set(id, { abort, timer });
      this.diagnose(name, 'pending');
      void fetchWebSearch(query, abort.signal).then(finish, () => finish(SEARCH_UNAVAILABLE));
    }
  }

  private spokenSearch(proposed: string, currentTurn: boolean) {
    // Space results are private context. Once present, do not let the model construct a public
    // query from them; accept only the actual phrase in a fresh, explicit spoken search request.
    const turn = this.turn;
    if (!currentTurn || turn.privateReceipt || turn.dropped || !turn.micSent || !turn.taskInputFinished || turn.taskInputStale ||
        /[\p{Cc}\p{Cf}<>]/u.test(turn.taskInput)) return '';
    const spoken = publicSearchPrefix.exec(turn.taskInput.trim())?.[1].replace(/[.!?؟。]+$/u, '').trim();
    return spoken && spaceTextKey(spoken) === spaceTextKey(proposed) ? spoken : '';
  }

  private queueTask(id: string, name: SpaceTaskTool, args: SpaceTaskArgs | null) {
    const turn = this.turn;
    if (!args || this.pendingTask || !turn.micSent || turn.taskBlocked || turn.dropped || turn.responding) {
      this.diagnose(name, TASK_NOT_AUTHORIZED.error, args?.action);
      this.sendToolResponse(id, name, TASK_NOT_AUTHORIZED);
      return;
    }
    // Consume this utterance even if later canceled or the transcript does not authorize the call.
    turn.taskBlocked = true;
    const pending: PendingTask = { id, name, args, turn };
    this.pendingTask = pending;
    pending.timer = setTimeout(() => this.finishTask(pending, TASK_NOT_AUTHORIZED), TASK_TRANSCRIPT_TIMEOUT_MS);
    this.diagnose(name, 'pending', args.action);
  }

  private advanceTask() {
    const task = this.pendingTask;
    if (!task || task.abort || !task.turn.taskInputFinished) return;
    const authorized = task.turn === this.turn && !task.turn.dropped && !task.turn.responding
      ? authorizeLiveSpaceTask(task.turn.taskInput, task.args, this.contextSpaceId) : null;
    if (!authorized) {
      this.finishTask(task, TASK_NOT_AUTHORIZED);
      return;
    }
    clearTimeout(task.timer);
    // If a newly named project cannot be resolved, do not quietly route a follow-up to the old one.
    task.namedScope = !!authorized.spaceName;
    if (task.namedScope) this.contextSpaceId = undefined;
    task.abort = new AbortController();
    task.timer = setTimeout(() => this.finishTask(task, TASK_OUTCOME_UNKNOWN, true), TASK_REQUEST_TIMEOUT_MS);
    void fetchSpaceTask(authorized, task.abort.signal).then(
      response => this.finishTask(task, response), () => this.finishTask(task, TASK_OUTCOME_UNKNOWN),
    );
  }

  private finishTask(task: PendingTask, response: TaskResult, timeout = false) {
    if (this.pendingTask !== task) return;
    this.cancelTask();
    if ('status' in response || response.spaces?.length) {
      this.hasPrivateReceipt = true;
      task.turn.privateReceipt = true;
    }
    if ('space' in response && (task.namedScope || response.status === 'completed')) {
      this.contextSpaceId = parseSpaceId(response.space.id) ?? undefined;
    }
    if ('status' in response && (response.status === 'created' || response.status === 'completed')) {
      try { this.options.onSpaceTaskChange?.(response.space.id); } catch { /* UI callbacks cannot suppress the receipt. */ }
    }
    this.diagnose(task.name, timeout ? 'timeout' : 'status' in response ? response.status : response.error, task.args.action);
    this.sendToolResponse(task.id, task.name, response);
  }

  private cancelTask(notify = false) {
    const task = this.pendingTask;
    this.pendingTask = undefined;
    clearTimeout(task?.timer);
    task?.abort?.abort();
    if (notify && task) this.diagnose(task.name, 'cancelled', task.args.action);
  }

  private blockTask() {
    this.turn.taskBlocked = true;
    const task = this.pendingTask;
    if (task) this.finishTask(task, task.abort ? TASK_OUTCOME_UNKNOWN : TASK_NOT_AUTHORIZED);
  }

  private sendToolResponse(id: string, name: string, response: object) {
    if (this.state === 'ready') this.send({ toolResponse: { functionResponses: [{ id, name, response }] } });
  }

  private diagnose(tool: LiveToolDiagnostic['tool'], outcome: LiveToolDiagnostic['outcome'], action?: LiveToolDiagnostic['action']) {
    if (this.state !== 'ready') return;
    try {
      if (action) this.options.onToolDiagnostic?.(tool, outcome, action);
      else this.options.onToolDiagnostic?.(tool, outcome);
    } catch { /* Diagnostics cannot affect the call. */ }
  }

  private cancelSearch(id: string, notify = false) {
    const pending = this.pendingSearches.get(id);
    if (!pending) return;
    this.pendingSearches.delete(id);
    clearTimeout(pending.timer);
    pending.abort.abort();
    if (notify) this.diagnose('web_search', 'cancelled');
  }

  private receiveContent(content: ServerContent) {
    const turn = this.turn;
    if (content.interrupted) this.flushInterrupted(true);
    const transcript = content.inputTranscription;
    const input = transcript?.text;
    const interim = content.interimInputTranscription?.text;
    if (typeof interim === 'string' && interim) {
      this.expireLateInput(); // A new utterance is visibly underway.
      if (turn.taskInputFinished || this.pendingTask) {
        turn.taskInputStale = true;
        this.blockTask(); // Never authorize across a possible barge-in.
      }
      if (typeof input !== 'string' || !input) {
        this.options.onInput(interim.startsWith(turn.input) ? interim : turn.input + interim);
      }
    }
    const finalInput = (typeof input === 'string' && !!input.trim() && transcript?.finished !== false) || transcript?.finished === true;
    const recipient = this.awaitingInput?.turn ?? turn;
    if ((this.lateTaskInput || recipient !== turn) && (typeof input === 'string' && !!input || finalInput)) {
      if (finalInput) { this.lateTaskInput = false; turn.taskInputFinished = true; }
      turn.taskInputStale = true;
      this.blockTask(); // Timing/offsets do not identify the utterance; never borrow a late transcript for a new tool.
    }
    if (typeof input === 'string' && input) {
      // Transcription is an independent stream and can trail turnComplete.
      recipient.input += input;
      if (recipient === turn && turn.micSent && !turn.dropped && !turn.taskInputFinished) {
        if (turn.taskInput.length + input.length <= 1600) turn.taskInput += input;
        else turn.taskInput = ' '.repeat(1601); // Fail closed rather than authorize a truncated transcript.
      } else if (recipient === turn && turn.taskInputFinished) {
        turn.taskInputStale = true;
        this.blockTask();
      }
      this.options.onInput(recipient.input);
      if (recipient !== turn) {
        this.clearLateInput();
        this.emitTurn(recipient);
      }
    }
    // The documented WebSocket uses a separate interim channel, not a `finished` flag.
    // Final-channel text is only evidence; advanceTask still needs this turn's actual tool call.
    if (finalInput && recipient === turn) turn.taskInputFinished = true;
    if (this.state !== 'ready') return;
    if (!turn.dropped) {
      const output = content.outputTranscription?.text;
      if (typeof output === 'string' && output) {
        turn.responding = true;
        turn.output += output;
        this.options.onOutput(turn.output);
      }
      for (const part of Array.isArray(content.modelTurn?.parts) ? content.modelTurn.parts : []) {
        if (turn.dropped || this.state !== 'ready') break;
        const inline = part?.inlineData;
        if (typeof inline?.mimeType !== 'string' || !/^audio\/pcm(?:\s*;|$)/i.test(inline.mimeType) || typeof inline.data !== 'string') continue;
        const samples = decodeLivePcm(inline.data);
        if (!samples) continue;
        turn.responding = true;
        turn.audio++;
        this.playback.play(samples, () => { turn.audio--; this.emitTurn(turn); });
      }
    }
    if (!content.turnComplete || this.state !== 'ready' || (!turn.dropped && content.interactionStatus === 'IN_PROGRESS')) return;
    if (turn.micSent && !turn.taskInputFinished) this.lateTaskInput = true;
    this.cancelTask(true);
    this.turn = newTurn();
    if (turn.dropped) {
      // Keep any user speech transcribed after the interruption, but never
      // persist/present the discarded assistant tail as a new response.
      this.turn.input = turn.input;
      return;
    }
    turn.complete = true;
    if (!turn.output.trim()) return;
    this.pendingTurns.add(turn);
    if (!turn.input.trim()) {
      this.expireLateInput();
      this.awaitingInput = { turn, timer: setTimeout(() => this.expireLateInput(), INPUT_TRANSCRIPT_GRACE_MS) };
    }
    this.emitTurn(turn);
  }

  private emitTurn(turn: Turn) {
    if (!turn.complete || turn.audio || !turn.input.trim() || !turn.output.trim() || !this.pendingTurns.delete(turn)) return;
    this.options.onTurn(turn.input.trim(), turn.output.trim());
  }

  private clearLateInput() {
    clearTimeout(this.awaitingInput?.timer);
    this.awaitingInput = undefined;
  }

  private expireLateInput() {
    if (this.awaitingInput) this.pendingTurns.delete(this.awaitingInput.turn);
    this.clearLateInput();
  }

  interrupt() {
    if (this.state === 'ready') this.flushInterrupted(false);
  }

  private flushInterrupted(server: boolean) {
    this.turn.taskBlocked = true;
    this.turn.taskInputStale = true;
    this.cancelTask(true);
    if (!this.turn.dropped && (server || this.turn.responding)) {
      this.turn.dropped = true;
      this.turn.input = '';
    }
    this.pendingTurns.clear();
    this.clearLateInput();
    this.playback.flush();
  }

  private fail = () => {
    if (this.state === 'closed') return;
    this.close();
    this.options.onFailure();
  };

  close() {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.token = '';
    this.micActive = this.sentInput = false;
    this.resampler.reset();
    this.abort.abort();
    this.cancelTask();
    this.contextSpaceId = undefined;
    for (const id of this.pendingSearches.keys()) this.cancelSearch(id);
    this.recentToolIds.clear();
    clearTimeout(this.setupTimer);
    this.setupTimer = undefined;
    this.settleStart?.reject(new Error('Gemini Live did not become ready.'));
    this.settleStart = undefined;
    const socket = this.socket;
    this.socket = undefined;
    if (socket) {
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      if (socket.readyState < 2) socket.close();
    }
    this.capture?.dispose();
    this.capture = undefined;
    this.turn = newTurn();
    this.pendingTurns.clear();
    this.clearLateInput();
    this.playback.flush();
  }
}

export function createGeminiLiveClient(options: GeminiLiveClientOptions): GeminiLiveClient {
  return new GeminiLiveClient(options);
}
