export const LIVE_INPUT_MIME = 'audio/pcm;rate=16000';
export const LIVE_OUTPUT_RATE = 24000;
const INPUT_RATE = 16000;

// Integrate a box filter over each output interval. Integer tick accounting
// preserves phase across callbacks at rates such as 44.1 kHz without drift.
export function createLivePcmResampler(sourceRate: number) {
  const rate = Math.round(sourceRate);
  let remaining = rate;
  let sum = 0;
  return {
    reset() { remaining = rate; sum = 0; },
    push(samples: Float32Array) {
      const size = Math.floor((rate - remaining + samples.length * INPUT_RATE) / rate);
      const bytes = new Uint8Array(size * 2);
      const view = new DataView(bytes.buffer);
      let offset = 0;
      for (const sample of samples) {
        let ticks = INPUT_RATE;
        while (ticks > 0) {
          const span = Math.min(remaining, ticks);
          sum += sample * span;
          remaining -= span;
          ticks -= span;
          if (!remaining) {
            const value = Math.max(-1, Math.min(1, sum / rate));
            view.setInt16(offset, Math.round(value * (value < 0 ? 32768 : 32767)), true);
            offset += 2;
            remaining = rate;
            sum = 0;
          }
        }
      }
      return bytes;
    },
  };
}

export function livePcmBase64(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
}

export function decodeLivePcm(data: string): Float32Array<ArrayBuffer> | null {
  try {
    const bytes = atob(data);
    if (!bytes.length || bytes.length % 2) return null;
    const samples = new Float32Array(bytes.length / 2);
    for (let i = 0; i < samples.length; i++) {
      const bits = bytes.charCodeAt(i * 2) | bytes.charCodeAt(i * 2 + 1) << 8;
      samples[i] = (bits << 16 >> 16) / 32768;
    }
    return samples;
  } catch {
    return null;
  }
}
