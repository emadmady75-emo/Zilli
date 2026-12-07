import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { chatRequest } from '../src/lib/timeline/chat-client.ts';

const message = (content, mood_tag = 'anchor') => ({role:'assistant', content, mood_tag});

test('an explicit voice note uses JSON while ordinary sends and retries are unmarked', () => {
  const voice = chatRequest({mode:'message', content:'hello', messageId:'v1', voiceNote:true});
  assert.equal(voice.headers['Content-Type'], 'application/json');
  assert.equal(JSON.parse(voice.body).voiceNote, true);
  assert.equal(JSON.parse(voice.body).content, 'hello');
  assert.equal(JSON.parse(chatRequest({mode:'message', content:'hello'}).body).voiceNote, undefined);
  assert.equal(JSON.parse(chatRequest({mode:'retry', messageId:'v1', voiceNote:true}).body).voiceNote, undefined);
});

test('chat preserves the active room for typed turns, multipart attachments, voice notes and retries', () => {
  const spaceId='79000000-0000-4000-8000-000000000001';
  assert.equal(JSON.parse(chatRequest({mode:'message',content:'hi',spaceId}).body).spaceId,spaceId);
  assert.equal(chatRequest({mode:'message',spaceId,files:[new File(['fixture'],'note.txt')]}).body.get('spaceId'),spaceId);
  assert.equal(JSON.parse(chatRequest({mode:'message',content:'voice',voiceNote:true,spaceId}).body).spaceId,spaceId);
  assert.equal(JSON.parse(chatRequest({mode:'retry',messageId:'message',spaceId}).body).spaceId,spaceId);
  assert.equal(JSON.parse(chatRequest({mode:'first_encounter',spaceId:'main'}).body).spaceId,'main');
});

test('Copy uses readable text, validated summaries and public search overlays, never vault text or internal tags', async () => {
  const { messageCopyText } = await import('../src/lib/timeline/message-copy.ts');
  assert.equal(messageCopyText(message('[[VOICE_NOTE]]\n**Hello!**\n- Nice work 🎉')), 'Hello!\n- Nice work 🎉');
  assert.equal(messageCopyText(message('Hello <!-- invisible --> <strong>there</strong> `a < b`')), 'Hello there `a < b`');
  const summary = {version:1, title:'Our call', durationMs:5000, bullets:['First point.', 'Second point']};
  assert.equal(messageCopyText(message(JSON.stringify(summary), 'call_summary')), 'Our call\n• First point.\n• Second point');
  for (const input of ['[Private vault reply]','[رد خاص بالخزنة]','[Live search reply — shown in this session]','I found it in your vault:\nTEST_SECRET','[Private vault reply]\nTEST_SECRET']) {
    assert.equal(messageCopyText(message(input)), '');
  }
  assert.equal(messageCopyText(message('{bad JSON', 'call_summary')), '');
  assert.equal(messageCopyText(message('[رد بحث مباشر — يظهر في الجلسة الحالية]'),'**نتيجة موثقة**'),'نتيجة موثقة');
  assert.equal(messageCopyText(message('[رد خاص بالخزنة]'),'private overlay text'),'');
});

function fixture({late = false} = {}) {
  let release, stops = 0, now = 0, id = 0, recorder;
  const stream = {getTracks: () => [{stop: () => {stops++;}}]};
  const timers = new Map();
  class Recorder {
    static isTypeSupported(mime) {return mime === 'audio/mp4';}
    constructor(_, options) {this.mimeType = options.mimeType; this.state = 'inactive'; recorder = this;}
    start() {this.state = 'recording';}
    stop() {this.state = 'inactive'; this.onstop?.();}
    emit(blob) {this.ondataavailable?.({data:blob});}
  }
  const dependencies = {
    mediaDevices:{getUserMedia:()=>late?new Promise(resolve=>{release=()=>resolve(stream);}):Promise.resolve(stream)},
    Recorder, now:()=>now,
    schedule:(callback, ms)=>{timers.set(++id,{callback,at:now+ms});return id;},
    unschedule:id=>timers.delete(id),
  };
  async function start() {
    const { startVoiceNoteRecording } = await import('../src/lib/voice/voice-note-recorder.ts');
    const results = [], abort = new AbortController();
    const pending = startVoiceNoteRecording(abort.signal,result=>results.push(result),dependencies);
    return {results, abort, pending};
  }
  return {start, get stops(){return stops;}, get recorder(){return recorder;}, release:()=>release(), tick(ms){now+=ms;for(const [id,timer] of timers)if(timer.at<=now){timers.delete(id);timer.callback();}}};
}

test('the 90-second cap finalizes audio locally and releases capture', async () => {
  const f=fixture(), {results,pending}=await f.start();
  await pending;
  assert.equal(f.recorder.mimeType,'audio/mp4');
  f.recorder.emit(new Blob(['synthetic audio'],{type:'audio/mp4'}));
  f.tick(89_999);
  assert.equal(results.length,0);
  f.tick(1);
  assert.equal(f.stops,1);
  assert.equal(results.length,1);
  assert.equal(results[0].capped,true);
  assert.equal(await results[0].audio.text(),'synthetic audio');
});

test('audio larger than 3.5 MB is discarded and capture is released', async () => {
  const f=fixture(), {results,pending}=await f.start();
  await pending;
  f.recorder.emit(new Blob([new Uint8Array(3_500_001)],{type:'audio/mp4'}));
  assert.equal(f.stops,1);
  assert.deepEqual(results,[{issue:'clip'}]);
});

test('cancelling during microphone permission releases tracks if permission arrives later', async () => {
  const f=fixture({late:true}), {results,abort,pending}=await f.start();
  abort.abort();
  f.release();
  await assert.rejects(pending,{name:'AbortError'});
  assert.equal(f.stops,1);
  assert.equal(f.recorder,undefined);
  assert.deepEqual(results,[]);
});

test('cancel after capture starts discards the recording and releases tracks', async () => {
  const f=fixture(), {results,abort,pending}=await f.start();
  await pending;
  f.recorder.emit(new Blob(['discard'],{type:'audio/mp4'}));
  abort.abort();
  assert.equal(f.stops,1);
  assert.deepEqual(results,[]);
});

test('timeline wires saved voice markers and sources into copy, recording and playback controls', () => {
  const workspace=readFileSync(new URL('../src/components/workspace.tsx',import.meta.url),'utf8');
  assert.match(workspace,/\bvoiceNote:\s*true/);
  assert.match(workspace,/<VoiceNotePlayer\b/);
  assert.match(workspace,/m\.voice_note/);
  assert.match(workspace,/\bcopyText=\{/);
  assert.match(workspace,/sessionReplies\[m\.id\]\?\.sources\s*\?\?\s*m\.search_sources/);
});
