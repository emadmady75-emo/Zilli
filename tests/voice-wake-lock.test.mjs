import assert from 'node:assert/strict';
import test from 'node:test';

const lifecycle = () => import('../src/lib/voice/useWakeLock.ts');
const tick = () => new Promise(resolve => setImmediate(resolve));
function sentinel() {
  return Object.assign(new EventTarget(), { released: false, calls: 0, async release() {
    this.calls++;
    this.released = true;
    // In browsers the event may arrive after a new sentinel is already installed.
  } });
}
function fixture() {
  const pending = [];
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const wakeLock = { request(type) {
    assert.equal(type, 'screen');
    return new Promise(resolve => pending.push(resolve));
  } };
  const visibility = state => { page.visibilityState = state; page.dispatchEvent(new Event('visibilitychange')); };
  return { pending, page, wakeLock, visibility };
}

test('a late wake-lock request is released without replacing the current visible request', async () => {
  const { keepCallScreenAwake } = await lifecycle();
  const { pending, page, wakeLock, visibility } = fixture();
  const stop = keepCallScreenAwake(page, wakeLock);
  visibility('hidden');
  visibility('visible');
  visibility('visible');
  assert.equal(pending.length, 2);
  const current = sentinel();
  const stale = sentinel();
  pending[1](current);
  pending[0](stale);
  await tick();
  assert.equal(stale.calls, 1);
  assert.equal(current.calls, 0);
  stop();
  assert.equal(current.calls, 1);
});

test('a delayed release event cannot clear a replacement lock', async () => {
  const { keepCallScreenAwake } = await lifecycle();
  const { pending, page, wakeLock, visibility } = fixture();
  const stop = keepCallScreenAwake(page, wakeLock);
  const old = sentinel();
  pending[0](old);
  await tick();
  visibility('hidden');
  visibility('visible');
  const next = sentinel();
  pending[1](next);
  await tick();
  old.dispatchEvent(new Event('release'));
  visibility('visible');
  assert.equal(pending.length, 2);
  stop();
  assert.equal(next.calls, 1);
});

test('teardown stops listening and releases a request that resolves after hang-up', async () => {
  const { keepCallScreenAwake } = await lifecycle();
  const { pending, page, wakeLock, visibility } = fixture();
  const stop = keepCallScreenAwake(page, wakeLock);
  stop();
  visibility('hidden');
  visibility('visible');
  const late = sentinel();
  pending[0](late);
  await tick();
  assert.equal(pending.length, 1);
  assert.equal(late.calls, 1);
});
