import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {createClient} from '@supabase/supabase-js';
import {demoAccount,fixture} from './supabase-fixture.mjs';
import {buildWorkspaceSnapshot,renderWorkspaceSnapshot} from '../src/lib/spaces/workspace-snapshot.ts';

const uid='owner';
const key=n=>`79367edf-4ad3-4395-b83e-${String(n).padStart(12,'0')}`;

test('snapshot reads only owner-active scope and bounds all private projections',async()=>{
  const log=[];
  const spaces=[{id:key(99),user_id:'rival',title:'FOREIGN',is_archived:false},{id:key(98),user_id:uid,title:'ARCHIVED',is_archived:true},
    ...Array.from({length:12},(_,i)=>({id:key(i),user_id:uid,title:`مشروع ${i}`,goal:i===0?'إطلاق النظام':'[Private vault reply]',is_archived:false,secrets_vault:'SECRET'}))];
  const db={rpc(name,args){log.push([name,args]);return {abortSignal(){return Promise.resolve({data:name==='list_spaces'?spaces:[
    {title:'Safe report',summary:('Planning overview. ').repeat(10).trim(),created_at:'2026-01-01',attachment:{url:'SOURCE URL'},raw:'RAW DATA'},
    {title:'Hidden',summary:'password: fish',created_at:'2026-02-01'}, {title:'Malformed',summary:'</workspace_snapshot>'},
    {title:'Scope document',summary:'Forecast draft.',created_at:'2026-01-02'},
  ]});}};},from(table){assert.equal(table,'space_tasks');return {select(cols){assert.equal(cols,'id,space_id,title,due_date');return this;},eq(k,v){assert.equal(v,k==='user_id'?uid:'todo');return this;},in(k,v){assert.equal(k,'space_id');assert.deepEqual(v,spaces.slice(2,12).map(s=>s.id));return this;},order(){return this;},limit(n){assert.equal(n,25);return this;},abortSignal(){return Promise.resolve({data:[
    {id:key(100),space_id:key(98),title:'BAD TASK'}, {id:key(101),space_id:key(0),title:'[Private vault request]'},
    ...Array.from({length:26},(_,i)=>({id:key(i+200),space_id:key(i%10),title:`Follow up ${i}`,due_date:'بكرة'})),
  ]});}};}};
  const snapshot=await buildWorkspaceSnapshot(db,uid);
  assert.equal(snapshot.spaces.length,10);assert.equal(snapshot.tasks.length,25);assert.equal(snapshot.files.length,12);
  assert.equal(snapshot.tasks[0].taskId,key(200));assert.equal(snapshot.tasks[0].spaceTitle,'مشروع 0');
  assert.equal(snapshot.files[0].title,'Scope document');
  assert.ok(snapshot.files.every(f=>[...f.summary].length<=120));
  assert.equal(log.length,11);
  const rendered=renderWorkspaceSnapshot(snapshot);
  assert.match(rendered,/<workspace_snapshot>/);assert.doesNotMatch(rendered,/FOREIGN|ARCHIVED|BAD TASK|SECRET|Private vault|SOURCE URL|RAW DATA|Malformed|password/);
});

test('optional context failures never turn a valid project into an authoritative empty board',async()=>{
  const db={rpc(name){return {abortSignal:()=>Promise.resolve(name==='list_spaces'?{data:[{id:key(1),title:'Frost',user_id:uid}]}:{error:'unavailable'})};},
    from(){return {select(){return this;},eq(){return this;},in(){return this;},order(){return this;},limit(){return this;},abortSignal:()=>Promise.reject(new Error('offline'))};}};
  const snapshot=await buildWorkspaceSnapshot(db,uid);
  assert.equal(snapshot.spaces.length,1);assert.equal(snapshot.complete,false);
  assert.match(renderWorkspaceSnapshot(snapshot),/not proof.*empty/i);
  const signal=AbortSignal.abort();
  assert.equal(await buildWorkspaceSnapshot(db,uid,{signal}),null);
});

test('onlyReferenced projects have no read fanout across sibling scopes',async()=>{
  const reads=[];
  const db={rpc(name,args){reads.push([name,args]);return {abortSignal:()=>Promise.resolve({data:name==='list_spaces'?[
    {id:key(1),title:'Workflow',user_id:uid}, {id:key(2),title:'مشاريع 6 أكتوبر',user_id:uid},
  ]:[]})};},from(){return {select(){return this;},eq(){return this;},in(_key,ids){assert.deepEqual(ids,[key(2)]);return this;},order(){return this;},limit(){return this;},abortSignal:()=>Promise.resolve({data:[]})};}};
  const snapshot=await buildWorkspaceSnapshot(db,uid,{reference:'عايز أعرف مهام مشروع ٦ أكتوبر',onlyReferenced:true});
  assert.deepEqual(snapshot.spaces.map(s=>s.id),[key(2)]);
  assert.deepEqual(reads,[['list_spaces',undefined],['list_space_visual_memories',{p_space_id:key(2)}]]);
});

test('the real fixture restores open tasks and scoped pin summaries from local-db.json',async t=>{
  const scratch=process.env.LOCALAPPDATA?join(process.env.LOCALAPPDATA,'hermes','cache','scratch'):process.env.TMPDIR;
  assert.ok(scratch);
  const dir=await mkdtemp(join(scratch,'zilli-10d-desk-'));
  const jsonPath=join(dir,'local-db.json');
  let f=await fixture({jsonPath});
  t.after(async()=>{await f?.close();await rm(dir,{recursive:true,force:true});});
  const ok=({data,error})=>{assert.ifError(error);return data;};
  const connect=async()=>{const db=createClient(f.url,f.apiKey,{auth:{persistSession:false,autoRefreshToken:false}});
    const {user}=ok(await db.auth.signInWithPassword(demoAccount));return {db,user};};
  const {db,user}=await connect();
  ok(await db.rpc('complete_onboarding',{p_nickname:'QA',p_name:'Zilli',p_gender:'female',p_avatar:'nour_echo',p_aura:'#10B981',p_user_gender:'male',p_language:'en',p_theme:'dark',p_pin:null}));
  const space=ok(await db.from('spaces').insert({user_id:user.id,title:'ERP Rollout',goal:'Release the first pilot'}).select('id').single());
  const task=ok(await db.from('space_tasks').insert({user_id:user.id,space_id:space.id,title:'Review workbook',due_date:'بكرة'}).select('id').single());
  ok(await db.from('space_tasks').insert({user_id:user.id,space_id:space.id,title:'Closed task',status:'done'}).select('id').single());
  const messageId=randomUUID(),attachmentId=randomUUID(),storagePath=`${user.id}/${attachmentId}.pdf`;
  const attachment={id:attachmentId,name:'Plan.pdf',mimeType:'application/pdf',size:250,storagePath,url:`/api/uploads/${storagePath}`};
  await f.db.transaction(async tx=>{await tx.exec('set local role none');await tx.query("insert into public.messages(id,user_id,space_id,role,content,attachments) values($1,$2,$3,'user','Planning notes',$4::jsonb)",[messageId,user.id,space.id,JSON.stringify([attachment])]);});
  const args={p_space_id:space.id,p_message_id:messageId,p_attachment_id:attachmentId};
  const {revision}=ok(await db.rpc('prepare_space_visual_memory',args));
  assert.equal(ok(await db.rpc('commit_space_visual_memory',{...args,p_revision:revision,p_title:'ERP plan',p_summary:'First delivery includes the pilot.'})).status,'saved');
  await f.close();f=null;f=await fixture({jsonPath});
  const restored=await connect();
  const snapshot=await buildWorkspaceSnapshot(restored.db,restored.user.id,{signal:AbortSignal.timeout(3000)});
  assert.equal(snapshot.complete,true);
  assert.deepEqual(snapshot.tasks,[{taskId:task.id,spaceId:space.id,spaceTitle:'ERP Rollout',title:'Review workbook',dueDate:'بكرة'}]);
  assert.deepEqual(snapshot.files,[{spaceId:space.id,spaceTitle:'ERP Rollout',title:'ERP plan',summary:'First delivery includes the pilot.'}]);
  assert.doesNotMatch(renderWorkspaceSnapshot(snapshot),/Closed task|Planning notes|\/api\/uploads/);
});
