export const MAX_AUDIO_BYTES = 3_500_000;
export const MAX_RECORDING_MS = 30_000;
const START_RMS = .027;
const SPEECH_RMS = .014;
const CONFIRM_MS = 80;
const BLIP_MS = 250;
const SILENCE_MS = 1_500;

type VadAction = 'start' | 'send' | 'discard';

export function createVad() {
  let started: number | null = null;
  let lastVoice = 0;
  let voicedMs = 0;
  let lastSample = 0;
  let wasVoiced = false;
  function reset() {
    started = null;
    voicedMs = 0;
    wasVoiced = false;
  }
  return {
    reset,
    hasSpeech: () => voicedMs >= CONFIRM_MS,
    sample(level: number, now: number): VadAction | undefined {
      if (started === null) {
        if (level < START_RMS) return;
        started = lastVoice = lastSample = now;
        wasVoiced = true;
        return 'start';
      }
      if (level >= SPEECH_RMS) {
        if (wasVoiced) voicedMs += Math.min(now - lastSample, 50);
        lastVoice = now;
      }
      wasVoiced = level >= SPEECH_RMS;
      lastSample = now;
      if (voicedMs >= CONFIRM_MS && now - lastVoice >= SILENCE_MS) {
        reset();
        return 'send';
      }
      if (voicedMs < CONFIRM_MS && now - started >= BLIP_MS && !wasVoiced) {
        reset();
        return 'discard';
      }
    },
  };
}

export function rms(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length) || 0;
}

const FORMATS = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/ogg', 'audio/wav'];
export function recorderMime(supports: (mime: string) => boolean) {
  return FORMATS.find(supports);
}
