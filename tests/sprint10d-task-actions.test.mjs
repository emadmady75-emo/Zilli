import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {createClient} from '@supabase/supabase-js';
import {demoAccount,fixture} from './supabase-fixture.mjs';
import {liveActionHandler} from '../src/app/api/spaces/task-handlers.ts';
import {executeSpaceAction,parseSpaceActionInput} from '../src/lib/spaces/tasks.ts';

const owner='20000000-0000-4000-8000-000000000001';
const rival='20000000-0000-4000-8000-000000000002';
const origin='https://zilli.test';
const ok=({data,error})=>{assert.ifError(error);return data;};

async function local(t) {
  const f=await fixture();
  t.after(()=>f.close());
  const db=createClient(f.url,f.apiKey,{auth:{persistSession:false,autoRefreshToken:false}});
  ok(await db.auth.signInWithPassword(demoAccount));
  assert.equal((await f.db.query('select current_user role')).rows[0].role,'authenticated');
  const api=liveActionHandler(async()=>({db,uid:owner}),origin);
  const run=async(body,headers={})=>{
    const response=await api(new Request(`${origin}/api/spaces/live-action`,{
      method:'POST',headers:{origin,'content-type':'application/json',...headers},body:JSON.stringify(body),
    }));
    assert.match(response.headers.get('cache-control'),/no-store/);
    return {http:response.status,...await response.json()};
  };
  return {f,db,run};
}

async function seedSpace(f,title,uid=owner) {
  const id=randomUUID();
  await f.db.transaction(async tx=>{
    await tx.exec('set local role none');
    await tx.query('insert into auth.users(id) values($1) on conflict do nothing',[uid]);
    await tx.query('insert into public.spaces(id,user_id,title) values($1,$2,$3)',[id,uid,title]);
  });
  return {id,title};
}

async function seedTask(f,space,title,status='todo',dueDate=null,uid=owner) {
  const id=randomUUID();
  await f.db.transaction(async tx=>{
    await tx.exec('set local role none');
    await tx.query('insert into public.space_tasks(id,user_id,space_id,title,status,due_date) values($1,$2,$3,$4,$5,$6)',[id,uid,space.id,title,status,dueDate]);
  });
  return id;
}

test('without a project list groups only open tasks from active owner Spaces',async t=>{
  const {f,db,run}=await local(t);
  const a=await seedSpace(f,'First');
  const b=await seedSpace(f,'Second');
  const empty=await seedSpace(f,'Done only');
  const archived=await seedSpace(f,'Archived');
  const foreign=await seedSpace(f,'Private',rival);
  const first=await seedTask(f,a,'Open', 'todo','بكرة');
  const second=await seedTask(f,b,'Also open');
  await seedTask(f,empty,'Closed','done');
  await seedTask(f,a,'Already done','done');
  await seedTask(f,archived,'Hidden');
  await seedTask(f,foreign,'Another owner','todo',null,rival);
  ok(await db.rpc('archive_space',{p_space_id:archived.id}));
  const result=await run({action:'list_tasks',contextSpaceId:b.id});
  assert.equal(result.http,200);
  assert.equal(result.status,'listed');
  assert.equal(result.todoCount,2);
  assert.deepEqual(result.groups.sort((x,y)=>x.space.title.localeCompare(y.space.title)),[
    {space:a,tasks:[{id:first,title:'Open',due_date:'بكرة'}],todoCount:1},
    {space:b,tasks:[{id:second,title:'Also open',due_date:null}],todoCount:1},
  ]);
  assert.deepEqual(await run({action:'list_tasks',project_id:a.id}),{
    http:200,status:'listed',space:a,tasks:[{title:'Open',due_date:'بكرة'}],todoCount:1,
  });
});

test('canonical parser accepts compatible aliases and safe optional placeholders, never contradictory selectors',async()=>{
  const browser=await import('../src/lib/spaces/action-input.ts');
  assert.equal(browser.parseSpaceActionInput,parseSpaceActionInput);
  const id=randomUUID(),taskId=randomUUID(),context=randomUUID();
  assert.deepEqual(parseSpaceActionInput({action:'create_task',project_name:' خطة ',spaceName:'خطة',space_id:id,
    projectId:id.toUpperCase(),taskTitle:'راجع العرض',due_date:'النهارده',dueDate:null,taskId:'',context_space_id:context}),{
    action:'create_task',spaceName:'خطة',spaceId:id,title:'راجع العرض',dueDate:'النهارده',contextSpaceId:context,
  });
  assert.deepEqual(parseSpaceActionInput({action:'complete_task',task_id:taskId,task_title:null,due_date:''}),{action:'complete_task',taskId});
  assert.deepEqual(parseSpaceActionInput({action:'list_tasks',spaceName:' ',title:null,dueDate:''}),{action:'list_tasks'});
  for(const invalid of [
    {action:'create_task',title:'x',task_title:'y'},
    {action:'create_task',title:'x',dueDate:'today',due_date:'tomorrow'},
    {action:'complete_task',title:'x',task_id:taskId,taskId:id},
    {action:'list_tasks',space_id:id,projectId:taskId},
    {action:'list_tasks',spaceName:'X',project_name:'Y'},
    {action:'list_tasks',space_id:` ${id}`},
    {action:'list_tasks',space_id:'main'},
    {action:'list_tasks',dueDate:'y'},
    {action:'create_task',title:'',unknown:'x'},
    {action:'complete_task',taskId:null,title:''},
    {action:'complete_task',title:'Task',contextSpaceId:{id}},
  ])assert.equal(parseSpaceActionInput(invalid),null,JSON.stringify(invalid));
});

test('global Arabic completion honors exact matches, leaves ambiguous rows untouched, and verifies context',async t=>{
  const {f,db,run}=await local(t);
  const a=await seedSpace(f,'First'),b=await seedSpace(f,'Second'),hidden=await seedSpace(f,'Archived'),foreign=await seedSpace(f,'Private',rival);
  const aTask=await seedTask(f,a,'مراجعة عرض السعر ٦');
  const bTask=await seedTask(f,b,'عرض السعر');
  const aOther=await seedTask(f,a,'مراجعة عقد العميل');
  const bOther=await seedTask(f,b,'مراجعة عقد العميل الجديد');
  await seedTask(f,foreign,'مراجعة عقد العميل','todo',null,rival);
  await seedTask(f,hidden,'مراجعة عقد العميل');
  ok(await db.rpc('archive_space',{p_space_id:hidden.id}));
  const done=await run({action:'complete_task',task_title:'عَرض السِّعر',contextSpaceId:a.id});
  assert.equal(done.status,'completed');
  assert.equal(done.task.id,bTask);
  const fuzzy=await run({action:'complete_task',title:'عَرْض السِّعر 6'});
  assert.equal(fuzzy.status,'completed');
  assert.equal(fuzzy.task.id,aTask);
  for(const contextSpaceId of [undefined,foreign.id,hidden.id]){
    assert.equal((await run({action:'complete_task',title:'عقد العميل',contextSpaceId})).status,'task_ambiguous');
  }
  const status=async()=>Object.fromEntries((await f.db.query('select id,status from public.space_tasks')).rows.map(row=>[row.id,row.status]));
  let persisted=await status();
  assert.equal(persisted[aOther],'todo');assert.equal(persisted[bOther],'todo');
  const hinted=await run({action:'complete_task',title:'عقد العميل',contextSpaceId:b.id});
  assert.equal(hinted.status,'completed');assert.equal(hinted.task.id,bOther);
  persisted=await status();
  assert.equal(persisted[aOther],'todo');assert.equal(persisted[bOther],'done');
  await seedTask(f,a,'عقد العميل');
  await seedTask(f,a,'عقد العميل');
  assert.equal((await run({action:'complete_task',title:'عقد العميل',contextSpaceId:a.id})).status,'task_ambiguous');
});

test('explicit task and Space UUIDs fail closed when mismatched, archived or cross-owner',async t=>{
  const {f,db,run}=await local(t);
  const a=await seedSpace(f,'First'),b=await seedSpace(f,'Second'),archived=await seedSpace(f,'Archive'),foreign=await seedSpace(f,'Private',rival);
  const id=await seedTask(f,a,'Review'),bId=await seedTask(f,b,'Review'),archiveId=await seedTask(f,archived,'Review');
  const longerId=await seedTask(f,a,'Review contract');
  const foreignId=await seedTask(f,foreign,'Review','todo',null,rival);
  ok(await db.rpc('archive_space',{p_space_id:archived.id}));
  for(const taskId of [archiveId,foreignId,randomUUID()]){
    assert.equal((await run({action:'complete_task',taskId,title:'Review',contextSpaceId:a.id})).status,'task_not_found');
  }
  for(const spaceId of [archived.id,foreign.id,randomUUID()]){
    assert.equal((await run({action:'complete_task',taskId:id,spaceId,contextSpaceId:a.id})).status,'space_not_found');
  }
  assert.equal((await run({action:'complete_task',taskId:id,spaceId:b.id})).status,'task_not_found');
  assert.equal((await run({action:'complete_task',taskId:id,spaceId:a.id,spaceName:'Second'})).status,'invalid');
  assert.equal((await run({action:'complete_task',taskId:id,title:'Different'})).status,'invalid');
  assert.equal((await run({action:'complete_task',taskId:longerId,title:'Review'})).status,'invalid');
  assert.ok((await f.db.query('select status from public.space_tasks')).rows.every(row=>row.status==='todo'));
  const done=await run({action:'complete_task',task_id:id,contextSpaceId:b.id});
  assert.equal(done.status,'completed');assert.equal(done.task.id,id);
  assert.equal((await f.db.query('select status from public.space_tasks where id=$1',[bId])).rows[0].status,'todo');
  assert.equal((await run({action:'complete_task',taskId:id})).status,'task_not_found');
});

test('normalized create reuses the open row but preserves completed/reopened history and project scope',async t=>{
  const {f,db,run}=await local(t);
  const a=await seedSpace(f,'First'),b=await seedSpace(f,'Second');
  const action={action:'create_task',spaceId:a.id,title:'مُراجعة العرض ٦',due_date:'النهارده'};
  const first=await run(action,{'idempotency-key':'call:1'});
  assert.equal(first.status,'created');
  const second=await run({...action,title:'مراجعة العرض 6!',due_date:'بكرة'},{'idempotency-key':'call:2'});
  assert.equal(second.status,'created');
  assert.equal(second.task.id,first.task.id);
  assert.equal(first.ok,true);assert.equal(first.alreadyExists,false);
  assert.equal(second.ok,true);assert.equal(second.alreadyExists,true);
  assert.equal(second.task.due_date,'النهارده');
  assert.equal(second.task.title,'مُراجعة العرض ٦');
  const other=await run({...action,spaceId:b.id},{'idempotency-key':'call:3'});
  assert.equal(other.alreadyExists,false);assert.notEqual(other.task.id,first.task.id);
  const done=await run({action:'complete_task',taskId:first.task.id,spaceId:a.id});
  assert.equal(done.status,'completed');
  const next=await run(action,{'idempotency-key':'call:4'});
  assert.equal(next.status,'created');assert.equal(next.alreadyExists,false);assert.notEqual(next.task.id,first.task.id);
  assert.equal((await run(action,{'idempotency-key':'call:1'})).task.id,first.task.id);
  ok(await db.from('space_tasks').update({status:'done'}).eq('id',next.task.id));
  ok(await db.from('space_tasks').update({status:'todo'}).eq('id',first.task.id));
  const reopened=await run(action,{'idempotency-key':'call:5'});
  assert.equal(reopened.alreadyExists,true);assert.equal(reopened.task.id,first.task.id);
  const rows=(await f.db.query('select id,status from public.space_tasks where space_id=$1',[a.id])).rows;
  assert.deepEqual(Object.fromEntries(rows.map(({id,status})=>[id,status])),{[first.task.id]:'todo',[next.task.id]:'done'});
});

async function seedFile(f,db,space,title,summary) {
  const messageId=randomUUID(),id=randomUUID(),storagePath=`${owner}/${id}.pdf`;
  const attachment={id,name:'source.pdf',mimeType:'application/pdf',size:60,storagePath,url:`/api/uploads/${storagePath}`};
  await f.db.transaction(async tx=>{
    await tx.exec('set local role none');
    await tx.query("insert into public.messages(id,user_id,space_id,role,content,attachments) values($1,$2,$3,'user','Synthetic private source',$4)",
      [messageId,owner,space.id,[attachment]]);
  });
  const source={p_space_id:space.id,p_message_id:messageId,p_attachment_id:id};
  const prepared=ok(await db.rpc('prepare_space_visual_memory',source));
  assert.equal(prepared.status,'ready');
  const committed=ok(await db.rpc('commit_space_visual_memory',{...source,p_revision:prepared.revision,p_title:title,p_summary:summary}));
  assert.equal(committed.status,'saved');
  return committed.pin.id;
}

test('inspect reads fresh tasks and minimal summaries scoped to the selected active Space',async t=>{
  const {f,db,run}=await local(t);
  const a=await seedSpace(f,'مشاريع 6 أكتوبر'),b=await seedSpace(f,'Another Space'),foreign=await seedSpace(f,'Private',rival);
  const first=await seedTask(f,a,'Review first','todo','بكرة');
  await seedTask(f,a,'Already done','done');
  await seedTask(f,b,'Other task');
  const pin=await seedFile(f,db,a,'Planning PDF','The dates for phase one.');
  await seedFile(f,db,b,'Other PDF','Must not appear in the first project.');
  const initial=await run({action:'inspect_space',project_name:'مشروع ٦ اكتوبر'});
  assert.deepEqual(initial,{http:200,status:'inspected',space:a,tasks:[{id:first,title:'Review first',due_date:'بكرة'}],todoCount:1,
    files:[{title:'Planning PDF',summary:'The dates for phase one.'}]});
  await run({action:'complete_task',spaceId:a.id,taskId:first});
  const created=await run({action:'create_task',spaceId:a.id,title:'Latest task'});
  const deleted=ok(await db.rpc('delete_space_visual_memory',{p_space_id:a.id,p_id:pin}));
  assert.equal(deleted,'deleted');
  const latest=await run({action:'inspect_space',contextSpaceId:a.id});
  assert.deepEqual(latest,{http:200,status:'inspected',space:a,tasks:[{id:created.task.id,title:'Latest task',due_date:null}],todoCount:1,files:[]});
  assert.equal((await run({action:'inspect_space',spaceId:foreign.id,contextSpaceId:a.id})).status,'space_not_found');
  ok(await db.rpc('archive_space',{p_space_id:a.id}));
  assert.equal((await run({action:'inspect_space',contextSpaceId:a.id})).status,'space_not_found');
});
