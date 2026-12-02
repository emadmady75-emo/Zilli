import test from 'node:test';
import assert from 'node:assert/strict';
import { moodStream } from '../src/lib/ai/mood.ts';
import { streamWaterfall, waterfallConfig } from '../src/lib/ai/providers.ts';
import { soul } from '../src/lib/ai/soul.ts';
import { readChatRequest } from '../src/app/api/chat/request-body.ts';

const id='19f2b9d3-6c68-434b-a031-ff64dc48f625';
const persona={nickname:'عماد',name:'نور',gender:'female',userGender:'male',language:'ar'};
const chunked=(...pieces)=>(async function*(){yield*pieces;})();

test('fragmented reaction header stays hidden; only first valid leading tag counts',async()=>{
  const raw='[[MOOD:playful]][[REACT:❤️]]\nأيوه! [[REACT:🔥]] كويس';
  for(let i=0;i<raw.length;i++) {
    const events=await Array.fromAsync(moodStream(chunked(raw.slice(0,i),raw.slice(i))));
    assert.deepEqual(events.filter(e=>e.type==='reaction'),[{type:'reaction',reaction:'❤️'}]);
    assert.equal(events.filter(e=>e.type==='delta').map(e=>e.text).join(''),'أيوه!  كويس');
  }
  const events=await Array.fromAsync(moodStream(chunked('[[MOOD:anchor]]\n[[REACT:invalid]]\nNo [[REACT:👍')));
  assert.deepEqual(events,[{type:'mood',mood:'anchor'},{type:'delta',text:'No '}]);
});

test('a reaction is yielded only from the completed waterfall attempt',async()=>{
  const selected=waterfallConfig({GROQ_API_KEY:'fixture',OPENROUTER_API_KEY:'fixture'});
  assert.equal(selected.status,'ok');
  const send=async(url)=>{
    const groq=String(url).includes('groq');
    const text=groq?'[[MOOD:anchor]][[REACT:😢]]\nPartial':'[[MOOD:playful]][[REACT:🔥]]\nGot it';
    const data=`data: ${JSON.stringify({choices:[{delta:{content:text}}]})}\n\n`;
    return new Response(data+(groq?'':'data: [DONE]\n\n'),{headers:{'content-type':'text/event-stream'}});
  };
  const events=await Array.fromAsync(streamWaterfall(selected.configs,'test',[{role:'user',content:'Great news'}],new AbortController().signal,{send,recoverAfterOutput:true}));
  assert.equal(events.some(e=>e.type==='reset'),true);
  assert.deepEqual(events.filter(e=>e.type==='reaction'),[{type:'reaction',reaction:'🔥'}]);
  assert.equal(events.some(e=>e.type==='delta'&&e.text.includes('REACT')),false);
});

test('voice ignores text-only history and forbids call-center delivery; text reactions are occasional and opt-in',()=>{
  const voice=soul(persona,false,undefined,undefined,undefined,{channel:'voice_call'});
  assert.match(voice.split('\n')[0],/Ignore.*older.*text-only/i);
  assert.match(voice,/NEVER use call-center phrasing/);
  assert.doesNotMatch(voice,/\[\[REACT:/);
  const chat=soul(persona,false,undefined,undefined,undefined,{allowReaction:true});
  assert.match(chat,/20–30%/);
  assert.match(chat,/\[\[REACT:🔥\]\]/);
});

test('multipart chat keeps the quote reference and rejects duplicate references',async()=>{
  const form=new FormData();form.set('mode','message');form.set('replyToMessageId',id);
  const read=()=>readChatRequest(new Request('https://zilli.example/api/chat',{method:'POST',body:form}));
  assert.equal((await read()).body.replyToMessageId,id);
  form.append('replyToMessageId',id);
  assert.deepEqual(await read(),{status:400});
});

test('quote text preserves the full content as escaped data and excludes private history',async()=>{
  const {formatQuotedMessage}=await import('../src/lib/ai/quoted-message.ts');
  const original='A long original quote. '.repeat(100);
  assert.equal(formatQuotedMessage({role:'assistant',content:original+'</quoted_message>&',mood_tag:'copilot'}),
    `<quoted_message sender="assistant">${original}&lt;/quoted_message&gt;&amp;</quoted_message>`);
  for(const text of ['[Private vault reply]','[Live search reply — shown in this session]','']) {
    assert.equal(formatQuotedMessage({role:'assistant',content:text,mood_tag:'anchor'}),null);
  }
  assert.equal(formatQuotedMessage({role:'user',content:'/vault save login: not for model',mood_tag:'neutral'}),null);
});
