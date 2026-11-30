import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fixture} from './supabase-fixture.mjs';

test('a retry before the client receives an acknowledgement never inserts the user twice',async()=>{
  const f=await fixture();
  const call=async(sql,args=[]) => (await f.db.query(sql,args)).rows[0].v;
  try {
    await f.db.exec("select public.complete_onboarding('QA','Mared','male','mared_classic','#6366F1','ar','dark',null)");
    const a=randomUUID(), b=randomUUID(), msg=randomUUID();
    const begin=(turn,mode,text,id)=>call('select public.begin_chat($1,$2,$3,$4) v',[turn,mode,text,id]);
    const finish=(turn,text)=>call('select public.finish_chat($1,$2,$3) v',[turn,text,'copilot']);
    assert.equal((await begin(a,'message','Keep only one copy',msg)).message.id,msg);
    assert.equal((await begin(b,'message','Keep only one copy',msg)).status,'busy');
    await finish(a,null);
    assert.equal((await begin(b,'retry',null,randomUUID())).status,'nothing_to_retry');
    assert.equal((await begin(b,'message','Keep only one copy',msg)).message.id,msg);
    await finish(b,'One reply');
    assert.equal((await begin(randomUUID(),'message','Keep only one copy',msg)).status,'nothing_to_retry');
    assert.equal(await call("select count(*)::int v from public.messages where role='user'"),1);
  } finally {await f.close();}
});
