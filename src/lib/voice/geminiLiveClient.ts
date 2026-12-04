import { createLiveCapture, createLivePlayback } from './gemini-live-audio.ts';
import { createLivePcmResampler, decodeLivePcm, LIVE_INPUT_MIME, livePcmBase64 } from './gemini-live-pcm.ts';

const ENDPOINT = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained';
const SETUP_TIMEOUT_MS = 5_000;
const SOCKET_HIGH_WATER_BYTES = 64 * 1024;
const MAX_SERVER_FRAME = 4 * 1024 * 1024;
const INPUT_TRANSCRIPT_GRACE_MS = 400;

export type GeminiLiveClientOptions = {
  context: AudioContext;
  stream: MediaStream;
  /** Passive shared meter. Do not route this analyser to destination. */
  analyser: AnalyserNode | null;
  /** Playback-only gain, never shared with the mic graph. */
  output?: AudioNode;
  token: string;
  model: string;
  onInput: (nextFull: string) => void;
  onOutput: (nextFull: string) => void;
  onSpeaking: (speaking: boolean) => void;
  onTurn: (userText: string, assistantText: string) => void;
  onFailure: () => void;
};

type ServerContent = {
  inputTranscription?: { text?: unknown };
  interimInputTranscription?: { text?: unknown };
  outputTranscription?: { text?: unknown };
  modelTurn?: { parts?: { inlineData?: { mimeType?: unknown; data?: unknown } }[] };
  interrupted?: boolean;
  turnComplete?: boolean;
  interactionStatus?: string;
};
type ServerMessage = { setupComplete?: object; error?: unknown; serverContent?: ServerContent };

type Turn = {
  input: string; output: string; audio: number;
  responding: boolean; dropped: boolean; complete: boolean;
};
const newTurn = (): Turn => ({ input: '', output: '', audio: 0, responding: false, dropped: false, complete: false });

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
      if (this.state === 'ready' && message.serverContent) this.receiveContent(message.serverContent);
    } catch { this.fail(); }
  };

  private receiveContent(content: ServerContent) {
    const turn = this.turn;
    if (content.interrupted) this.flushInterrupted(true);
    const input = content.inputTranscription?.text;
    const interim = content.interimInputTranscription?.text;
    if (typeof interim === 'string' && interim) {
      this.expireLateInput(); // A new utterance is visibly underway.
      if (typeof input !== 'string' || !input) {
        this.options.onInput(interim.startsWith(turn.input) ? interim : turn.input + interim);
      }
    }
    if (typeof input === 'string' && input) {
      // Transcription is an independent stream and can trail turnComplete.
      const recipient = this.awaitingInput?.turn ?? turn;
      recipient.input += input;
      this.options.onInput(recipient.input);
      if (recipient !== turn) {
        this.clearLateInput();
        this.emitTurn(recipient);
      }
    }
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
