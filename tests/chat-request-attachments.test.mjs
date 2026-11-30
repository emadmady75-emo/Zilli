import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readChatRequest} from '../src/app/api/chat/request-body.ts';

const origin='http://localhost/api/chat';
const req=(body,headers)=>new Request(origin,{method:'POST',body,headers});
test('extracts ordered attachment-only multipart and keeps ordinary chat JSON compatible',async()=>{
  const form=new FormData();form.set('mode','message');form.set('content','');form.set('messageId',crypto.randomUUID());
  form.append('files',new File(['QA'], 'sample.txt',{type:'text/plain'}));form.append('files',new File(['{}'],'example.json',{type:'application/json'}));
  const result=await readChatRequest(req(form));
  assert.equal(result.body.content,'');assert.deepEqual(result.files.map(x=>x.name),['sample.txt','example.json']);
  assert.deepEqual(await readChatRequest(req('{"mode":"retry"}',{'content-type':'application/json'})),{body:{mode:'retry'},files:[]});
});
test('rejects oversized, mis-typed or excess uploads before AI or storage',async()=>{
  const large=new FormData();large.append('files',new File([new Uint8Array(10*1024*1024+1)],'large.txt'));
  assert.equal((await readChatRequest(req(large))).status,413);
  const four=new FormData();for(let i=0;i<4;i++)four.append('files',new File(['QA'],'x.txt'));
  assert.equal((await readChatRequest(req(four))).status,400);
  const mixed=new FormData();mixed.append('files','not a file');
  assert.equal((await readChatRequest(req(mixed))).status,400);
  assert.equal((await readChatRequest(req(' '.repeat(28001),{'content-type':'application/json'}))).status,413);
});
