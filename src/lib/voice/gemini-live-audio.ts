import { LIVE_OUTPUT_RATE } from './gemini-live-pcm.ts';

const WORKLET_URL = '/voice/gemini-live-input.js';
const WORKLET_NAME = 'gemini-live-input';
const WORKLET_TIMEOUT_MS = 1_200;
const MAX_QUEUED_OUTPUT_SECONDS = 45;
const OUTPUT_LEAD_SECONDS = .02;

function workletAvailable(context: AudioContext, signal: AbortSignal): Promise<boolean> {
  if (!context.audioWorklet || typeof AudioWorkletNode === 'undefined' || signal.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const finish = (loaded: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      resolve(loaded);
    };
    const abort = () => finish(false);
    const timer = setTimeout(abort, WORKLET_TIMEOUT_MS);
    signal.addEventListener('abort', abort, { once: true });
    void Promise.resolve().then(() => {
      if (!signal.aborted) return context.audioWorklet.addModule(WORKLET_URL);
    }).then(() => finish(!signal.aborted), abort);
  });
}

export async function createLiveCapture(
  context: AudioContext,
  stream: MediaStream,
  analyser: AnalyserNode | null,
  signal: AbortSignal,
  onSamples: (samples: Float32Array) => void,
  onFailure: () => void,
) {
  const preferWorklet = await workletAvailable(context, signal);
  if (signal.aborted) return;
  let mic: MediaStreamAudioSourceNode | undefined;
  let gate: GainNode | undefined;
  let silent: GainNode | undefined;
  let worklet: AudioWorkletNode | undefined;
  let script: ScriptProcessorNode | undefined;
  let active = false;
  let disposed = false;
  let generation = 0;

  const dispose = () => {
    disposed = true;
    active = false;
    if (gate) gate.gain.value = 0;
    if (worklet) {
      worklet.port.onmessage = null;
      worklet.onprocessorerror = null;
      worklet.port.close();
    }
    if (script) script.onaudioprocess = null;
    for (const node of [mic, gate, worklet, script, silent]) node?.disconnect();
  };

  try {
    mic = context.createMediaStreamSource(stream);
    gate = context.createGain();
    gate.channelCount = 1;
    gate.channelCountMode = 'explicit';
    gate.gain.value = 0;
    silent = context.createGain();
    silent.gain.value = 0;

    if (preferWorklet) {
      try {
        worklet = new AudioWorkletNode(context, WORKLET_NAME, {
          numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
        });
      } catch {
        // The browser could load the module but not instantiate the processor.
      }
    }
    if (worklet) {
      worklet.port.onmessage = ({ data }) => {
        if (active && data?.generation === generation && data.samples instanceof Float32Array) onSamples(data.samples);
      };
      worklet.onprocessorerror = onFailure;
    } else {
      script = context.createScriptProcessor(1024, 1, 1);
      script.onaudioprocess = event => {
        if (active) onSamples(event.inputBuffer.getChannelData(0));
      };
    }
    const processor = worklet ?? script!;
    mic.connect(gate);
    gate.connect(processor);
    // The supplied analyser is a passive tap, never a path to speakers.
    if (analyser) gate.connect(analyser);
    processor.connect(silent);
    silent.connect(context.destination);
    return {
      setActive(next: boolean) {
        if (disposed || active === next) return;
        active = next;
        gate!.gain.value = next ? 1 : 0;
        worklet?.port.postMessage({ active: next, generation: ++generation });
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

export function createLivePlayback(
  context: AudioContext, analyser: AnalyserNode | null, onSpeaking: (speaking: boolean) => void,
  output: AudioNode = context.destination,
) {
  const queued = new Set<AudioBufferSourceNode>();
  let tail = 0;
  let speaking = false;
  const setSpeaking = (next: boolean) => {
    if (next === speaking) return;
    speaking = next;
    onSpeaking(next);
  };
  return {
    play(samples: Float32Array<ArrayBuffer>, onEnded: () => void) {
      const now = context.currentTime;
      // Add a small lead only when starting/recovering, not between chunks.
      const start = tail > now ? tail : now + OUTPUT_LEAD_SECONDS;
      if (start + samples.length / LIVE_OUTPUT_RATE - now > MAX_QUEUED_OUTPUT_SECONDS) {
        throw new Error('Gemini Live playback is backlogged.');
      }
      const buffer = context.createBuffer(1, samples.length, LIVE_OUTPUT_RATE);
      buffer.copyToChannel(samples, 0);
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.onended = () => {
        if (!queued.delete(source)) return;
        source.onended = null;
        source.disconnect();
        if (!queued.size) {
          tail = 0;
          setSpeaking(false);
        }
        onEnded();
      };
      try {
        source.connect(output);
        if (analyser) source.connect(analyser);
        queued.add(source);
        source.start(start);
      } catch (error) {
        queued.delete(source);
        source.onended = null;
        source.disconnect();
        throw error;
      }
      tail = start + buffer.duration;
      setSpeaking(true);
    },
    flush() {
      for (const source of queued) {
        source.onended = null;
        // Disconnect first to cut currently playing and scheduled buffers alike.
        source.disconnect();
        try { source.stop(); } catch { /* Already stopped. */ }
      }
      queued.clear();
      tail = 0;
      setSpeaking(false);
    },
  };
}
