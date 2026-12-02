import assert from 'node:assert/strict';
import test from 'node:test';

const pcm = () => import('../src/lib/voice/gemini-live-pcm.ts');

test('resamples 44.1/48 kHz continuously across uneven capture blocks', async () => {
  const { createLivePcmResampler } = await pcm();
  for (const rate of [44100, 48000]) {
    const samples = Float32Array.from({ length: rate }, (_, index) => Math.sin(index / 8));
    const full = createLivePcmResampler(rate).push(samples);
    const split = createLivePcmResampler(rate);
    const output = [];
    for (let offset = 0; offset < samples.length; offset += 127) {
      output.push(...split.push(samples.subarray(offset, offset + 127)));
    }
    assert.equal(output.length, 16000 * 2);
    assert.deepEqual(Uint8Array.from(output), full);
  }
});

test('encodes clamped mono PCM16 little-endian and decodes the signed extrema', async () => {
  const { createLivePcmResampler, decodeLivePcm, LIVE_OUTPUT_RATE } = await pcm();
  const bytes = createLivePcmResampler(16000).push(Float32Array.of(-2, -.5, 0, .5, 2));
  assert.deepEqual([...bytes], [0, 128, 0, 192, 0, 0, 0, 64, 255, 127]);
  assert.equal(LIVE_OUTPUT_RATE, 24000);
  assert.deepEqual([...decodeLivePcm(btoa(String.fromCharCode(...bytes)))], [-1, -.5, 0, .5, 32767 / 32768]);
  assert.equal(decodeLivePcm('AA=='), null);
  assert.equal(decodeLivePcm('not base64!'), null);
});

test('averages capture samples and discards incomplete intervals on reset', async () => {
  const { createLivePcmResampler } = await pcm();
  const resampler = createLivePcmResampler(48000);
  assert.equal(resampler.push(Float32Array.of(1, 1)).length, 0);
  resampler.reset();
  assert.deepEqual([...resampler.push(Float32Array.of(-1, 0, 1, .5, .5, .5))], [0, 0, 0, 64]);
});
