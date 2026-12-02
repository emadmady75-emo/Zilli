class GeminiLiveInput extends AudioWorkletProcessor {
  active = false;
  generation = 0;
  position = 0;
  // About 20 ms per transferable raw sample packet; resampling is shared
  // with the ScriptProcessor fallback on the main thread.
  size = Math.round(sampleRate / 50);
  samples = new Float32Array(this.size);

  constructor() {
    super();
    this.port.onmessage = ({ data }) => {
      this.active = data.active;
      this.generation = data.generation;
      this.position = 0; // Never combine samples across mute generations.
    };
  }

  process(inputs) {
    const channels = inputs[0];
    if (!this.active || !channels?.length) return true;
    for (let i = 0; i < channels[0].length; i++) {
      let sample = 0;
      for (const channel of channels) sample += channel[i];
      this.samples[this.position++] = sample / channels.length;
      if (this.position === this.size) {
        this.port.postMessage({ generation: this.generation, samples: this.samples }, [this.samples.buffer]);
        this.samples = new Float32Array(this.size);
        this.position = 0;
      }
    }
    return true; // Leave all output channels silent.
  }
}

registerProcessor('gemini-live-input', GeminiLiveInput);
