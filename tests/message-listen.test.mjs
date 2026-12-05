import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { messageListenText } from '../src/lib/voice/listen-text.ts';
import { createMessageListenSession, requestMessageListenAudio } from '../src/lib/voice/listen-session.ts';

const assistant = content => ({ role: 'assistant', mood_tag: 'anchor', content });

test('Listen only narrates speakable assistant text, without markdown or sources', () => {
  assert.equal(messageListenText(assistant('## **أهلاً** 👋\n- [المصدر](https://example.com/news)\n```js\nsecret\n```')), 'أهلاً المصدر');
  assert.equal(messageListenText({ ...assistant('User text.'), role: 'user' }), '');
  assert.equal(messageListenText(assistant('👋 https://example.com')), '');
});

test('vault replies and commands stay silent even when the visible session text contains a secret', () => {
  for (const marker of ['[Private vault reply]', '[رد خاص بالخزنة]']) {
    assert.equal(messageListenText(assistant(marker), 'Vault-only value'), '');
  }
  assert.equal(messageListenText(assistant('Save this secret: pin: 1234')), '');
  assert.equal(messageListenText(assistant('I found it in your vault:\nSYNTHETIC_SECRET')), '');
});

test('a grounded message can narrate its visible session answer, never its history placeholder', () => {
  for (const marker of ['[Live search reply — shown in this session]', '[رد بحث مباشر — يظهر في الجلسة الحالية]']) {
    assert.equal(messageListenText(assistant(marker)), '');
    assert.equal(messageListenText(assistant(marker), `**${marker}**`), '');
    assert.equal(messageListenText(assistant(marker), 'The result is ready.'), 'The result is ready.');
  }
});

test('a call summary narrates only its validated title and bullets', () => {
  const summary = { version: 1, title: 'Our call', durationMs: 5000, bullets: ['First point.', 'Second point'] };
  const message = { ...assistant(JSON.stringify(summary)), mood_tag: 'call_summary' };
  assert.equal(messageListenText(message, 'Ignored session text'), 'Our call. First point. Second point.');
  assert.equal(messageListenText({ ...message, content: '{malformed' }), '');
  assert.equal(messageListenText({ ...message, content: JSON.stringify({ ...summary, bullets: ['First point.', '[رد خاص بالخزنة]'] }) }), '');
});

const clip = (messageId, overrides) => ({ messageId, text: `Message ${messageId}`, language: 'en', companionGender: 'female', voicePreset: 'aoede', ...overrides });
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(options = {}) {
  const played = [], revoked = [], states = [], requests = [], canceled = [];
  let sequence = 0;
  const audio = {
    src: '', paused: true, onended: null, onerror: null,
    play() { this.paused = false; played.push(this.src); return Promise.resolve(); },
    pause() { this.paused = true; },
    removeAttribute() { this.src = ''; },
    load() {},
  };
  const render = (input, signal) => {
    requests.push({ input, signal });
    return options.render ? options.render(input, signal) : Promise.resolve(new Blob(['sample'], {type:'audio/wav'}));
  };
  const output = createMessageListenSession({audio, render, onState: state => states.push(state),
    createUrl: () => `blob:test/${++sequence}`, revokeUrl: url => revoked.push(url),
    speak: options.speak && ((input, callbacks) => {
      options.speak(input, callbacks);
      return () => canceled.push(input.messageId);
    }),
  });
  return { audio, output, played, revoked, states, requests, canceled };
}

test('a replay of the same message, voice and language skips synthesis and plays inside the click', async () => {
  const f = fixture();
  f.output.toggle(clip('m1'));
  assert.match(f.played.at(-1), /^data:audio\/wav;base64,/);
  assert.equal(f.states.at(-1).phase, 'loading');
  await flush();
  assert.equal(f.states.at(-1).phase, 'playing');
  f.audio.onended();
  assert.equal(f.states.at(-1), null);
  f.output.toggle(clip('m1'));
  assert.equal(f.played.at(-1), 'blob:test/1');
  assert.equal(f.requests.length, 1);

  for (const input of [clip('m1', {voicePreset:'kore'}), clip('m1', {language:'ar', voicePreset:'kore'})]) {
    f.output.toggle(input);
    await flush();
  }
  assert.equal(f.requests.length, 3);
});

test('a voice note pauses and resumes from its existing audio without another synthesis', async () => {
  const f=fixture(),note=clip('m1',{pausable:true});
  f.output.toggle(note);
  await flush();
  assert.equal(f.states.at(-1).canPause,true);
  f.audio.currentTime=1.5;
  f.output.toggle(note);
  assert.equal(f.states.at(-1).phase,'paused');
  assert.equal(f.audio.src,'blob:test/1');
  assert.equal(f.audio.paused,true);
  f.output.toggle(note);
  await flush();
  assert.equal(f.states.at(-1).phase,'playing');
  assert.equal(f.audio.currentTime,1.5);
  assert.equal(f.requests.length,1);
  f.output.toggle(clip('m2'));
  await flush();
  assert.equal(f.states.at(-1).messageId,'m2');
  f.output.shutdown();
});

test('the listen POST preserves audio MIME and sends no client-controlled voice name or preset', async () => {
  const signal = new AbortController().signal;
  const audio = await requestMessageListenAudio(clip('m1', {language:'ar'}), signal, async (url, options) => {
    assert.equal(url, '/api/voice/speak');
    assert.equal(options.method, 'POST');
    assert.deepEqual(JSON.parse(options.body), {text:'Message m1', language:'ar', companionGender:'female', purpose:'listen'});
    return new Response('sample', {headers:{'content-type':'audio/wav; rate=24000'}});
  });
  assert.equal(audio.type, 'audio/wav');
  assert.equal(await audio.text(), 'sample');
});

test('the room routes assistant bubbles and parsed summaries through one Listen control', () => {
  const workspace = readFileSync(new URL('../src/components/workspace.tsx', import.meta.url), 'utf8');
  const actions = readFileSync(new URL('../src/components/message-actions.tsx', import.meta.url), 'utf8');
  assert.match(workspace, /messageListenText\(m,\s*sessionReplies\[m.id\]\?\.sessionText,\s*summaries\.get\(m.id\)\?\?null\)/);
  assert.ok(/<MessageActions\b(?:(?!\/>)[\s\S])*?\blisten=\{listenText/.test(workspace));
  assert.match(actions, /<MessageListenButton\b/);
  assert.match(workspace, /const openCall=useCallback\(\(\)=>\{if\(!active.current\)\{stopListening\(\);setCall/);
  assert.match(workspace, /const handleLock=\(\)=>\{if\(hasPin\)\{clearListening\(\);lock\(\)/);
});

test('browser fallback prompts for a fresh gesture when the speech API never signals playback', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const f = fixture({render: async () => null, speak: () => {}});
  f.output.toggle(clip('m1'));
  await flush();
  assert.equal(f.states.at(-1).phase, 'loading');
  t.mock.timers.tick(5000);
  assert.equal(f.states.at(-1).phase, 'retry');
  assert.deepEqual(f.canceled, ['m1']);
  f.output.toggle(clip('m1'));
  t.mock.timers.tick(5000);
  assert.equal(f.states.at(-1).phase, 'failed');
  assert.equal(f.requests.length, 1);
  f.output.shutdown();
});

test('switching messages aborts the old request and ignores its late result', async () => {
  const pending = new Map();
  const f = fixture({render: input => new Promise(resolve => pending.set(input.messageId, resolve))});
  f.output.toggle(clip('first'));
  f.output.toggle(clip('second'));
  assert.equal(f.requests[0].signal.aborted, true);
  pending.get('first')(new Blob(['stale']));
  await flush();
  assert.equal(f.played.some(url => url.startsWith('blob:')), false);
  pending.get('second')(new Blob(['current']));
  await flush();
  assert.deepEqual(f.states.at(-1), {messageId:'second', phase:'playing'});
  f.output.stop();
  assert.equal(f.audio.paused, true);
  assert.equal(f.audio.src, '');
});

test('the 25-clip cache evicts the least recently used URL and revokes the rest on teardown', async () => {
  const f = fixture();
  for (let i = 0; i < 26; i++) {
    if (i === 25) {
      f.output.toggle(clip('m0'));
      await flush();
      f.audio.onended();
    }
    f.output.toggle(clip(`m${i}`));
    await flush();
    f.audio.onended();
  }
  assert.equal(f.requests.length, 26);
  assert.deepEqual(f.revoked, ['blob:test/2']);
  f.output.shutdown();
  assert.equal(new Set(f.revoked).size, 26);
  assert.equal(f.revoked.length, 26);
});

test('lock or identity teardown stops browser fallback and fences stale callbacks', async () => {
  let speech;
  const f = fixture({render: () => Promise.resolve(null), speak: (_input, callbacks) => {speech = callbacks; callbacks.start();}});
  f.output.toggle(clip('private-context'));
  await flush();
  assert.equal(f.states.at(-1).phase, 'playing');
  f.output.shutdown();
  speech.start(); speech.fail(); speech.end();
  assert.equal(f.states.at(-1), null);
  assert.deepEqual(f.canceled, ['private-context']);
  assert.equal(f.audio.src, '');
});

test('an autoplay denial retains the clip for a gesture retry with no second synthesis', async () => {
  const f = fixture();
  const play = f.audio.play;
  f.audio.play = function () {
    if (this.src.startsWith('blob:') && f.states.at(-1).phase !== 'retry') {
      f.audio.play = play;
      return Promise.reject(new DOMException('Activation required', 'NotAllowedError'));
    }
    return play.call(this);
  };
  f.output.toggle(clip('m1'));
  await flush();
  assert.equal(f.states.at(-1).phase, 'retry');
  assert.deepEqual(f.revoked, []);
  f.output.toggle(clip('m1'));
  assert.equal(f.played.at(-1), 'blob:test/1');
  assert.equal(f.requests.length, 1);
  await flush();
  assert.equal(f.states.at(-1).phase, 'playing');
});

test('authorization rejection never falls through to browser speech', async () => {
  let spoken = false;
  const f = fixture({render: (input, signal) => requestMessageListenAudio(input, signal,
    async () => Response.json({code:'unauthorized'}, {status:401})), speak: () => {spoken = true;}});
  f.output.toggle(clip('m1'));
  await flush();
  assert.equal(spoken, false);
  assert.equal(f.states.at(-1).phase, 'failed');
  assert.equal(f.audio.src, '');
});

test('a late play resolution cannot report detached audio as playing after a media error', async () => {
  const f = fixture();
  let resolve;
  const play = f.audio.play;
  f.audio.play = function () {
    if (this.src.startsWith('blob:')) return new Promise(done => {resolve = done;});
    return play.call(this);
  };
  f.output.toggle(clip('m1'));
  await flush();
  f.audio.onerror();
  assert.equal(f.states.at(-1).phase, 'failed');
  resolve();
  await flush();
  assert.equal(f.states.at(-1).phase, 'failed');
});
