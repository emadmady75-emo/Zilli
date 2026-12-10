import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { demoAccount, fixture } from './supabase-fixture.mjs';
import { summarizeVisualMemory } from '../src/lib/memory/visual-summary.ts';

const origin='https://zilli.test';
const owner='20000000-0000-4000-8000-000000000001';
const rival='20000000-0000-4000-8000-000000000002';
const bytes=Uint8Array.of(137,80,78,71,13,10,26,10);
const description={title:'Garden plans',summary:'Raised beds surround a patio.'};
const pdf=Buffer.alloc(250*1024,32);
pdf.write('%PDF-1.7\n% Synthetic fixture\n');
pdf.write('\n%%EOF\n',pdf.length-7);
const pdfAttachment={name:'خطة الحديقة.pdf',mimeType:'application/pdf',fileBytes:pdf};
const pdfEnv={GEMINI_API_KEY:'synthetic'};
const ok=({data,error})=>{assert.ifError(error);return data;};
function call(api,method,spaceId,body,headers={}) {
  return api[method](new Request(`${origin}/api/spaces/${spaceId}/files`,{
    method,headers:{origin,'Content-Type':'application/json',...headers},...(body===undefined?{}:{body:JSON.stringify(body)}),
  }),spaceId);
}
async function connect(f) {
  const db=createClient(f.url,f.apiKey,{auth:{persistSession:false,autoRefreshToken:false}});
  ok(await db.auth.signInWithPassword(demoAccount));
  return db;
}
async function seedSpace(f,userId=owner) {
  const id=randomUUID();
  await f.db.transaction(async tx=>{
    await tx.exec('set local role none');
    await tx.query('insert into auth.users(id) values($1) on conflict do nothing',[userId]);
    await tx.query("insert into public.spaces(id,user_id,title) values($1,$2,'Garden project')",[id,userId]);
  });
  return id;
}
async function seedAttachment(f,spaceId,userId=owner,{name='garden.png',mimeType='image/png',content='A drawing of the garden',fileBytes=bytes}={}) {
  const messageId=randomUUID(), id=randomUUID();
  const storagePath=`${userId}/${id}.${name.split('.').at(-1)}`;
  const attachment={id,name,mimeType,size:fileBytes.length,storagePath,url:`/api/uploads/${storagePath}`};
  await f.db.transaction(async tx=>{
    await tx.exec('set local role none');
    await tx.query("insert into public.messages(id,user_id,space_id,role,content,attachments) values($1,$2,$3,'user',$4,$5::jsonb)",
      [messageId,userId,spaceId,content,JSON.stringify([attachment])]);
  });
  return {messageId,attachment,body:{messageId,attachmentId:id}};
}
async function onboard(db,language='en') {
  ok(await db.rpc('complete_onboarding',{p_nickname:'Test user',p_name:'Zilli',p_gender:'female',p_avatar:'nour_echo',p_aura:'#10B981',p_user_gender:'male',p_language:language,p_theme:'dark',p_pin:null}));
}
async function adapter(db,calls,overrides={}) {
  const { spaceVisualPinHandlers,spaceVisualConnection }=await import('../src/app/api/memory/pin/space-adapter.ts');
  return spaceVisualPinHandlers(async(request,spaceId)=>request.headers.has('x-anon')?null:spaceVisualConnection(db,spaceId,{
    readAttachment:async(uid,attachment)=>{calls.reads.push({uid,attachment});return bytes;},
    summarize:async(input)=>{calls.summaries.push(input);return description;},...overrides,
  }),()=>origin);
}

// Route handlers, real SDK/fixture transport and actual SQL; only byte storage/model are injected.
test('scoped files are authenticated, projected, idempotent, removable, and never fall back to Main',async t=>{
  const f=await fixture();t.after(()=>f.close());
  const db=await connect(f);await onboard(db);
  const calls={reads:[],summaries:[]},api=await adapter(db,calls);
  const room=await seedSpace(f), other=await seedSpace(f), foreign=await seedSpace(f,rival);
  const project=await seedAttachment(f,room), second=await seedAttachment(f,other,owner,{content:'Other planning topic'});
  const main=await seedAttachment(f,null,owner,{content:'Unrelated workshop plan'});
  const foreignSource=await seedAttachment(f,foreign,rival);
  assert.equal((await call(api,'GET',room,undefined,{'x-anon':'1'})).status,401);
  assert.equal((await call(api,'GET','main')).status,404);
  assert.equal((await call(api,'GET',foreign)).status,404);
  assert.equal((await call(api,'POST',room,project.body,{origin:'https://foreign.test'})).status,403);
  assert.equal((await call(api,'POST',room,{...project.body,spaceId:other})).status,400);
  for(const source of [second,main,foreignSource]) assert.equal((await call(api,'POST',room,source.body)).status,404);
  const unsupported=await seedAttachment(f,room,owner,{name:'notes.txt',mimeType:'text/plain'});
  assert.equal((await call(api,'POST',room,unsupported.body)).status,422);
  assert.equal(calls.summaries.length,0);
  assert.deepEqual(await (await call(api,'GET',room)).json(),{files:[]});
  const created=await call(api,'POST',room,project.body);
  assert.equal(created.status,200);
  assert.match(created.headers.get('cache-control'),/no-store/);
  const {pin}=await created.json();
  assert.deepEqual(await (await call(api,'POST',room,project.body)).json(),{pin});
  assert.equal(calls.summaries.length,1);
  assert.deepEqual(calls.reads,[{uid:owner,attachment:project.attachment}]);
  assert.equal(calls.summaries[0].language,'en');
  const context=calls.summaries[0].context.map(item=>item.text).join('\n');
  assert.match(context,/A drawing of the garden/);
  assert.doesNotMatch(context,/Other planning topic|Unrelated workshop plan/);
  assert.deepEqual(await (await call(api,'GET',room)).json(),{files:[{...pin,attachment:project.attachment}]});
  assert.deepEqual(await (await call(api,'GET',other)).json(),{files:[]});
  assert.deepEqual(ok(await db.rpc('browse_visual_memories')),[]);
  assert.equal((await call(api,'DELETE',other,{id:pin.id})).status,404);
  assert.equal((await call(api,'DELETE',room,{id:pin.id},{'sec-fetch-site':'cross-site'})).status,403);
  assert.deepEqual(await (await call(api,'DELETE',room,{id:pin.id})).json(),{status:'deleted'});
  assert.deepEqual(await (await call(api,'GET',room)).json(),{files:[]});
  assert.equal((await f.db.query('select id from public.messages where id=$1',[project.messageId])).rows.length,1);
  const repin=await call(api,'POST',room,project.body);
  assert.equal(repin.status,200);
  ok(await db.rpc('archive_space',{p_space_id:room}));
  assert.equal((await call(api,'GET',room)).status,404);
  assert.equal((await call(api,'POST',room,project.body)).status,404);
  assert.equal((await call(api,'DELETE',room,{id:(await repin.json()).pin.id})).status,404);
});

test('the authenticated commit rejects a PDF fallback when its Space was archived during summarization',async t=>{
  const f=await fixture();t.after(()=>f.close());
  const db=await connect(f);await onboard(db);
  const room=await seedSpace(f), project=await seedAttachment(f,room,owner,pdfAttachment);
  let attempts=0;
  const api=await adapter(db,{reads:[],summaries:[]},{readAttachment:async()=>pdf,summarize:(input,signal)=>summarizeVisualMemory(input,pdfEnv,signal,async()=>{
    if(++attempts===2)ok(await db.rpc('archive_space',{p_space_id:room}));
    return new Response('',{status:429});
  })});
  const changed=await call(api,'POST',room,project.body);
  assert.equal(changed.status,409);
  assert.deepEqual(await changed.json(),{code:'stale'});
  assert.equal(attempts,2);
  await f.db.transaction(async tx=>{
    await tx.exec('set local role none');
    assert.equal((await tx.query('select id from mared_private.visual_memories where message_id=$1',[project.messageId])).rows.length,0);
  });
});

test('local JSON restores an Arabic PDF fallback in its Space and preserves legacy Main visual pins',async t=>{
  assert.ok(process.env.TMPDIR||process.env.LOCALAPPDATA,'A Hermes scratch path is required');
  const dir=await mkdtemp(join(process.env.TMPDIR||join(process.env.LOCALAPPDATA,'hermes','cache','scratch'),'zilli-10c-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const jsonPath=join(dir,'local-db.json');
  let f=await fixture({jsonPath});
  try {
    let db=await connect(f);await onboard(db,'ar');
    const room=await seedSpace(f), main=await seedAttachment(f,null);
    const project=await seedAttachment(f,room,owner,pdfAttachment);

    const {revision}=ok(await db.rpc('prepare_visual_memory',{p_message_id:main.messageId,p_attachment_id:main.attachment.id}));
    const service=createClient(f.url,f.serviceKey,{auth:{persistSession:false,autoRefreshToken:false}});
    assert.equal(ok(await service.rpc('commit_visual_memory',{p_user_id:owner,p_revision:revision,p_message_id:main.messageId,p_attachment_id:main.attachment.id,
      p_title:'Main garden',p_summary:'A path curves beneath a tree.'})).status,'saved');
    let attempts=0;
    let api=await adapter(db,{reads:[],summaries:[]},{readAttachment:async()=>pdf,summarize:(input,signal)=>summarizeVisualMemory(input,pdfEnv,signal,async()=>{
      attempts++;
      return new Response('',{status:429});
    })});
    const saved=await call(api,'POST',room,project.body);
    assert.equal(saved.status,200);
    const {pin}=await saved.json();
    assert.equal(pin.title,project.attachment.name);
    assert.equal(pin.summary,'ملف PDF مثبّت بالاسم فقط؛ لم يُحلَّل محتواه.');
    assert.equal(pin.kind,'pdf');
    assert.equal(attempts,2);
    const snapshot=JSON.parse(await readFile(jsonPath,'utf8'));
    const rows=snapshot.tables['mared_private.visual_memories'];
    assert.equal(rows.find(row=>row.id===pin.id).space_id,room);
    assert.equal(rows.find(row=>row.message_id===main.messageId).space_id,null);
    // Simulate a pre-020 Main row missing space_id; scoped rows must still round-trip.
    delete rows.find(row=>row.message_id===main.messageId).space_id;
    await f.close();f=null;
    await writeFile(jsonPath,JSON.stringify(snapshot));
    f=await fixture({jsonPath});
    db=await connect(f);api=await adapter(db,{reads:[],summaries:[]});
    assert.deepEqual(await (await call(api,'GET',room)).json(),{files:[{...pin,attachment:project.attachment}]});
    assert.deepEqual(ok(await db.rpc('browse_visual_memories')).map(row=>row.message_id),[main.messageId]);
    assert.equal((await call(api,'DELETE',room,{id:pin.id})).status,200);
    const persisted=JSON.parse(await readFile(jsonPath,'utf8')).tables['mared_private.visual_memories'];
    assert.deepEqual(persisted.map(({message_id,space_id})=>({message_id,space_id})),[{message_id:main.messageId,space_id:null}]);
  } finally {if(f)await f.close();}
});

test('fixture exact task count applies scoped predicates before pagination',async t=>{
  const f=await fixture();t.after(()=>f.close());
  const db=await connect(f);
  const room=await seedSpace(f), other=await seedSpace(f);
  await f.db.query("insert into public.space_tasks(space_id,title,status) values ($1,'First','todo'),($1,'Second','todo'),($1,'Closed','done'),($2,'Other','todo')",[room,other]);
  const read=()=>db.from('space_tasks').select('title',{count:'exact'}).eq('user_id',owner).eq('space_id',room).eq('status','todo');
  const first=await read().limit(1);
  assert.equal(ok(first).length,1);
  assert.equal(first.count,2);
  const pastEnd=await read().range(5,5);
  assert.deepEqual(ok(pastEnd),[]);
  assert.equal(pastEnd.count,2);
});
