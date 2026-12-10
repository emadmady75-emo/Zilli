import { createVad, MAX_AUDIO_BYTES, MAX_RECORDING_MS, recorderMime, rms } from './client.ts';
import { createCallAudioOutput, PRIVATE_VOLUME } from './call-audio.ts';
import { isPrivateSpeech, requestCallSummary, requestLiveToken, requestLiveTurn, requestTranscription, requestVoiceAudio, requestVoiceFillers, requestVoiceReply, spokenText, VoiceClientError, type LiveCredential, type LiveTokenMode, type VoiceIssue, type VoiceProvider } from './client-api.ts';
import type { Source } from '../ai/live-search.ts';
import type { Message } from '../supabase/types.ts';
import { parseLiveToolDiagnostic, type LiveToolDiagnostic } from './live-space-task.ts';

export type CallMode = 'auto' | 'manual';
export type CallState = {
  phase: 'ready' | 'starting' | 'listening' | 'thinking' | 'speaking';
  mode: CallMode;
  muted: boolean;
  privateOutput: boolean;
  recording: boolean;
  fillerPlaying?: boolean;
  needsPlaybackTap?: boolean;
  needsAudioResume?: boolean;
  provider?: VoiceProvider;
  toolDiagnostic?: LiveToolDiagnostic;
  startedAt: number | null;
  issue?: VoiceIssue;
};
export type CallCaption = { role: Message['role']; text: string; sources?: Source[] };
export const initialCallState: CallState = { phase: 'ready', mode: 'auto', muted: false, privateOutput: false, recording: false, startedAt: null };

type LiveOptions=LiveCredential & {
  context:AudioContext;stream:MediaStream;analyser:AnalyserNode;output:AudioNode;
  onInput:(text:string)=>void;onOutput:(text:string)=>void;onSpeaking:(active:boolean)=>void;
  onTurn:(userText:string,assistantText:string)=>void;onFailure:()=>void;
  onSpaceTaskChange?: (spaceId:string)=>void;
  onToolDiagnostic?: (tool:LiveToolDiagnostic['tool'],outcome:LiveToolDiagnostic['outcome'],action?:LiveToolDiagnostic['action'])=>void;
};
type LiveEngine={start():Promise<void>;setMic(active:boolean):void;finishInput():void;interrupt():void;close():void};

type Options = {
  audio: HTMLAudioElement;
  language: 'ar' | 'en';
  gender: 'male' | 'female';
  onState: (state: CallState) => void;
  onLevel: (level: number) => void;
  onCaption: (caption: CallCaption) => void;
  onMessage: (message: Message) => void;
  onSpaceTaskChange?: (spaceId:string)=>void;
  liveFactory?: (options:LiveOptions)=>LiveEngine|Promise<LiveEngine>;
};
type Clip = {
  recorder: MediaRecorder; chunks: Blob[]; bytes: number; started: number;
  stopping: boolean; send: boolean; timer?: ReturnType<typeof setTimeout>;
};

// Prime the *same* audio element used for replies inside the explicit user gesture.
const SILENT_WAV = 'data:audio/wav;base64,UklGRiwAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQgAAAAAAAAAAAAAAA==';
const MIC_COOLDOWN_MS = 225;
const MIN_MANUAL_MS = 220;
const PLAYBACK_LIMIT_MS = 120_000;
const FILLER_DELAY_MS = 1_100;
const FILLER_LIMIT_MS = 2_500;
const AUDIO_RECOVERY_TAP_MS = 800;

export class VoiceCallSession {
  private readonly options: Options;
  private state = initialCallState;
  private callId = '';
  private closed = false;
  private completed = 0;
  private context?: AudioContext;
  private output?: ReturnType<typeof createCallAudioOutput>;
  private recoveryTimer?: ReturnType<typeof setTimeout>;
  private resumeRequest?: symbol;
  private recoverPlayer?: () => void;
  private stream?: MediaStream;
  private mic?: MediaStreamAudioSourceNode;
  private player?: MediaElementAudioSourceNode;
  private micMeter?: AnalyserNode;
  private playMeter?: AnalyserNode;
  private liveMeter?: AnalyserNode;
  private pcm = new Float32Array(512);
  private frame?: number;
  private baseLevel = 0;
  private micAfter = 0;
  private vad = createVad();
  private clip?: Clip;
  private turn?: AbortController;
  private objectUrl?: string;
  private browserSpeaking = false;
  private playbackGesture?: () => void;
  private readonly fillerWarmup = new AbortController();
  private readonly fillerUrls = new Map<number, string>();
  private fillerVoice?: string;
  private lastReplyVoice?: string | null; // undefined until a reply identifies its voice
  private lastFiller?: number;
  private fillerTimer?: ReturnType<typeof setTimeout>;
  private finishFiller?: () => void;
  private live?: LiveEngine;
  private liveReady=false;
  private readonly lifetime=new AbortController();
  private liveWrites:Promise<void>=Promise.resolve();
  private pendingLiveWrites=0;
  private ending=false;

  constructor(options: Options) { this.options = options; }

  private update(changes: Partial<CallState>) {
    if (this.closed) return;
    this.state = { ...this.state, ...changes };
    this.syncMic();
    this.options.onState(this.state);
  }

  async start() {
    if (this.closed || this.state.phase !== 'ready') return;
    this.update({ phase: 'starting', issue: undefined });
    const { audio } = this.options;
    try {
      const AudioEngine = window.AudioContext ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioEngine || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined' || !globalThis.crypto?.randomUUID) {
        throw new VoiceClientError('unsupported');
      }
      this.callId = crypto.randomUUID();
      this.context = new AudioEngine();
      this.output = createCallAudioOutput(this.context, navigator);
      this.output.setMicCategory(false);
      document.addEventListener('visibilitychange', this.visibilityChanged);
      this.context.addEventListener('statechange', this.recoverAudio);
      this.resumeAudio(true);
      audio.setAttribute('playsinline', '');
      audio.src = SILENT_WAV;
      void audio.play().catch(() => {});
      void this.prewarmFillers();
      const input = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
      if (this.closed) { input.getTracks().forEach(track => track.stop()); return; }
      this.stream = input;
      const tracks = input.getAudioTracks();
      if (!tracks.length || tracks.some(track => track.readyState === 'ended')) throw new VoiceClientError('microphone');
      for (const track of tracks) track.addEventListener('ended', this.inputEnded);
      this.mic = this.context.createMediaStreamSource(input);
      this.micMeter = this.context.createAnalyser();
      this.micMeter.fftSize = this.pcm.length;
      this.mic.connect(this.micMeter); // Never connect the microphone to speakers.
      this.player = this.context.createMediaElementSource(audio);
      this.playMeter = this.context.createAnalyser();
      this.playMeter.fftSize = this.pcm.length;
      this.player.connect(this.playMeter);
      this.playMeter.connect(this.output.gain);
      this.clearPlayer();
      this.frame = requestAnimationFrame(this.measure);
      await this.startLive(this.context,input);
      if (!this.closed && !this.liveReady) this.listen({startedAt:this.state.startedAt??performance.now()});
    } catch (error) {
      if (!this.closed) this.failStart(error instanceof VoiceClientError ? error.code : 'microphone');
    }
  }

  private async startLive(context:AudioContext,stream:MediaStream,mode:LiveTokenMode='default') {
    let retry:LiveTokenMode|undefined;
    try {
      this.syncMic();
      const connection=await requestLiveToken(this.lifetime.signal,mode);
      if (!connection || this.closed) return;
      if (connection.searchEnabled && connection.spaceTasksEnabled) retry='withoutSearch';
      else if (connection.searchEnabled || connection.spaceTasksEnabled) retry='withoutTools';
      // Never use playMeter here: its output goes to speakers, and Live also taps the microphone.
      const analyser=this.liveMeter=context.createAnalyser();
      analyser.fftSize=this.pcm.length;
      const factory=this.options.liveFactory;
      let engine:LiveEngine|undefined;
      const active=()=>!!engine && this.live===engine && this.liveReady && !this.closed;
      const config:LiveOptions={...connection,context,stream,analyser,output:this.output!.gain,
        onInput:text=>{
          if (!active() || this.state.muted) return;
          if (isPrivateSpeech(text)) {this.fallbackLive();this.update({issue:'private'});return;}
          this.options.onCaption({role:'user',text});
        },
        onOutput:text=>{if (active()) this.options.onCaption({role:'assistant',text});},
        onSpeaking:speaking=>{if (active()) this.update({phase:speaking?'speaking':'listening',recording:false});},
        onTurn:(userText,assistantText)=>{if (active()) this.saveLiveTurn(userText,assistantText);},
        onSpaceTaskChange:spaceId=>{if (active()) this.options.onSpaceTaskChange?.(spaceId);},
        onToolDiagnostic:(tool,outcome,action)=>{
          if (!active()) return;
          const diagnostic=parseLiveToolDiagnostic(tool,outcome,action);
          if (diagnostic) this.update({toolDiagnostic:diagnostic});
        },
        onFailure:()=>{if (engine && this.live===engine && this.liveReady) this.fallbackLive();},
      };
      engine=factory?await factory(config):await this.createBrowserLive(config);
      if (this.closed) {engine.close();return;}
      this.live=engine;
      await engine.start();
      if (this.closed || this.live!==engine) return;
      this.liveReady=true;
      this.listen({provider:'gemini_live',startedAt:performance.now()});
    } catch {
      if (this.closed) return;
      this.live?.close();
      this.live=undefined;
      this.liveMeter?.disconnect();
      this.liveMeter=undefined;
      if (retry) await this.startLive(context,stream,retry);
    }
  }

  private async createBrowserLive(config:LiveOptions):Promise<LiveEngine> {
    const {createGeminiLiveClient}=await import('./geminiLiveClient.ts');
    return createGeminiLiveClient(config);
  }

  private fallbackLive() {
    const native=this.live;
    this.live=undefined;
    this.liveReady=false;
    native?.close();
    this.liveMeter?.disconnect();
    this.liveMeter=undefined;
    this.listen({provider:undefined,toolDiagnostic:undefined,startedAt:this.state.startedAt??performance.now()});
  }

  private saveLiveTurn(userText:string,assistantText:string) {
    if (this.pendingLiveWrites>=6 || !userText.trim() || !assistantText.trim() || isPrivateSpeech(userText) || isPrivateSpeech(assistantText)) return;
    const fields={callId:this.callId,turnId:crypto.randomUUID(),userText,assistantText};
    this.pendingLiveWrites++;
    this.liveWrites=this.liveWrites.then(async()=>{
      const pair=await requestLiveTurn(fields,this.lifetime.signal);
      if (!pair || this.lifetime.signal.aborted) return;
      this.completed++;
      if (!this.closed || this.ending) pair.forEach(this.options.onMessage);
    }).catch(()=>{}).finally(()=>{
      this.pendingLiveWrites--;
      if (!this.closed && !this.liveReady) this.syncMic();
    });
  }

  private inputEnded = () => { if (!this.closed) this.failStart('microphone'); };
  private failStart(issue: VoiceIssue) {
    this.dispose();
    this.options.onState({ ...initialCallState, issue });
  }

  private syncMic() {
    const { phase, mode, muted, recording } = this.state;
    const enabled = !this.closed && !muted && (this.liveReady
      ? mode==='auto'||recording
      : !this.pendingLiveWrites && phase === 'listening' && (mode === 'auto' || !!this.clip && !this.clip.stopping));
    this.live?.setMic(this.liveReady && enabled);
    for (const track of this.stream?.getAudioTracks() ?? []) if (track.enabled !== enabled) track.enabled = enabled;
  }

  private measure = (now: number) => {
    if (this.closed) return;
    const { phase, mode, muted } = this.state;
    const micLive = !muted && (this.liveReady||phase==='listening') && (mode === 'auto' || this.state.recording);
    const playerLive = phase === 'speaking' && (this.liveReady || !!this.objectUrl && !this.options.audio.paused);
    const meter = this.liveReady ? this.liveMeter : playerLive ? this.playMeter : micLive && now >= this.micAfter ? this.micMeter : undefined;
    if (meter && this.context?.state === 'running') meter.getFloatTimeDomainData(this.pcm);
    const level = meter && this.context?.state === 'running' ? rms(this.pcm) : 0;
    const displayLevel = Math.min(level * 8, 1);
    this.baseLevel += (displayLevel - this.baseLevel) * (displayLevel > this.baseLevel ? .36 : .16);
    this.options.onLevel(this.baseLevel);
    if (!this.liveReady && !this.pendingLiveWrites && micLive && mode === 'auto' && now >= this.micAfter && !this.clip?.stopping) {
      switch (this.vad.sample(level, now)) {
        case 'start': this.record(); break;
        case 'send': this.stopClip(true); break;
        case 'discard': this.stopClip(false); break;
      }
    }
    if (!this.closed) this.frame = requestAnimationFrame(this.measure);
  };

  private listen(changes: Partial<CallState> = {}, cooldown = 0) {
    this.vad.reset();
    this.micAfter = performance.now() + cooldown;
    this.update({ phase: 'listening', recording: false, needsPlaybackTap: false, ...changes });
  }

  private visibilityChanged = () => {
    if (document.visibilityState === 'visible') this.resumeAudio(true);
    else {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = undefined;
    }
  };

  private recoverAudio = () => this.resumeAudio();

  private resumeAudio(force = false) {
    const context = this.context;
    if (this.closed || !context || context.state === 'closed' || document.visibilityState !== 'visible') return;
    if (context.state === 'running') {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = undefined;
      if (this.state.needsAudioResume) this.update({ needsAudioResume: false });
      if (!this.playbackGesture && this.options.audio.paused) this.recoverPlayer?.();
      if (this.browserSpeaking && window.speechSynthesis?.paused) window.speechSynthesis.resume();
      return;
    }
    if (this.recoveryTimer === undefined) this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = undefined;
      if (!this.closed && document.visibilityState === 'visible' && context.state !== 'running') this.update({ needsAudioResume: true });
    }, AUDIO_RECOVERY_TAP_MS);
    if (this.resumeRequest && !force) return;
    const request = this.resumeRequest = Symbol();
    // Safari can report "interrupted" or leave resume pending until a fresh gesture.
    void context.resume().then(() => {
      if (context.state === 'running') this.recoverAudio();
    }).catch(() => {}).finally(() => {
      if (this.resumeRequest === request) this.resumeRequest = undefined;
    });
  }

  setPrivateOutput(quiet: boolean) {
    if (this.closed || quiet === this.state.privateOutput) return;
    this.update({ privateOutput: quiet });
    void this.output?.setPrivateOutput(quiet);
  }

  setMode(mode: CallMode) {
    if (this.closed || mode === this.state.mode) return;
    this.stopClip(false);
    this.vad.reset();
    this.micAfter = performance.now() + MIC_COOLDOWN_MS;
    this.resumeAudio(true);
    if (this.liveReady && this.state.recording) this.live?.finishInput();
    this.update({mode,recording:false,issue:undefined});
  }

  setMuted(muted: boolean) {
    if (this.closed || muted === this.state.muted) return;
    if (muted) this.stopClip(false);
    this.vad.reset();
    this.micAfter = performance.now() + MIC_COOLDOWN_MS;
    if (!muted) this.output?.setMicCategory(false);
    if (muted && this.liveReady) this.live?.finishInput();
    this.update({muted,...(this.liveReady&&muted?{recording:false}:{})});
    if (muted) this.output?.setMicCategory(true);
    this.resumeAudio(true);
  }

  manualTalk() {
    if (this.closed || this.state.phase !== 'listening' || this.state.mode !== 'manual' || this.state.muted) return;
    if (this.liveReady) {
      if (this.state.recording) {this.live?.finishInput();this.update({recording:false});}
      else this.update({recording:true});
      return;
    }
    if (this.pendingLiveWrites) return;
    if (this.clip) this.stopClip(performance.now() - this.clip.started >= MIN_MANUAL_MS);
    else this.record();
  }

  private record() {
    if (this.clip || this.closed || !this.stream || this.state.phase !== 'listening' || this.state.muted) return;
    let clip: Clip | undefined;
    try {
      this.resumeAudio(true);
      const mimeType = recorderMime(type => typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(type));
      const recorder = new MediaRecorder(this.stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: 64_000 });
      const item: Clip = { recorder, chunks: [], bytes: 0, started: performance.now(), stopping: false, send: false };
      clip = this.clip = item;
      this.syncMic();
      recorder.ondataavailable = ({ data }) => {
        if (this.closed || this.clip !== item || !data.size || (item.stopping && !item.send)) return;
        item.bytes += data.size;
        if (item.bytes > MAX_AUDIO_BYTES) {
          item.chunks = [];
          item.send = false;
          this.stopClip(false, 'clip');
          return;
        }
        item.chunks.push(data);
      };
      recorder.onstop = () => this.finishClip(item);
      recorder.onerror = () => this.stopClip(false, 'recording');
      recorder.start(250);
      item.timer = setTimeout(() => this.stopClip(this.state.mode === 'manual' || this.vad.hasSpeech()), MAX_RECORDING_MS);
      this.update({ recording: true, issue: undefined });
    } catch {
      if (clip) this.releaseClip(clip);
      this.vad.reset();
      this.micAfter = performance.now() + 750;
      this.update({ recording: false, issue: 'recording' });
    }
  }

  private stopClip(send: boolean, issue?: VoiceIssue) {
    const clip = this.clip;
    if (!clip) return;
    if (issue) this.update({ issue });
    if (clip.stopping) return;
    clip.stopping = true;
    clip.send = send && !this.closed;
    clearTimeout(clip.timer);
    if (clip.send) this.update({ phase: 'thinking', recording: false, provider: undefined });
    else this.update({ recording: false });
    if (clip.recorder.state !== 'inactive') {
      // If a browser never signals completion, recover instead of leaving the call stuck.
      clip.timer = setTimeout(() => {
        if (this.clip !== clip) return;
        this.releaseClip(clip);
        this.listen({ issue: 'recording' });
      }, 2500);
      try { clip.recorder.stop(); return; } catch { clip.send = false; }
    }
    this.finishClip(clip);
  }

  private releaseClip(clip: Clip) {
    clearTimeout(clip.timer);
    clip.recorder.ondataavailable = clip.recorder.onstop = clip.recorder.onerror = null;
    if (this.clip === clip) this.clip = undefined;
    this.syncMic();
  }

  private finishClip(clip: Clip) {
    if (this.clip !== clip || this.closed) return;
    this.releaseClip(clip);
    if (!clip.send || !clip.bytes) {
      this.listen({ ...(clip.send ? { issue: 'recording' as const } : {}) }, this.state.issue ? 750 : 0);
      return;
    }
    const audio = new Blob(clip.chunks, { type: clip.recorder.mimeType || clip.chunks[0]?.type });
    void this.exchange(audio);
  }

  private async prewarmFillers() {
    const {language, gender} = this.options;
    try {
      const warm = await requestVoiceFillers(language, gender, this.fillerWarmup.signal);
      if (this.closed || !warm) return;
      this.fillerVoice = warm.voice;
      warm.clips.forEach((clip, index) => { if (clip) this.fillerUrls.set(index, URL.createObjectURL(clip)); });
    } catch { /* Optional audio must not interfere with starting a call. */ }
  }

  private playFiller(signal: AbortSignal) {
    if (this.closed || signal.aborted || this.state.phase !== 'thinking' ||
        (this.lastReplyVoice !== undefined && this.lastReplyVoice !== this.fillerVoice)) return;
    const choices = [...this.fillerUrls].filter(([index]) => index !== this.lastFiller);
    if (!choices.length) return;
    const [index, url] = choices[Math.floor(Math.random() * choices.length)];
    const {audio} = this.options;
    const originalVolume = audio.volume;
    const finish = () => {
      if (this.finishFiller !== finish) return;
      this.finishFiller = undefined;
      clearTimeout(limit);
      audio.removeEventListener('ended', finish);
      audio.removeEventListener('error', finish);
      // Always detach the filler before starting another voice, and keep its prewarmed URL for later turns.
      this.clearPlayer();
      audio.volume = originalVolume;
      this.update({fillerPlaying:false});
    };
    const limit = setTimeout(finish, FILLER_LIMIT_MS);
    this.finishFiller = finish;
    try {
      audio.addEventListener('ended', finish);
      audio.addEventListener('error', finish);
      audio.volume = .85;
      audio.src = url;
      const started = audio.play();
      this.lastFiller = index;
      this.update({fillerPlaying:true});
      void started.catch(finish); // Ignore autoplay denial; a filler never requests a new gesture.
    } catch { finish(); }
  }

  private stopFiller() {
    clearTimeout(this.fillerTimer);
    this.fillerTimer = undefined;
    this.finishFiller?.();
  }

  private async exchange(audio: Blob) {
    const turn = new AbortController();
    this.turn = turn;
    const { signal } = turn;
    const { language, gender, onCaption, onMessage } = this.options;
    let stage: VoiceIssue = 'transcribe';
    this.fillerTimer = setTimeout(() => this.playFiller(signal), FILLER_DELAY_MS);
    try {
      const content = await requestTranscription(audio, language, signal);
      signal.throwIfAborted();
      if (!content) return;
      if (isPrivateSpeech(content)) throw new VoiceClientError('private');
      stage = 'reply';
      onCaption({ role: 'user', text: content });
      const { text, sources } = await requestVoiceReply({ messageId: crypto.randomUUID(), callId: this.callId, language, content }, signal, onMessage);
      signal.throwIfAborted();
      this.completed++;
      onCaption({ role: 'assistant', text, sources });
      stage = 'playback';
      const readable = spokenText(text);
      if (!readable) return;
      let replyVoice: string | null = null;
      const playback = await requestVoiceAudio(readable, language, gender, signal, undefined, (provider, voice) => {
        replyVoice = provider === 'edge_tts' ? voice : null;
        if (!replyVoice || (this.fillerVoice && replyVoice !== this.fillerVoice)) {
          this.lastReplyVoice = null;
          this.stopFiller();
        }
      }).catch(error => {
        signal.throwIfAborted();
        if (error instanceof VoiceClientError) throw error;
        return null;
      });
      signal.throwIfAborted();
      this.stopFiller();
      this.update({phase:'speaking'});
      if (playback) {
        try { await this.play(playback.blob, playback.provider, signal, replyVoice); return; }
        catch {
          signal.throwIfAborted();
          this.clearPlayer();
          this.update({ provider: undefined, needsPlaybackTap: false });
        }
      }
      await this.synthesize(readable, signal);
    } catch (error) {
      if (!signal.aborted && !this.closed) this.update({ issue: error instanceof VoiceClientError ? error.code : stage });
    } finally {
      if (this.turn === turn) {
        this.turn = undefined;
        this.stopFiller();
        this.clearPlayer();
        this.listen({}, stage === 'playback' ? MIC_COOLDOWN_MS : 0);
      }
    }
  }

  private play(blob: Blob, provider: VoiceProvider | undefined, signal: AbortSignal, voice: string | null): Promise<void> {
    const { audio } = this.options;
    this.objectUrl = URL.createObjectURL(blob);
    audio.src = this.objectUrl;
    return waitForPlayback(signal, finish => {
      let active = true;
      let pending = false;
      const playing = () => {
        this.lastReplyVoice = voice;
        this.update({ provider });
      };
      const ended = () => finish();
      const failed = () => finish(new VoiceClientError('playback'));
      audio.addEventListener('playing', playing, { once: true });
      audio.addEventListener('ended', ended);
      audio.addEventListener('error', failed);
      const attempt = (retry: boolean) => {
        if (pending) return;
        pending = true;
        void audio.play().catch(error => {
          if (!active || signal.aborted) return;
          if (!retry && error?.name === 'NotAllowedError') {
            this.playbackGesture = () => attempt(true);
            this.update({ needsPlaybackTap: true });
          } else failed();
        }).finally(() => { pending = false; });
      };
      this.resumeAudio();
      attempt(false);
      this.recoverPlayer = () => { if (!audio.ended) attempt(false); };
      return () => {
        active = false;
        this.recoverPlayer = undefined;
        this.playbackGesture = undefined;
        audio.removeEventListener('playing', playing);
        audio.removeEventListener('ended', ended);
        audio.removeEventListener('error', failed);
      };
    });
  }

  private synthesize(text: string, signal: AbortSignal): Promise<void> {
    this.lastReplyVoice = null;
    const synth = window.speechSynthesis;
    if (!synth || typeof SpeechSynthesisUtterance === 'undefined') return Promise.reject(new VoiceClientError('playback'));
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = this.options.language === 'ar' ? 'ar-EG' : 'en-US';
    // Speech synthesis has its own output path; set volume before queueing the utterance.
    utterance.volume = this.state.privateOutput ? PRIVATE_VOLUME : 1;
    const voices = synth.getVoices().filter(voice => voice.localService);
    utterance.voice = voices.find(voice => voice.lang.toLowerCase() === utterance.lang.toLowerCase()) ??
      voices.find(voice => voice.lang.toLowerCase().split(/[-_]/)[0] === this.options.language) ?? null;
    this.browserSpeaking = true;
    return waitForPlayback(signal, finish => {
      utterance.onstart = () => this.update({ provider: 'browser_fallback' });
      utterance.onend = () => { this.browserSpeaking = false; finish(); };
      utterance.onerror = () => { this.browserSpeaking = false; finish(new VoiceClientError('playback')); };
      synth.speak(utterance);
      return () => { utterance.onstart = utterance.onend = utterance.onerror = null; };
    });
  }

  private clearPlayer() {
    const { audio } = this.options;
    audio.pause();
    if (audio.hasAttribute('src')) { audio.removeAttribute('src'); audio.load(); }
    // Keep the URL attached through playback and autoplay retries; release it only after detaching.
    const url = this.objectUrl;
    this.objectUrl = undefined;
    if (url) URL.revokeObjectURL(url);
    if (this.browserSpeaking) { this.browserSpeaking = false; window.speechSynthesis?.cancel(); }
  }

  allowPlayback() {
    if (this.closed) return;
    const retry = this.playbackGesture;
    this.resumeAudio(true);
    if (!retry) return;
    this.playbackGesture = undefined;
    this.update({ needsPlaybackTap: false });
    retry();
  }

  interrupt() {
    if (this.closed || (this.state.phase !== 'speaking' && !this.state.fillerPlaying)) return;
    if (this.liveReady) {
      this.live?.interrupt();
      this.listen();
      if (this.state.mode==='manual') this.manualTalk();
      return;
    }
    this.turn?.abort();
    this.turn = undefined;
    this.stopFiller();
    this.clearPlayer();
    this.listen({ issue: undefined }, MIC_COOLDOWN_MS);
    if (this.state.mode === 'manual' && !this.state.muted) this.manualTalk();
  }

  async hangUp(): Promise<Message | null> {
    if (this.closed) return null;
    const duration = this.state.startedAt === null ? 0 : Math.max(0, Math.round(performance.now() - this.state.startedAt));
    this.ending=true;
    this.dispose(true);
    const timeout=setTimeout(()=>this.lifetime.abort(),8_000);
    try {await this.liveWrites;} finally {clearTimeout(timeout);this.lifetime.abort();}
    // Deliberately separate from the call's abort scope: explicit hang-up can unmount the overlay.
    return this.completed>=2 ? requestCallSummary(this.callId, duration).catch(() => null) : null;
  }

  dispose(drain=false) {
    if (!drain) this.lifetime.abort();
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.recoveryTimer);
    if (this.context) document.removeEventListener('visibilitychange', this.visibilityChanged);
    this.context?.removeEventListener('statechange', this.recoverAudio);
    this.live?.close();
    this.live=undefined;
    this.liveReady=false;
    this.fillerWarmup.abort();
    this.turn?.abort();
    this.turn = undefined;
    this.stopFiller();
    for (const url of this.fillerUrls.values()) URL.revokeObjectURL(url);
    this.fillerUrls.clear();
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    if (this.clip) {
      const clip = this.clip;
      this.releaseClip(clip);
      try { if (clip.recorder.state !== 'inactive') clip.recorder.stop(); } catch { /* already stopped */ }
    }
    for (const track of this.stream?.getTracks() ?? []) {
      track.removeEventListener('ended', this.inputEnded);
      track.stop();
    }
    this.clearPlayer();
    for (const node of [this.mic, this.player, this.micMeter, this.playMeter, this.liveMeter]) node?.disconnect();
    this.output?.dispose();
    void this.context?.close().catch(() => {});
  }
}

function waitForPlayback(signal: AbortSignal, register: (finish: (error?: Error) => void) => () => void) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    let cleanup: (() => void) | undefined;
    let settled = false;
    function finish(error?: Error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      cleanup?.();
      if (error) reject(error); else resolve();
    }
    const abort = () => finish(new DOMException('Call playback stopped', 'AbortError'));
    const timer = setTimeout(() => finish(new VoiceClientError('playback')), PLAYBACK_LIMIT_MS);
    signal.addEventListener('abort', abort, { once: true });
    try { cleanup = register(finish); if (settled) cleanup(); }
    catch { finish(new VoiceClientError('playback')); }
  });
}
