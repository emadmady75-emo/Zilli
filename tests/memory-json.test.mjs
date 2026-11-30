import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {fixture,demoAccount} from './supabase-fixture.mjs';

const scratch=process.env.LOCALAPPDATA?join(process.env.LOCALAPPDATA,'hermes','cache','scratch'):process.cwd();
test('JSON restart keeps memory revision, extraction dedup and vault entries, while history stays redacted',async()=>{
  const folder=await mkdtemp(join(scratch,'mared-memory-json-'));
  const jsonPath=join(folder,'local-db.json');
  let f, token;
  const request=async(path,body)=>{
    const response=await fetch(`${f.url}${path}`,{method:'POST',headers:{apikey:f.apiKey,'content-type':'application/json',...(token?{Authorization:`Bearer ${token}`}:{})},body:JSON.stringify(body)});
    const json=await response.json();
    assert.equal(response.status,200,JSON.stringify(json));
    return json;
  };
  const rpc=(name,body={})=>request(`/rest/v1/rpc/${name}`,body);
  const login=async()=>{token=(await request('/auth/v1/token?grant_type=password',demoAccount)).access_token;};
  const begin=(p_id,p_content)=>rpc('begin_chat',{p_id,p_mode:'message',p_content,p_message_id:randomUUID()});
  try {
    f=await fixture({jsonPath}); await login();
    await rpc('complete_onboarding',{p_nickname:'QA',p_name:'Nour',p_gender:'female',p_avatar:'nour_echo',p_aura:'#10B981',p_user_gender:'female',p_language:'ar',p_theme:'dark',p_pin:null});
    const first=await rpc('get_hot_memory');
    const normalTurn=randomUUID();
    const source=(await begin(normalTurn,'Short answers, please')).message.id;
    await rpc('finish_chat',{p_id:normalTurn,p_content:'Got it.',p_mood:'anchor'});
    const patch={p_revision:first.revision,p_source_message_id:source,p_patch:{preferences:['Short replies']}};
    assert.equal(await rpc('apply_memory',patch),'applied');
    const vaultTurn=randomUUID();
    assert.equal((await begin(vaultTurn,'[Private vault request]')).status,'ok');
    const saved=await rpc('vault_save',{p_revision:first.revision,p_turn_id:vaultTurn,p_title:'Synthetic title',p_content:'synthetic secret'});
    assert.equal(saved.status,'saved');
    await rpc('finish_chat',{p_id:vaultTurn,p_content:'[Private vault reply]',p_mood:'anchor'});
    await f.close(); f=undefined;
    const snapshot=JSON.parse(await readFile(jsonPath,'utf8'));
    assert.equal(snapshot.tables['mared_private.memory_state'][0].revision,first.revision);
    assert.equal(snapshot.tables['mared_private.memory_receipts'][0].source_message_id,source);
    assert.doesNotMatch(JSON.stringify(snapshot.tables['public.messages']),/synthetic secret|Synthetic title/);
    f=await fixture({jsonPath}); await login();
    const restored=await rpc('get_hot_memory');
    assert.equal(restored.revision,first.revision);
    assert.deepEqual(restored.preferences,['Short replies']);
    assert.equal(await rpc('apply_memory',patch),'duplicate');
    const newTurn=randomUUID();
    assert.equal((await begin(newTurn,'[Private vault request]')).status,'ok');
    assert.deepEqual(await rpc('vault_recall',{p_revision:restored.revision,p_turn_id:newTurn,p_query:saved.key}),{status:'found',title:'Synthetic title',content:'synthetic secret'});
    await rpc('wipe_user_memory');
    const wiped=JSON.parse(await readFile(jsonPath,'utf8')).tables;
    assert.notEqual(wiped['mared_private.memory_state'][0].revision,first.revision);
    assert.deepEqual(wiped['mared_private.memory_state'][0].preferences,[]);
    assert.deepEqual(wiped['mared_private.memory_receipts'],[]);
    assert.deepEqual(wiped['public.secrets_vault'],[]);
    assert.deepEqual(wiped['public.messages'],[]);
  } finally {await f?.close();await rm(folder,{recursive:true,force:true});}
});
