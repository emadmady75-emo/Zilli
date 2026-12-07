import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { demoAccount, fixture } from './supabase-fixture.mjs';
import { encryptSoul, decryptSoul } from '../src/lib/backup/soulCrypto.ts';

const val=async(db,sql,args=[]) => (await db.query(sql,args)).rows[0]?.value;
const scope=(db,space,limit=35,at=null,id=null) => val(db,'select public.list_scoped_messages($1,$2,$3,$4) value',[at,id,limit,space]);
const begin=(db,space,{turn=randomUUID(),mode='message',text='Synthetic project note',id=randomUUID(),quote=null,voice=false,files=[]}={}) =>
  val(db,'select public.begin_scoped_chat($1,$2,$3,$4,$5,$6,$7,$8) value',[turn,mode,text,id,quote,voice,files,space]);
const finish=(db,turn,text='Synthetic response')=>val(db,"select public.finish_chat($1,$2,'anchor') value",[turn,text]);
const createSpace=(db,title='Synthetic space')=>val(db,'insert into public.spaces(title) values($1) returning id value',[title]);
const onboard=db=>db.exec("select public.complete_onboarding('QA','Nour','female','nour_echo','#10B981','ar','dark',null)");
const assume=(db,id)=>db.query("select set_config('request.jwt.claim.sub',$1,false)",[id]);
const remove=(db,id)=>val(db,'select public.delete_space($1) value',[id]);
const uid=db=>val(db,'select auth.uid() value');

async function run(body) {
  const f=await fixture();
  try { await onboard(f.db); await body(f.db); } finally { await f.close(); }
}

async function secondOwner(db) {
  const other=randomUUID();
  await db.exec('reset role');
  await db.query('insert into auth.users values($1)',[other]);
  await db.exec('set role authenticated');
  await assume(db,other);
  await onboard(db);
  return other;
}

test('scoped chat uses one owner lease, isolates existing Main Room and preserves same-scope quote/retry',()=>run(async db=>{
  const main=await val(db,"insert into public.messages(role,content) values('user','Main only') returning id value");
  const project=await createSpace(db), rival=await createSpace(db,'Other project');
  const turn=randomUUID(), id=randomUUID();
  assert.equal((await begin(db,project,{quote:main})).status,'invalid');
  assert.equal((await begin(db,project,{turn,id,voice:true})).message.space_id,project);
  assert.equal((await begin(db,rival)).status,'busy');
  assert.equal((await val(db,"select public.begin_chat($1,'retry',null,$2,'[]') value",[randomUUID(),id])).status,'busy');
  assert.equal((await finish(db,turn)).space_id,project);
  assert.equal((await val(db,"select public.begin_chat($1,'retry',null,$2,'[]') value",[randomUUID(),id])).status,'nothing_to_retry');
  const mainRetry=randomUUID();
  assert.equal((await val(db,"select public.begin_chat($1,'retry',null) value",[mainRetry])).status,'ok');
  await finish(db,mainRetry,null);
  assert.equal((await begin(db,rival,{mode:'retry',id})).status,'nothing_to_retry');
  assert.equal((await val(db,"select public.begin_voice_chat($1,'Synthetic project note',$2,$3) value",[randomUUID(),randomUUID(),id])).status,'nothing_to_retry');
  const quotedTurn=randomUUID(), quotedId=randomUUID();
  assert.equal((await begin(db,project,{turn:quotedTurn,id:quotedId,quote:id})).message.reply_to_message_id,id);
  await finish(db,quotedTurn,null);
  const retryTurn=randomUUID();
  assert.equal((await begin(db,project,{turn:retryTurn,mode:'retry',id:quotedId})).message.reply_to_message_id,id);
  assert.equal((await val(db,"select public.finish_chat_note($1,'Synthetic card','anchor','👍',false,'[]') value",[retryTurn])).space_id,project);
  const latest=await scope(db,project,2);
  assert.equal(latest.messages.length,2);
  assert.equal(latest.messages[0].id,quotedId);
  const older=await scope(db,project,2,latest.nextCursor.created_at,latest.nextCursor.id);
  assert.equal(older.messages[0].id,id);
  const legacy=await val(db,'select public.list_messages() value');
  assert.deepEqual(legacy.messages.map(m=>m.id),[main]);
  assert.equal((await scope(db,null)).messages[0].id,main);
  assert.equal((await val(db,'select public.list_spaces() value')).find(x=>x.id===project).message_count,4);
  assert.equal((await val(db,'select public.pulse_test() value')).message.space_id,null);
}));

test('RLS and finalization fail closed for foreign and archived Spaces; delete is explicit',()=>run(async db=>{
  const owner=await uid(db), project=await createSpace(db), rival=await createSpace(db,'Another');
  const turn=randomUUID(), id=randomUUID();
  await begin(db,project,{turn,id});
  await assert.rejects(db.query('update public.spaces set is_archived=true where id=$1',[project]),{code:'42501'});
  assert.equal((await val(db,'select public.archive_space($1) value',[project])).is_archived,true);
  assert.equal(await finish(db,turn),null);
  assert.equal((await begin(db,project)).status,'space_unavailable');
  await assert.rejects(scope(db,project),{code:'P0002'});
  assert.equal(await val(db,'select count(*)::int value from public.messages where id=$1',[id]),0);
  assert.equal(await val(db,'select count(*)::int value from public.spaces where id=$1',[project]),0);
  assert.equal((await val(db,'select public.list_spaces() value')).length,1);
  await assert.rejects(db.query("insert into public.space_tasks(space_id,title,source_message_id) values($1,'Invalid source',$2)",[rival,id]),{code:'42501'});
  await assert.rejects(db.query('delete from public.spaces where id=$1',[rival]),{code:'42501'});
  const foreign=await secondOwner(db);
  assert.equal((await begin(db,rival)).status,'space_unavailable');
  assert.equal(await remove(db,rival),null);
  assert.equal((await db.query("update public.spaces set title='Rejected' where id=$1",[rival])).affectedRows,0);
  await assert.rejects(db.query("insert into public.spaces(user_id,title) values($1,'Rejected')",[owner]),{code:'42501'});
  await assert.rejects(db.query("insert into public.space_tasks(space_id,title) values($1,'Rejected')",[rival]),{code:'42501'});
  await assume(db,owner);
  assert.deepEqual(await remove(db,project),{attachments:[]});
  assert.equal(await remove(db,project),null);
  assert.notEqual(owner,foreign);
  await db.exec('set role anon');
  await assert.rejects(val(db,'select public.list_spaces() value'),{code:'42501'});
}));

test('migration reapplication preserves rows and does not widen grants',()=>run(async db=>{
  const id=await createSpace(db);
  await db.exec('reset role');
  const sql=await readFile(new URL('../supabase/migrations/019_spaces_and_tasks.sql',import.meta.url),'utf8');
  await db.exec(sql);
  await db.exec('set role authenticated');
  assert.equal((await val(db,'select public.list_spaces() value'))[0].id,id);
  await assert.rejects(db.query('delete from public.spaces where id=$1',[id]),{code:'42501'});
}));

test('Space deletion removes only that graph and returns exclusively unreferenced owner attachments',()=>run(async db=>{
  const owner=await uid(db), project=await createSpace(db), spare=await createSpace(db,'Archived survivor');
  const attachment=()=>{
    const id=randomUUID(), storagePath=`${owner}/${id}.png`;
    return {id,storagePath,url:`/api/uploads/${storagePath}`,mimeType:'image/png',name:'test.png',size:12};
  };
  const unique=attachment(), shared=attachment();
  const sharedTurn=randomUUID();
  await begin(db,spare,{turn:sharedTurn,files:[shared]});
  await finish(db,sharedTurn,null);
  assert.equal((await val(db,'select public.archive_space($1,$2) value',[spare,{title:'Survives'}])).title,'Survives');
  assert.equal(await val(db,'select public.get_message_upload($1) value',[shared.storagePath]),null);
  const turn=randomUUID(), source=randomUUID();
  await begin(db,project,{turn,id:source,files:[unique,shared]});
  await val(db,"insert into public.space_tasks(space_id,title,source_message_id) values($1,'Delete this task',$2) returning id value",[project,source]);
  assert.equal((await val(db,'select public.prepare_visual_memory($1,$2) value',[source,unique.id])).status,'missing');
  assert.equal((await db.query('delete from public.messages where id=$1',[source])).affectedRows,0);
  assert.deepEqual(await remove(db,project),{attachments:[unique]});
  assert.equal(await finish(db,turn),null);
  assert.equal(await val(db,'select count(*)::int value from public.space_tasks where space_id=$1',[project]),0);
  assert.equal(await val(db,'select public.get_message_upload($1) value',[unique.storagePath]),null);
  assert.deepEqual(await remove(db,spare),{attachments:[shared]});
}));

test('loopback REST persists scoped timelines and upgrades a pre-Spaces snapshot on restart',async()=>{
  const folder=await mkdtemp(join(process.env.TMPDIR||process.cwd(),'mared-spaces-'));
  const jsonPath=join(folder,'local-db.json');
  let f, headers;
  const call=(path,method='GET',body,extra={})=>fetch(`${f.url}${path}`,{method,headers:{...headers,...extra},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const signin=async()=>{
    headers={apikey:f.apiKey,'content-type':'application/json'};
    const res=await call('/auth/v1/token?grant_type=password','POST',demoAccount);
    assert.equal(res.status,200);
    headers.authorization=`Bearer ${(await res.json()).access_token}`;
  };
  const data=async(response,status=200)=>{
    const res=await response;
    assert.equal(res.status,status);
    return res.json();
  };
  try {
    f=await fixture({jsonPath});
    await onboard(f.db);
    await signin();
    const main=await data(call('/rest/v1/messages?select=id,content','POST',{role:'user',content:'Existing Main Room message'}),201);
    await f.close();f=undefined;
    const old=JSON.parse(await readFile(jsonPath,'utf8'));
    delete old.tables['public.spaces']; delete old.tables['public.space_tasks']; delete old.tables['public.messages'][0].space_id;
    await writeFile(jsonPath,JSON.stringify(old));
    f=await fixture({jsonPath});
    await signin();
    const upgraded=JSON.parse(await readFile(jsonPath,'utf8')).tables;
    assert.deepEqual(upgraded['public.spaces'],[]);
    assert.deepEqual(upgraded['public.space_tasks'],[]);
    assert.deepEqual(upgraded['public.messages'].map(({id,content,space_id})=>({id,content,space_id})),[{...main[0],space_id:null}]);
    const created=await data(call('/rest/v1/spaces?select=*','POST',{title:'Persisted Space'},{accept:'application/vnd.pgrst.object+json'}),201);
    const project=created.id, candidate=`/rest/v1/spaces?id=eq.${project}&user_id=eq.${await uid(f.db)}&is_archived=eq.false`;
    assert.deepEqual(await data(call(`${candidate}&select=id`)),[{id:project}]);
    assert.deepEqual(await data(call(`${candidate}&select=title,goal`)),[{title:'Persisted Space',goal:null}]);
    await data(call(`${candidate}&select=*`,'PATCH',{title:'Renamed Space'}));
    const turn=randomUUID(), source=randomUUID();
    const result=await data(call('/rest/v1/rpc/begin_scoped_chat','POST',{p_id:turn,p_mode:'message',p_content:'Space-only synthetic message',p_message_id:source,p_reply_to_message_id:null,p_voice_note:true,p_space_id:project}));
    assert.equal(result.message.id,source);
    await data(call('/rest/v1/rpc/finish_chat','POST',{p_id:turn,p_content:'Space-only synthetic reply',p_mood:'anchor'}));
    await f.db.query("insert into public.space_tasks(space_id,title,source_message_id) values($1,'Persisted task',$2)",[project,source]);
    await data(call(`${candidate}&select=*`,'PATCH',{goal:'Persist task atomically with scope'})); // triggers a JSON readback
    await f.close();f=undefined;
    f=await fixture({jsonPath});
    await signin();
    const legacy=await data(call('/rest/v1/messages?select=id,content&space_id=is.null'));
    assert.deepEqual(legacy,main);
    const scoped=await data(call(`/rest/v1/messages?select=id,content&space_id=eq.${project}&role=eq.user`));
    assert.deepEqual(scoped,[{id:source,content:'Space-only synthetic message'}]);
    assert.equal((await data(call('/rest/v1/rpc/list_spaces','POST',{})))[0].message_count,2);
    assert.equal(await val(f.db,'select source_message_id value from public.space_tasks where space_id=$1',[project]),source);
    await data(call('/rest/v1/rpc/archive_space','POST',{p_space_id:project}));
    assert.deepEqual(await data(call(`${candidate}&select=id`)),[]);
    assert.deepEqual(await data(call('/rest/v1/rpc/delete_space','POST',{p_space_id:project})),{attachments:[]});
    const removed=JSON.parse(await readFile(jsonPath,'utf8')).tables;
    assert.deepEqual(removed['public.spaces'],[]);
    assert.deepEqual(removed['public.space_tasks'],[]);
    assert.equal(removed['public.messages'][0].id,main[0].id);
  } finally {await f?.close();await rm(folder,{recursive:true,force:true});}
});

test('encrypted Space backup remaps owner collisions and legacy import leaves Spaces and tasks intact',()=>run(async db=>{
  const project=await createSpace(db), turn=randomUUID(), source=randomUUID(), quoted=randomUUID();
  await begin(db,project,{turn,id:source});
  await finish(db,turn,null);
  await begin(db,project,{turn,id:quoted,quote:source});
  await finish(db,turn,null);
  const task=await val(db,"insert into public.space_tasks(space_id,title,source_message_id) values($1,'Keep this task',$2) returning id value",[project,quoted]);
  const snapshot=(await val(db,'select public.soul_export() value')).data;
  assert.equal(snapshot.spaces[0].id,project);
  assert.equal(snapshot.space_tasks[0].id,task);
  const envelope={schemaVersion:1,app:'Zilli',exportedAt:new Date().toISOString(),data:snapshot};
  const pass='offline synthetic passphrase';
  const opened=await decryptSoul(await encryptSoul(envelope,pass),pass);
  await secondOwner(db);
  const restore=data=>val(db,'select public.soul_import($1) value',[data]);
  assert.equal(await restore(opened.data),'ok');
  const copiedSpace=(await val(db,'select public.list_spaces() value'))[0].id;
  assert.notEqual(copiedSpace,project);
  const copied=(await scope(db,copiedSpace)).messages;
  assert.equal(copied.length,2);
  assert.notEqual(copied[0].id,source);
  assert.equal(copied[1].reply_to_message_id,copied[0].id);
  const restoredTask=await val(db,'select to_jsonb(t) value from public.space_tasks t');
  assert.notEqual(restoredTask.id,task);
  assert.equal(restoredTask.source_message_id,copied[1].id);
  const invalid=structuredClone(opened.data);
  invalid.space_tasks[0].space_id=randomUUID();
  await assert.rejects(encryptSoul({...envelope,data:invalid},pass),/Invalid Soul data/);
  assert.equal(await restore(invalid),'invalid');
  const legacy=structuredClone(opened.data);
  delete legacy.spaces; delete legacy.space_tasks;
  legacy.messages=[{...legacy.messages[0],space_id:null,content:'Legacy Main Room only'}];
  assert.equal(await restore(legacy),'ok');
  assert.equal((await scope(db,copiedSpace)).messages.length,2);
  assert.equal(await val(db,'select count(*)::int value from public.space_tasks'),1);
  assert.equal((await scope(db,null)).messages[0].content,'Legacy Main Room only');
  await db.exec('select public.wipe_user_memory()');
  assert.deepEqual(await val(db,'select public.list_spaces() value'),[]);
}));
