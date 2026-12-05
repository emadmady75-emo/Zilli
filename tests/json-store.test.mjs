import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fixture,demoAccount} from './supabase-fixture.mjs';

const scratch=process.env.LOCALAPPDATA?join(process.env.LOCALAPPDATA,'hermes','cache','scratch'):process.cwd();
test('JSON snapshot is durable on acknowledged writes and migrates Sprint 1 data non-destructively',async()=>{
  const folder=await mkdtemp(join(scratch,'mared-json-'));
  const paths={dataDir:join(folder,'pgdata'),jsonPath:join(folder,'local-db.json')};
  let f;
  try {
    f=await fixture({dataDir:paths.dataDir});
    await f.db.exec("select public.complete_onboarding('QA','Nour','female','nour_echo','#10B981','ar','dark','0268'); reset role; insert into public.open_loops(topic) values('synthetic loop');");
    await f.close();f=undefined;
    f=await fixture(paths);
    const request=(path,body,key)=>fetch(`${f.url}${path}`,{method:'POST',headers:{apikey:f.apiKey,'content-type':'application/json',...(key?{Authorization:`Bearer ${key}`}:{})},body:JSON.stringify(body)});
    const {access_token}=await (await request('/auth/v1/token?grant_type=password',demoAccount)).json();
    assert.equal((await request('/rest/v1/messages?select=id,role,content,mood_tag,created_at',{role:'user',content:'disk proof'},access_token)).status,201);
    const snap=JSON.parse(await readFile(paths.jsonPath,'utf8'));
    assert.equal(snap.tables['public.messages'][0].content,'disk proof');
    assert.equal(snap.tables['public.open_loops'][0].topic,'synthetic loop');
    assert.match(snap.tables['mared_private.privacy_locks'][0].pin_hash,/^\$2/);
    assert.equal(Object.hasOwn(snap.tables['mared_private.privacy_locks'][0],'pin'),false);
    await f.close();f=undefined;
    delete snap.tables['public.user_profiles'][0].user_gender;
    delete snap.tables['public.companion_settings'][0].voice_preset;
    delete snap.tables['public.companion_settings'][0].surprise_voice_notes;
    delete snap.tables['public.messages'][0].voice_note;
    delete snap.tables['public.messages'][0].search_sources;
    delete snap.tables['mared_private.memory_state'];
    delete snap.tables['mared_private.memory_receipts'];
    await writeFile(paths.jsonPath,JSON.stringify(snap));
    f=await fixture({jsonPath:paths.jsonPath});
    assert.equal(JSON.parse(await readFile(paths.jsonPath,'utf8')).tables['public.user_profiles'][0].user_gender,'male');
    assert.equal(JSON.parse(await readFile(paths.jsonPath,'utf8')).tables['public.companion_settings'][0].voice_preset,null);
    const upgraded=JSON.parse(await readFile(paths.jsonPath,'utf8')).tables;
    assert.equal(upgraded['public.companion_settings'][0].surprise_voice_notes,true);
    assert.equal(upgraded['public.messages'][0].voice_note,false);
    assert.deepEqual(upgraded['public.messages'][0].search_sources,[]);
    assert.deepEqual(JSON.parse(await readFile(paths.jsonPath,'utf8')).tables['mared_private.memory_state'],[]);
    const {access_token:second}=await (await request('/auth/v1/token?grant_type=password',demoAccount)).json();
    const change={p_nickname:'QA',p_name:'Nour',p_gender:'female',p_avatar:'nour_echo',p_aura:'#10B981',p_user_gender:'female'};
    assert.equal((await request('/rest/v1/rpc/save_companion',change,second)).status,200);
    assert.equal(JSON.parse(await readFile(paths.jsonPath,'utf8')).tables['public.user_profiles'][0].user_gender,'female');
    assert.equal((await f.db.query('select user_gender from public.user_profiles')).rows[0].user_gender,'female');
    await assert.rejects(f.db.query("select public.save_companion('Changed','Nour','female','nour_echo','#10B981','invalid')"));
    assert.equal((await f.db.query('select nickname from public.user_profiles')).rows[0].nickname,'QA');
    assert.equal((await f.db.query('select content from public.messages')).rows[0].content,'disk proof');
    assert.equal((await f.db.query("select public.verify_privacy_pin('0268') v")).rows[0].v,'ok');
    const cast={...change,p_personality_tuner:{mood:45,honesty:65,replyLength:45},p_reduced_motion:false,p_voice_preset:'leda',p_surprise_voice_notes:false};
    assert.equal((await request('/rest/v1/rpc/save_companion',cast,second)).status,200);
    const lease=randomUUID();
    const note={p_id:lease,p_mode:'message',p_content:'Synthetic transcript',p_message_id:randomUUID(),p_reply_to_message_id:null,p_voice_note:true,p_attachments:[]};
    const begun=await request('/rest/v1/rpc/begin_chat_note',note,second);
    assert.equal(begun.status,200);
    assert.equal((await begun.json()).message.voice_note,true);
    const sources=[{title:'Synthetic result',url:'https://example.com/story'}];
    const reply={p_id:lease,p_content:'Synthetic reply',p_mood:'anchor',p_reaction:null,p_voice_note:false,p_search_sources:sources};
    const ended=await request('/rest/v1/rpc/finish_chat_note',reply,second);
    assert.equal(ended.status,200);
    assert.deepEqual((await ended.json()).search_sources,sources);
    const recent=await fetch(`${f.url}/rest/v1/messages?select=voice_note&role=eq.assistant&limit=9`,{
      headers:{apikey:f.apiKey,Authorization:`Bearer ${second}`},
    });
    assert.equal(recent.status,200);
    assert.deepEqual(await recent.json(),[{voice_note:false}]);
    await f.close();f=undefined;
    f=await fixture({jsonPath:paths.jsonPath});
    assert.equal((await f.db.query('select voice_preset from public.companion_settings')).rows[0].voice_preset,'leda');
    assert.equal((await f.db.query('select surprise_voice_notes from public.companion_settings')).rows[0].surprise_voice_notes,false);
    assert.deepEqual((await f.db.query('select voice_note,search_sources from public.messages order by created_at,id')).rows,
      [{voice_note:false,search_sources:[]},{voice_note:true,search_sources:[]},{voice_note:false,search_sources:sources}]);
    assert.equal((await f.db.query('select content from public.messages order by created_at,id')).rows[0].content,'disk proof');
  } finally {await f?.close();await rm(folder,{recursive:true,force:true});}
});
