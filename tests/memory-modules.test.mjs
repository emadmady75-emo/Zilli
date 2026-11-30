import test from 'node:test';
import assert from 'node:assert/strict';
import { extractMemory, normalizeMemoryPatch } from '../src/lib/memory/extract.ts';
import { vaultGate, vaultPlaceholders, vaultReply } from '../src/lib/memory/vault.ts';

test('vault opens only for anchored explicit English and Arabic commands',()=>{
  assert.deepEqual(vaultGate('Please save to my vault: Backup title: fake:value\nnext line '),{intent:'save',title:'Backup title',content:'fake:value\nnext line '});
  assert.deepEqual(vaultGate('إحفظ في الخزنة: رمز البيت: قيمة تجريبية'),{intent:'save',title:'رمز البيت',content:'قيمة تجريبية'});
  assert.deepEqual(vaultGate('لو سمحت هات من الخزنة: رمز البيت'),{intent:'recall',query:'رمز البيت'});
  assert.deepEqual(vaultGate('/vault recall "Backup title"'),{intent:'recall',query:'Backup title'});
  assert.deepEqual(vaultGate('recall from my vault'),{intent:'recall',needsDetails:true});
  assert.deepEqual(vaultGate('/vault save key but no value'),{intent:'save',needsDetails:true});
  for(const text of [
    'Don’t save to my vault: example: fake','Do not recall from my vault: title',
    'I do not want to save to my vault: key: value','لا تحفظ في الخزنة: سر: مثال',
    'متجيبش من الخزنة: رمز','“save to my vault: key: value”','«هات من الخزنة: رمز»',
    '`/vault recall title`','Example: save to my vault: title: fake','What does /vault save mean?',
    'If I say recall from my vault: title','vault recap','The vault is on the left',
    'save to my vaulted folder: title: fake','please recall from my vault: title, but do not recall it',
  ]) assert.equal(vaultGate(text),null,text);
});

test('vault reply separates ephemeral owner display from history and never echoes save data',()=>{
  const raw='synthetic secret';
  const reply=vaultReply('recall',{status:'found',title:'synthetic title',content:raw},'en');
  assert.match(reply, /synthetic secret/);
  assert.doesNotMatch(JSON.stringify(vaultPlaceholders),/synthetic secret|synthetic title/);
  assert.doesNotMatch(vaultReply('save',{status:'saved',key:'opaque'},'ar'),/opaque/);
  assert.notEqual(vaultReply('recall',{status:'ambiguous'},'en'),vaultReply('recall',{status:'found',title:'synthetic title',content:raw},'en'));
});

test('extractor strictly normalizes provider output and omits the revision from its input',async()=>{
  const memory={revision:'not-for-provider',bio_summary:'Engineer',vibe_style:'friendly_bold',life_pace:'balanced',core_traits:{},preferences:[],open_loops:[],blind_spots:[]};
  const patch=await extractMemory({userText:'I prefer short replies',assistantText:'I can do that.',hotMemory:memory},async ({system,prompt})=>{
    assert.match(system,/Passwords/i);
    assert.match(prompt,/short replies/);
    assert.doesNotMatch(prompt,/not-for-provider/);
    return '```json\n'+JSON.stringify({preferences:['  Short\t replies  '],core_traits:{focus:'  Decisions '}})+'\n```';
  });
  assert.deepEqual(patch,{preferences:['Short replies'],core_traits:{focus:'Decisions'}});
  for(const invalid of [{secret:'no'},{preferences:[]},{core_traits:{Focus:'too loose'}},JSON.parse('{"core_traits":{"constructor":"wrong"}}'),{blind_spots:[{area:'x',priority:1.5}]},{open_loops:[{topic:'same'},{topic:'SAME'}]},{vibe_style:' '.repeat(130)+'friendly'},{bio_summary:'contains\0null'}]) {
    assert.equal(normalizeMemoryPatch(invalid),null,JSON.stringify(invalid));
  }
  assert.equal(normalizeMemoryPatch({}),null);
});

test('extractor does not call the model for a vault turn or a redacted placeholder',async()=>{
  let calls=0;
  const model=async()=>{calls++;return '{"bio_summary":"not allowed"}';};
  assert.equal(await extractMemory({userText:'/vault save test: synthetic secret',assistantText:'Done.'},model),null);
  assert.equal(await extractMemory({userText:vaultPlaceholders.en.user,assistantText:'Done.'},model),null);
  assert.equal(await extractMemory({userText:'Ordinary conversation',assistantText:vaultPlaceholders.ar.assistant},model),null);
  assert.equal(calls,0);
  assert.equal(await extractMemory({userText:'Ordinary conversation',assistantText:'Done.'}),null);
  assert.equal(await extractMemory({userText:'Ordinary conversation',assistantText:'Done.'},async()=>{throw new Error('offline');}),null);
});
