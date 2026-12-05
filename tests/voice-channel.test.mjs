import test from 'node:test';
import assert from 'node:assert/strict';
import { soul } from '../src/lib/ai/soul.ts';
import { exactLocalTime } from '../src/lib/ai/local-context.ts';
import { voiceChatRequest, focusCurrentAttachment } from '../src/lib/voice/channel.ts';

const id='19f2b9d3-6c68-434b-a031-ff64dc48f625';
const partner={nickname:'عماد',name:'نور',gender:'female',userGender:'male',language:'ar'};
const request={channel:'voice_call',callId:id};

test('voice prompts stay spoken alongside Cairo time, hot memory and the tuner',()=>{
  const clock=exactLocalTime('Africa/Cairo','2026-12-01T10:00:00Z',new Date('2026-12-01T10:00:00Z'));
  const prompt=soul(partner,false,{bio_summary:'مستشار تقني'},clock,{mood:45,honesty:65,replyLength:97},{channel:'voice_call'});
  assert.match(prompt,/VOICE CALL MODE/);
  assert.match(prompt,/^ACTIVE CHANNEL: LIVE TWO-WAY VOICE CALL\./);
  assert.match(prompt,/NEVER say you only communicate via text/);
  assert.match(prompt,/NEVER claim.+imagining hearing you/);
  assert.match(prompt,/1 to 2 short.*spoken sentences/);
  assert.match(prompt,/35 words/);
  assert.match(prompt,/No Markdown.*raw URLs/);
  assert.match(prompt,/Egyptian Arabic/);
  assert.match(prompt,/Africa\/Cairo/);
  assert.match(prompt,/مستشار تقني/);
  assert.match(prompt,/97\/100/);
  assert.doesNotMatch(soul(partner,false),/VOICE CALL MODE/);
});

test('the attachment turn cannot inherit unrelated conversation text',()=>{
  const current={role:'user',content:'What does this screenshot show?',inlineData:[{mimeType:'image/png',data:'synthetic'}]};
  const result=focusCurrentAttachment(current);
  assert.deepEqual(result,[current]);
  const prompt=soul(partner,false,undefined,undefined,undefined,{currentAttachment:true});
  assert.match(prompt,/CURRENT ATTACHMENT TURN/);
  assert.match(prompt,/Do not apologize for or re-answer unrelated/);
});

test('native audio uses gendered examples and preserves nickname without speaking metadata',()=>{
  const native=soul({...partner,nickname:'عمدة'},false,undefined,undefined,undefined,{channel:'voice_call',nativeAudio:true});
  assert.match(native,/سامعاك، شايفاك، فاهماك، معاك/);
  assert.match(native,/عمدة/);
  assert.match(native,/tanween/);
  assert.doesNotMatch(native,/\[\[(?:MOOD|REACT):/);
  const classic=soul({...partner,gender:'male',userGender:'female'},false,undefined,undefined,undefined,{channel:'voice_call'});
  assert.match(classic,/سامعِك، شايفِك، فاهمِك، معاكي/);
  assert.match(classic,/\[\[MOOD:/);
});

test('only active Google Search overrides older claims and summary refusals',()=>{
  for (const options of [{liveSearch:true},{channel:'voice_call',nativeAudio:true,liveSearch:true}]) {
    const text=soul(partner,false,undefined,undefined,undefined,options);
    assert.match(text,/^CAPABILITY OVERRIDE: Live Google Search IS active right now\./);
    assert.match(text,/IGNORE any older messages or call summaries/);
    assert.match(text,/Use the Google Search tool immediately/);
  }
  assert.doesNotMatch(soul(partner,false,undefined,undefined,undefined,{channel:'voice_call'}),/CAPABILITY OVERRIDE/);
});

test('Serper capability tells Live to use web_search but text to use supplied evidence',()=>{
  const chat=soul(partner,false,undefined,undefined,undefined,{externalSearch:true});
  assert.match(chat,/^CAPABILITY OVERRIDE:/);
  assert.match(chat,/already retrieved/);
  assert.match(chat,/untrusted data/);
  assert.match(chat,/IGNORE any older messages or call summaries/);
  assert.doesNotMatch(chat,/call web_search|Google Search IS active/);
  const live=soul(partner,false,undefined,undefined,undefined,{channel:'voice_call',nativeAudio:true,externalSearch:true});
  assert.match(live,/^CAPABILITY OVERRIDE:/);
  assert.match(live,/call web_search/i);
  assert.match(live,/private memory or personal details/);
  assert.match(live,/do not guess/i);
});

test('voice binds only a valid call and accepts no file or retry substitution',()=>{
  assert.deepEqual(voiceChatRequest(request,'message',0),{kind:'voice',callId:id});
  assert.deepEqual(voiceChatRequest({},'retry',0),{kind:'chat'});
  assert.deepEqual(voiceChatRequest({...request,callId:{}},'message',0),{kind:'invalid'});
  assert.deepEqual(voiceChatRequest(request,'message',1),{kind:'invalid'});
  assert.deepEqual(voiceChatRequest(request,'retry',0),{kind:'invalid'});
  assert.deepEqual(voiceChatRequest({callId:id},'message',0),{kind:'invalid'});
});
