import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createClient} from '@supabase/supabase-js';
import {fixture,demoAccount} from './supabase-fixture.mjs';

const origin='https://zilli.test';
const owner='20000000-0000-4000-8000-000000000001';
const rival='20000000-0000-4000-8000-000000000002';
const request=(method,body,headers={})=>new Request(`${origin}/api/spaces`,{
  method, headers:{origin,'content-type':'application/json',...headers},
  ...(body===undefined?{}:{body:JSON.stringify(body)}),
});
const ok=({data,error})=>{assert.ifError(error);return data;};
const seedSpace=async(f,title,userId=owner)=>{
  const id=randomUUID();
  await f.db.transaction(async tx=>{
    await tx.exec('set local role none');
    await tx.query('insert into auth.users(id) values($1) on conflict do nothing',[userId]);
    await tx.query("insert into public.spaces(id,user_id,title,updated_at) values($1,$2,$3,'2026-01-01')",[id,userId,title]);

  });
  return id;
};
async function local(t,transport){
  const f=await fixture();t.after(()=>f.close());
  const db=createClient(f.url,f.apiKey,{auth:{persistSession:false,autoRefreshToken:false},...(transport?{global:{fetch:transport}}:{})});
  ok(await db.auth.signInWithPassword(demoAccount));
  return {f,db};
}

test('task CRUD returns scoped ordered checklist and persists valid changes through migration 019',async t=>{
  const {tasksHandlers}=await import('../src/app/api/spaces/task-handlers.ts');
  const {f,db}=await local(t);
  const api=tasksHandlers(async r=>r.headers.has('x-anon')?null:{db,uid:owner},origin);
  const a=await seedSpace(f,'Plan');
  const b=await seedSpace(f,'Another board');
  const c=await seedSpace(f,'Foreign board',rival);
  assert.equal((await f.db.query('select current_user as role')).rows[0].role,'authenticated');
  assert.equal((await api.list(request('GET',undefined,{'x-anon':'1'}),a)).status,401);
  assert.equal((await api.create(request('POST',{title:'blocked'},{origin:'https://else.test'}),a)).status,403);
  assert.equal((await api.create(request('POST',{title:'bad',user_id:rival}),a)).status,400);
  assert.equal((await api.list(request('GET'),c)).status,404);
  assert.equal((await api.create(request('POST',{title:'hidden'}),c)).status,404);
  const response=await api.create(request('POST',{title:'  Review proposal  ',due_date:'بكرة'}),a);
  assert.equal(response.status,201);
  const {task:first}=await response.json();
  assert.equal(first.title,'Review proposal');
  assert.equal(first.due_date,'بكرة');
  assert.equal(first.status,'todo');
  assert.equal(first.source_message_id,null);
  assert.ok((await f.db.query('select updated_at > $2 as bumped from public.spaces where id=$1',[a,'2026-01-01'])).rows[0].bumped);
  const {task:second}=await (await api.create(request('POST',{title:'Newest'}),a)).json();
  const {task:third}=await (await api.create(request('POST',{title:'Third'}),a)).json();
  const changed=await api.edit(request('PATCH',{title:'Updated',status:'done',due_date:null}),a,third.id);
  assert.equal(changed.status,200);
  const {task:done}=await changed.json();
  assert.equal(done.status,'done');assert.equal(done.title,'Updated');
  assert.equal((await api.edit(request('PATCH',{status:'done'}),b,second.id)).status,404);
  assert.equal((await api.remove(request('DELETE'),b,second.id)).status,404);
  assert.equal((await api.edit(request('PATCH',{space_id:b}),a,second.id)).status,400);
  const listing=await (await api.list(request('GET'),a)).json();
  assert.deepEqual(listing.tasks.map(task=>task.id),[second.id,first.id,third.id]);
  assert.equal(listing.todoCount,2);assert.equal(listing.doneCount,1);
  const deleted=await api.remove(request('DELETE'),a,first.id);
  assert.equal(deleted.status,204);assert.equal(await deleted.text(),'');
  assert.equal((await f.db.query('select id from public.space_tasks where id=$1',[first.id])).rows.length,0);
  const mainSource=await seedMessage(f,null);
  const sameRoomSource=await seedMessage(f,a);
  assert.equal((await api.create(request('POST',{title:'Wrong source',source_message_id:mainSource}),a)).status,400);
  const linked=await api.create(request('POST',{title:'Linked',source_message_id:sameRoomSource}),a);
  assert.equal(linked.status,201);
  assert.equal((await linked.json()).task.source_message_id,sameRoomSource);
  const reopened=await api.edit(request('PATCH',{status:'todo'}),a,third.id);
  assert.equal((await reopened.json()).task.status,'todo');
  ok(await db.rpc('archive_space',{p_space_id:a}));
  assert.equal((await api.list(request('GET'),a)).status,404);
  assert.equal((await api.edit(request('PATCH',{status:'todo'}),a,third.id)).status,404);
});

async function seedMessage(f,spaceId,role='user',userId=owner){
  const id=randomUUID();
  await f.db.transaction(async tx=>{
    await tx.exec('set local role none');
    await tx.query("insert into public.messages(id,user_id,space_id,role,content) values($1,$2,$3,$4,'Synthetic action')",[id,userId,spaceId,role]);
  });
  return id;
}

test('executive action resolves Arabic room names without guessing and protects provenance on replay',async t=>{
  const {executeSpaceAction,spaceActionOptionsForChat}=await import('../src/lib/spaces/tasks.ts');
  const {f,db}=await local(t);
  const named=await seedSpace(f,'تطوير العيادات');
  const other=await seedSpace(f,'خطة العيادات');
  const privateRoom=await seedSpace(f,'Private secret',rival);
  const archived=await seedSpace(f,'Archived secret');
  ok(await db.rpc('archive_space',{p_space_id:archived}));
  const create={action:'create_task',title:'مراجعة عرض السعر'};
  const ambiguous=await executeSpaceAction(db,owner,null,{...create,spaceName:'العِيَادَات'});
  assert.equal(ambiguous.status,'space_ambiguous');
  assert.deepEqual(ambiguous.spaces.map(space=>space.id).sort(),[named,other].sort());
  const missing=await executeSpaceAction(db,owner,null,{...create,spaceName:'secret'});
  assert.equal(missing.status,'space_not_found');
  assert.deepEqual(missing.spaces.map(space=>space.id).sort(),[named,other].sort());
  for(const id of [privateRoom,archived])assert.equal((await executeSpaceAction(db,owner,id,create)).status,'space_not_found');
  assert.equal((await executeSpaceAction(db,owner,privateRoom,{...create,spaceName:'تطوير العيادات'})).status,'space_not_found');
  assert.equal((await f.db.query('select count(*)::int as n from public.space_tasks')).rows[0].n,0);
  const main=await seedMessage(f,null);
  const result=await executeSpaceAction(db,owner,null,{...create,spaceName:'تطوير العِيَادَات',dueDate:'بكرة'},spaceActionOptionsForChat(main));
  assert.equal(result.status,'created'); assert.equal(result.space.id,named);
  assert.equal(result.task.due_date,'بكرة'); assert.equal(result.task.source_message_id,null);
  const repeat=await executeSpaceAction(db,owner,null,{...create,title:'Provider rephrased this',spaceName:'خطة العيادات'},spaceActionOptionsForChat(main));
  assert.equal(repeat.status,'created'); assert.equal(repeat.task.id,result.task.id); assert.equal(repeat.space.id,named);
  const source=await seedMessage(f,named);
  const options=spaceActionOptionsForChat(source);
  const [first,second]=await Promise.all([executeSpaceAction(db,owner,named,{...create,title:'اتصال بالعيادة'},options),
    executeSpaceAction(db,owner,named,{...create,title:'اتصال بالعيادة'},options)]);
  assert.equal(first.status,'created'); assert.equal(second.status,'created'); assert.equal(first.task.id,second.task.id);
  assert.equal(first.task.source_message_id,source);
  assert.equal((await executeSpaceAction(db,owner,other,create,options)).status,'unavailable');
  const assistant=await seedMessage(f,named,'assistant');
  assert.equal((await executeSpaceAction(db,owner,named,create,spaceActionOptionsForChat(assistant))).status,'unavailable');
  const scoped=await executeSpaceAction(db,owner,named,{...create,title:'Separate target',spaceName:'خطة العيادات'},spaceActionOptionsForChat(await seedMessage(f,named)));
  assert.equal(scoped.status,'created'); assert.equal(scoped.task.source_message_id,null);
  const completion={action:'complete_task',title:'مراجعة عَرض السعر',spaceName:'تطوير العيادات'};
  const done=await executeSpaceAction(db,owner,null,completion);
  assert.equal(done.status,'completed'); assert.equal(done.task.id,result.task.id); assert.equal(done.task.status,'done');
  assert.equal((await executeSpaceAction(db,owner,null,completion)).status,'task_not_found');
  // Older or manually entered duplicate rows remain possible even though the
  // assistant now reuses a normalized open title when creating a task.
  ok(await db.from('space_tasks').insert({user_id:owner,space_id:named,title:'اتصال بالعيادة'}));
  assert.equal((await executeSpaceAction(db,owner,named,{action:'complete_task',title:'اتصال بالعيادة'})).status,'task_ambiguous');
});

test('live endpoint validates origin, authenticated onboarding, body scope, and retries the same tool call',async t=>{
  const {liveActionHandler,taskSession}=await import('../src/app/api/spaces/task-handlers.ts');
  const {f,db}=await local(t);
  const id=await seedSpace(f,'Workflow');
  const api=liveActionHandler(async r=>r.headers.has('x-anon')?null:taskSession(db),origin);
  const action={action:'create_task',spaceName:'workflow',title:'Book a meeting'};
  const call=(body=action,headers={})=>api(request('POST',body,{'idempotency-key':'call-session-1:tool-2',...headers}));
  assert.equal((await call(action,{origin:'https://else.test'})).status,403);
  assert.equal((await call(action,{'sec-fetch-site':'cross-site'})).status,403);
  assert.equal((await call(action,{'x-anon':'1'})).status,401);
  assert.equal((await call()).status,401);
  ok(await db.rpc('complete_onboarding',{p_nickname:'Test user',p_name:'Zilli',p_gender:'female',p_avatar:'nour_echo',p_aura:'#10B981',p_user_gender:'male',p_language:'en',p_theme:'dark',p_pin:null}));
  assert.equal((await call({...action,sourceMessageId:randomUUID()})).status,400);
  assert.equal((await call({...action,dueDate:'x'.repeat(65)})).status,400);
  assert.equal((await call(action,{'content-type':'text/plain'})).status,415);
  const res=await call(); assert.equal(res.status,200); assert.match(res.headers.get('cache-control'),/no-store/);
  const first=await res.json(); assert.equal(first.status,'created'); assert.equal(first.space.id,id);
  assert.equal(first.task.source_message_id,null);
  const duplicate=await (await call({...action,title:'Rephrased'})).json(); assert.equal(duplicate.task.id,first.task.id);
  const done=await (await call({...action,action:'complete_task'},{'idempotency-key':'call-session-1:tool-3'})).json();
  assert.equal(done.status,'completed'); assert.equal(done.task.id,first.task.id);
  const absent=await call({...action,spaceName:'Missing'},{'idempotency-key':'call-session-1:tool-4'});
  assert.equal(absent.status,200); assert.deepEqual(await absent.json(),{status:'space_not_found',spaces:[{id,title:'Workflow'}]});
  assert.equal((await f.db.query('select count(*)::int as n from public.space_tasks')).rows[0].n,1);
});

test('Live reads only open task titles and dates in the named Arabic Space',async t=>{
  const {liveActionHandler}=await import('../src/app/api/spaces/task-handlers.ts');
  const {f,db}=await local(t);
  const id=await seedSpace(f,'مشاريع 6 أكتوبر');
  const other=await seedSpace(f,'مشاريع نوفمبر');
  const api=liveActionHandler(async()=>({db,uid:owner}),origin);
  const call=async body=>(await api(request('POST',body))).json();
  const a=await call({action:'create_task',spaceName:'مشروع ٦ اكتوبر',title:'راجع العرض',dueDate:'بكرة'});
  assert.equal(a.status,'created');assert.equal(a.space.id,id);
  await call({action:'create_task',spaceName:'مشاريع 6 أكتوبر',title:'مهمة مكتملة'});
  await call({action:'complete_task',spaceName:'مشروع 6 أكتوبر',title:'مهمة مكتملة'});
  assert.equal((await call({action:'create_task',spaceName:'مشاريع نوفمبر',title:'لا تقرأني'})).space.id,other);
  assert.deepEqual(await call({action:'list_tasks',spaceName:'لوحة الـمشاريع ٦ أكتوبر'}),{
    status:'listed',space:{id,title:'مشاريع 6 أكتوبر'},tasks:[{title:'راجع العرض',due_date:'بكرة'}],todoCount:1,
  });
  const duplicate=await seedSpace(f,'مساحة 6 أكتوبر');
  const collision=await call({action:'list_tasks',spaceName:'مشروع 6 أكتوبر'});
  assert.equal(collision.status,'space_ambiguous');assert.deepEqual(new Set(collision.spaces.map(s=>s.id)),new Set([id,duplicate]));
  assert.equal((await call({action:'list_tasks',spaceName:'مشاريع 6 أكتوبر',title:'extra'})).status,'invalid');
});

test('a lost task insert reply recovers its row and still bumps the Space activity timestamp',async t=>{
  const {executeSpaceAction}=await import('../src/lib/spaces/tasks.ts');
  let loseReply=true;
  const {f,db}=await local(t,async(input,init)=>{
    const response=await fetch(input,init);
    if(loseReply&&init?.method==='POST'&&new URL(input).pathname==='/rest/v1/space_tasks'){
      assert.equal(response.status,201);loseReply=false;
      await response.text();
      throw new Error('Lost response after commit');
    }
    return response;
  });
  const id=await seedSpace(f,'Trace');
  const result=await executeSpaceAction(db,owner,id,{action:'create_task',title:'Retry trace'},{idempotencyKey:'live-test:recover'});
  assert.equal(result.status,'created');
  const row=(await f.db.query('select s.updated_at > $2 as bumped,t.id from public.spaces s join public.space_tasks t on t.space_id=s.id where s.id=$1',[id,'2026-01-01'])).rows;
  assert.deepEqual(row,[{bumped:true,id:result.task.id}]);
});

test('writes through checklist handlers survive a local JSON snapshot restart',async t=>{
  const {tasksHandlers}=await import('../src/app/api/spaces/task-handlers.ts');
  const dir=await mkdtemp(join(tmpdir(),'zilli-10b-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const jsonPath=join(dir,'local-db.json');
  let f=await fixture({jsonPath});
  try {
    const connect=async()=>{
      const db=createClient(f.url,f.apiKey,{auth:{persistSession:false,autoRefreshToken:false}});
      ok(await db.auth.signInWithPassword(demoAccount));
      return tasksHandlers(async()=>({db,uid:owner}),origin);
    };
    let api=await connect();
    const id=await seedSpace(f,'Snapshot checklist');
    const create=await api.create(request('POST',{title:'Persist through restart'}),id);
    assert.equal(create.status,201);
    const {task}=await create.json();
    assert.equal((await api.edit(request('PATCH',{status:'done'}),id,task.id)).status,200);
    await f.close(); f=null;
    f=await fixture({jsonPath});
    api=await connect();
    const {tasks,todoCount,doneCount}=await (await api.list(request('GET'),id)).json();
    assert.deepEqual(tasks.map(({id,status})=>({id,status})),[{id:task.id,status:'done'}]);
    assert.equal(todoCount,0);assert.equal(doneCount,1);
    assert.equal((await api.remove(request('DELETE'),id,task.id)).status,204);
    assert.deepEqual(JSON.parse(await readFile(jsonPath,'utf8')).tables['public.space_tasks'],[]);
  } finally {if(f)await f.close();}
});
