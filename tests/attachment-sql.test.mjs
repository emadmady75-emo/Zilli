import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fixture} from './supabase-fixture.mjs';
import {encryptSoul,decryptSoul} from '../src/lib/backup/soulCrypto.ts';

const owner='20000000-0000-4000-8000-000000000001';
const attachment=(uid=owner)=>{
  const id=randomUUID(), storagePath=`${uid}/${id}.png`;
  return {id,name:'QA image.png',mimeType:'image/png',size:68,storagePath,url:`/api/uploads/${storagePath}`};
};

test('file-only messages retain metadata in retry, paging, and portable restore', async()=>{
  const f=await fixture();
  try {
    const sql=async(q,args=[]) => (await f.db.query(q,args)).rows[0]?.value;
    await sql("select public.complete_onboarding('QA','Soleil','male','mared_classic','#6366F1','en','dark',null) value");
    const message=randomUUID(), file=attachment(), turn=randomUUID();
    const start=(lease,mode,content,files=[])=>sql('select public.begin_chat($1,$2,$3,$4,$5) value',[lease,mode,content,message,JSON.stringify(files)]);
    assert.deepEqual(await start(turn,'message','',[]),{status:'invalid'});
    assert.deepEqual(await start(turn,'message','',[attachment(randomUUID())]),{status:'invalid'});
    assert.deepEqual(await start(turn,'message','',[{...file,data:'base64-is-not-metadata'}]),{status:'invalid'});
    const saved=await start(turn,'message','',[file]);
    assert.equal(saved.status,'ok');assert.equal(saved.message.content,'');assert.deepEqual(saved.message.attachments,[file]);
    await sql('select public.finish_chat($1,null,null) value',[turn]);
    const retryId=randomUUID(), duplicate=await start(retryId,'message','',[attachment()]);
    assert.equal(duplicate.message.id,message);assert.deepEqual(duplicate.message.attachments,[file]);
    await sql('select public.finish_chat($1,null,null) value',[retryId]);
    const final=randomUUID(),retry=await start(final,'retry',null);
    assert.equal(retry.message.id,message);assert.deepEqual(retry.message.attachments,[file]);
    await sql("select public.finish_chat($1,'Synthetic reply','anchor') value",[final]);
    const page=await sql('select public.list_messages() value');
    assert.equal(page.messages.length,2);assert.deepEqual(page.messages[0].attachments,[file]);
    assert.deepEqual(page.messages[1].attachments,[]);
    assert.deepEqual(await sql('select public.get_message_upload($1) value',[file.storagePath]),file);
    await f.db.query("select set_config('request.jwt.claim.sub',$1,false)",[randomUUID()]);
    assert.equal(await sql('select public.get_message_upload($1) value',[file.storagePath]),null);
    await f.db.query("select set_config('request.jwt.claim.sub',$1,false)",[owner]);
    const backup=(await sql('select public.soul_export() value')).data;
    const phrase='Synthetic passphrase used solely for this test';
    const envelope=await encryptSoul({schemaVersion:1,app:'Zilli',exportedAt:new Date().toISOString(),data:backup},phrase);
    assert.ok(!envelope.includes(file.storagePath));
    assert.deepEqual((await decryptSoul(envelope,phrase)).data,backup);
    await sql('select public.wipe_user_memory() value');
    assert.equal(await sql('select public.get_message_upload($1) value',[file.storagePath]),null);
    assert.equal(await sql('select public.soul_import($1,null) value',[backup]),'ok');
    assert.deepEqual((await sql('select public.list_messages() value')).messages,page.messages);
    await sql('select public.wipe_user_memory() value');
    for(const m of backup.messages)delete m.attachments;
    // A prior-format backup always had text. Restore an old legal message to prove defaulting.
    backup.messages=backup.messages.filter(m=>m.content);
    assert.equal(await sql('select public.soul_import($1,null) value',[backup]),'ok');
    assert.deepEqual((await sql('select public.list_messages() value')).messages[0].attachments,[]);
  }finally{await f.close();}
});
