import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {fixture} from './supabase-fixture.mjs';

const owner='20000000-0000-4000-8000-000000000001';
const other='20000000-0000-4000-8000-000000000002';
const attachment=(uid=owner,ext='png',mimeType='image/png')=>{
  const id=randomUUID(), storagePath=`${uid}/${id}.${ext}`;
  return {id,name:`Synthetic.${ext}`,mimeType,size:68,storagePath,url:`/api/uploads/${storagePath}`};
};

test('visual memory SQL fences trusted writes, scopes reads/deletes and cascades on wipe',async()=>{
  const f=await fixture();
  try {
    const q=async(text,args=[]) => (await f.db.query(text,args)).rows[0]?.value;
    await f.db.exec('reset role');
    if(!await q("select to_regprocedure('public.list_visual_memories()') is not null value")){
      await f.db.exec(await readFile(new URL('../supabase/migrations/014_visual_memories.sql',import.meta.url),'utf8'));
    }
    await f.db.query('insert into auth.users(id) values($1)',[other]);
    const as=async uid=>{
      await f.db.exec('set role authenticated');
      await q("select set_config('request.jwt.claim.sub',$1,false) value",[uid]);
    };
    const onboard=()=>q("select public.complete_onboarding('QA','Soleil','male','mared_classic','#6366F1','en','dark',null) value");
    await as(other);await onboard();await as(owner);await onboard();
    const access=(role,fn)=>q('select has_function_privilege($1,$2,\'execute\') value',[role,fn]);
    const commitFn='public.commit_visual_memory(uuid,uuid,uuid,uuid,text,text)';
    assert.equal(await access('anon','public.list_visual_memories()'),false);
    assert.equal(await access('authenticated',commitFn),false);
    assert.equal(await access('anon',commitFn),false);
    assert.equal(await access('service_role',commitFn),true);
    assert.equal(await q("select c.relrowsecurity value from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='mared_private' and c.relname='visual_memories'"),true);
    assert.equal(await q("select has_table_privilege('authenticated',c.oid,'select,insert,update,delete') value from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='mared_private' and c.relname='visual_memories'"),false);
    await assert.rejects(()=>q('select * from mared_private.visual_memories'),{code:'42501'});

    const message=randomUUID(), file=attachment(), plain=attachment(owner,'txt','text/plain'), lease=randomUUID();
    const start=()=>q("select public.begin_chat($1,'message','Garden layout',$2,$3) value",[lease,message,JSON.stringify([file,plain])]);
    assert.equal((await start()).status,'ok');
    await q("select public.finish_chat($1,'Two raised beds','anchor') value",[lease]);
    const prepare=(fileId=file.id)=>q('select public.prepare_visual_memory($1,$2) value',[message,fileId]);
    const list=()=>q('select public.list_visual_memories() value');
    const remove=id=>q('select public.delete_visual_memory($1) value',[id]);
    const source=await prepare();
    assert.equal(source.status,'ready');
    assert.deepEqual(source.attachment,file);
    assert.deepEqual(source.context,[{role:'user',text:'Garden layout',source:true},{role:'assistant',text:'Two raised beds'}]);
    assert.equal((await prepare(plain.id)).status,'unsupported');
    assert.equal((await prepare(randomUUID())).status,'missing');
    const commit=async (revision,uid=owner,title='Kitchen garden',summary='Two raised beds are visible.')=>{
      await f.db.exec('set role service_role');
      try {return await q('select public.commit_visual_memory($1,$2,$3,$4,$5,$6) value',[uid,revision,message,file.id,title,summary]);}
      finally {await f.db.exec('set role authenticated');}
    };
    assert.equal((await commit(source.revision,other)).status,'stale');
    await assert.rejects(()=>q('select public.commit_visual_memory($1,$2,$3,$4,$5,$6) value',[owner,source.revision,message,file.id,'Forged title','Forged summary']),{code:'42501'});
    // The attachment metadata is browser-editable; a canonical change during AI must invalidate the token.
    await q('update public.messages set attachments=$1 where id=$2 returning id value',[JSON.stringify([{...file,name:'Amended.png'},plain]),message]);
    assert.equal((await commit(source.revision)).status,'stale');
    const updated=await prepare();
    assert.equal((await commit(updated.revision,owner,'', 'Invalid')).status,'invalid');
    const result=await commit(updated.revision);
    assert.equal(result.status,'saved');
    const pin=result.pin;
    assert.deepEqual(Object.keys(pin).sort(),['attachment_id','created_at','id','kind','message_id','summary','title']);
    assert.equal(pin.kind,'image');
    assert.deepEqual(await list(),[pin]);
    assert.deepEqual(await prepare(),{status:'existing',pin});
    assert.deepEqual(await commit(updated.revision),{status:'existing',pin});
    await as(other);
    assert.deepEqual(await prepare(),{status:'missing'});
    assert.deepEqual(await list(),[]);
    assert.equal(await remove(pin.id),'missing');
    await as(owner);
    assert.equal(await remove(pin.id),'deleted');
    assert.equal((await commit(source.revision)).status,'stale');
    const afterDelete=await prepare();
    assert.equal((await commit(afterDelete.revision)).status,'saved');
    await q('select public.wipe_user_memory() value');
    assert.deepEqual(await list(),[]);
    assert.equal((await start()).status,'ok'); // Same IDs could reappear through portable restore.
    assert.equal((await commit(afterDelete.revision)).status,'stale');
    await q('select public.finish_chat($1,null,null) value',[lease]);
    const fresh=await prepare();
    assert.equal((await commit(fresh.revision)).status,'saved');
    for(let i=0;i<9;i++){
      const id=randomUUID(), turn=randomUUID(), pdf=attachment(owner,'pdf','application/pdf');
      assert.equal((await q("select public.begin_chat($1,'message','',$2,$3) value",[turn,id,JSON.stringify([pdf])])).status,'ok');
      await q('select public.finish_chat($1,null,null) value',[turn]);
      const capture=await q('select public.prepare_visual_memory($1,$2) value',[id,pdf.id]);
      await f.db.exec('set role service_role');
      try {assert.equal((await q('select public.commit_visual_memory($1,$2,$3,$4,$5,$6) value',[owner,capture.revision,id,pdf.id,`Garden plan ${i}`,'Raised beds near a patio.'])).status,'saved');}
      finally {await f.db.exec('set role authenticated');}
    }
    const latest=await list();
    assert.deepEqual(latest.map(p=>p.title),[8,7,6,5,4,3,2,1].map(i=>`Garden plan ${i}`));
    assert.ok(latest.every(p=>p.kind==='pdf'));
  } finally {await f.close();}
});
