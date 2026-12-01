import test from 'node:test';
import assert from 'node:assert/strict';
import { createVad, recorderMime, rms } from '../src/lib/voice/client.ts';

test('VAD captures the first loud frame and sends only after 1.5 seconds of quiet', () => {
  const vad = createVad();
  assert.equal(vad.sample(.002, 0), undefined);
  assert.equal(vad.sample(.05, 10), 'start');
  for (let t = 30; t <= 130; t += 20) assert.equal(vad.sample(.05, t), undefined);
  assert.equal(vad.sample(.02, 200), undefined); // quiet syllable still counts as speech
  assert.equal(vad.sample(.002, 1699), undefined);
  assert.equal(vad.sample(.002, 1700), 'send');
});

test('VAD discards a transient without transcribing it', () => {
  const vad = createVad();
  assert.equal(vad.sample(.09, 50), 'start');
  assert.equal(vad.sample(.002, 320), 'discard');
  assert.equal(vad.sample(.002, 3000), undefined);
  assert.equal(vad.sample(.09, 3100), 'start');
});

test('MediaRecorder prefers Opus WebM and negotiates MP4 on Safari', () => {
  assert.equal(recorderMime(() => true), 'audio/webm;codecs=opus');
  assert.equal(recorderMime(type => type === 'audio/mp4'), 'audio/mp4');
  assert.equal(recorderMime(() => false), undefined);
});

test('PCM RMS measures actual waveform energy', () => {
  assert.equal(rms(new Float32Array([0, 0])), 0);
  assert.equal(rms(new Float32Array([.25, -.25])), .25);
});
