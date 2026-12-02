import assert from 'node:assert/strict';
import test from 'node:test';
import * as chat from '../src/lib/timeline/chat-client.ts';
const { requestUserReaction } = chat;

const id = '81000000-0000-4000-8000-000000000001';

test('a reaction request uses PATCH and reads the server’s toggle result', async () => {
  const { signal } = new AbortController();
  const sender = async (path, init) => {
    assert.equal(path, `/api/messages/${id}/reaction`);
    assert.equal(init.method, 'PATCH');
    assert.equal(init.signal, signal);
    assert.deepEqual(JSON.parse(init.body), { reaction: '❤️' });
    return Response.json({ id, user_reaction: null });
  };
  assert.equal(await requestUserReaction(id, '❤️', signal, sender), null);
});

test('a failed or malformed reaction receipt cannot update the timeline', async () => {
  const { signal } = new AbortController();
  for (const reply of [
    Response.json({ code: 'storage_failed' }, { status: 503 }),
    Response.json({ id: 'other', user_reaction: '❤️' }),
    Response.json({ id, user_reaction: '💡' }),
  ]) {
    await assert.rejects(requestUserReaction(id, '❤️', signal, async () => reply), /Reaction update failed/);
  }
});

test('chat sends a quote ID only for a new turn', () => {
  const { body } = chat.chatRequest({ mode: 'message', messageId: 'outgoing', content: 'About this', replyToMessageId: id });
  assert.equal(JSON.parse(body).replyToMessageId, id);
  const retry = chat.chatRequest({ mode: 'retry', messageId: 'outgoing', replyToMessageId: id });
  const fields = JSON.parse(retry.body);
  assert.equal(fields.retryMessageId, 'outgoing');
  assert.equal('replyToMessageId' in fields, false);
});

test('quoting with a file writes a plain multipart field, not a fake file part', () => {
  const file = new File(['example'], 'fixture.txt', { type: 'text/plain' });
  const request = chat.chatRequest({ mode: 'message', messageId: 'outgoing', content: 'Read', replyToMessageId: id, files: [file] });
  assert.equal(request.headers, undefined); // fetch sets the multipart boundary
  assert.equal(request.body.get('replyToMessageId'), id);
  assert.equal(request.body.get('files').name, file.name);
});
