import assert from 'node:assert/strict';
import test from 'node:test';
import {moodStream} from '../src/lib/ai/mood.ts';
import {soul} from '../src/lib/ai/soul.ts';
import {canOfferSurpriseVoiceNote} from '../src/lib/ai/voice-note.ts';
import {needsLiveSearch} from '../src/lib/ai/providers.ts';
import {fallbackSearchQuery} from '../src/lib/search/web-tool.ts';

const persona={nickname:'QA',name:'Nour',gender:'female',userGender:'male',language:'ar'};
const stream=(...parts)=>(async function*(){yield*parts;})();

test('VOICE_NOTE is recognized only once in the leading controls and never leaks to text',async()=>{
  const input='[[MOOD:playful]][[REACT:🔥]][[VOICE_NOTE]]\nمبروك! [[VOICE_NOTE]]فرحت بيك.';
  for(let i=1;i<input.length;i++){
    const parts=await Array.fromAsync(moodStream(stream(input.slice(0,i),input.slice(i))));
    assert.equal(parts.filter(e=>e.type==='voice_note').length,1);
    assert.equal(parts.filter(e=>e.type==='delta').map(e=>e.text).join(''),'مبروك! فرحت بيك.');
  }
  const late=await Array.fromAsync(moodStream(stream('رد طبيعي [[VOICE_NOTE]] من غير طلب [[VOICE_NOT')));
  assert.ok(late.every(e=>e.type!=='voice_note'));
  assert.equal(late.filter(e=>e.type==='delta').map(e=>e.text).join(''),'رد طبيعي  من غير طلب ');
});

test('only nine intervening assistant replies and a concise natural reply can earn a note',()=>{
  const previous=Array.from({length:9},()=>({voice_note:false}));
  assert.equal(canOfferSurpriseVoiceNote('برافو عليك، فرحتلك بجد!',previous),true);
  for(const text of ['','ا'.repeat(241),'- عنصر','١. قائمة','Here is `code`.','function greet() {}','https://example.com','Title\n---','أول سطر\nثاني سطر','> اقتباس','<script>hi</script>'])
    assert.equal(canOfferSurpriseVoiceNote(text,previous),false,text);
  assert.equal(canOfferSurpriseVoiceNote('مبروك!',previous.slice(0,8)),false);
  assert.equal(canOfferSurpriseVoiceNote('مبروك!',[...previous.slice(0,8),{voice_note:true}]),false);
  assert.equal(canOfferSurpriseVoiceNote('مبروك!',[...previous,{voice_note:true}]),true);
});

test('search instructions are active on an ordinary tool-capable turn but not on voice calls',()=>{
  const withTool=soul(persona,false,undefined,undefined,undefined,{searchTool:true,surpriseNote:true});
  assert.match(withTool,/^CAPABILITY OVERRIDE: LIVE WEB SEARCH IS ALWAYS AVAILABLE via web_search/);
  assert.match(withTool,/standalone/);
  assert.match(withTool,/IGNORE any older messages/);
  assert.match(withTool,/\[\[VOICE_NOTE\]\]/);
  const without=soul(persona,false,undefined,undefined,undefined,{channel:'voice_call',searchTool:true,surpriseNote:true});
  assert.doesNotMatch(without,/LIVE WEB SEARCH IS ALWAYS AVAILABLE|\[\[VOICE_NOTE\]\]/);
});

test('fallback can identify a match result and a bank-price follow-up, not a casual hello',()=>{
  assert.equal(needsLiveSearch('نتيجة ماتش الزمالك'),true);
  assert.equal(needsLiveSearch('طيب عايز سعره في بنك مصر بس'),true);
  assert.equal(needsLiveSearch('عاملة إيه؟'),false);
  assert.equal(fallbackSearchQuery('طيب عايز سعره في بنك مصر بس',[{role:'assistant',content:'اتكلمنا عن سعر الدولار'}],'ar'),
    'سعر الدولار اليوم في بنك مصر');
  assert.equal(fallbackSearchQuery('نتيجة ماتش الزمالك',[],'ar'),'نتيجة ماتش الزمالك');
});
