import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fixture } from './supabase-fixture.mjs';

const owner='20000000-0000-4000-8000-000000000001';
const other='20000000-0000-4000-8000-000000000002';
const id=n=>`31000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const stamp='2026-05-18T01:02:03.123456+00:00';
let backend,db;
const value=async(sql,args=[]) => (await db.query(sql,args)).rows[0].value;
const as=async (actor,role='authenticated')=>{
  await db.exec(`reset role; set role ${role}`);
  await db.query("select set_config('request.jwt.claim.sub',$1,false)",[actor]);
};
const list=(...args)=>value(`select public.list_messages(${args.map((_,i)=>`$${i+1}`).join(',')}) value`,args);

before(async()=>{
  backend=await fixture();db=backend.db;
  await db.exec('reset role');
  if (!await value("select to_regprocedure('public.list_messages(timestamptz,uuid,integer)') is not null value")) {
    try {
      await db.exec(await readFile(new URL('../supabase/migrations/009_message_pagination.sql',import.meta.url),'utf8'));
    } catch(error) {
      if(error.code!=='ENOENT') throw error;
      // In RED, let the real RPC call below report that the function is missing.
    }
  }
  await db.query('insert into auth.users values ($1)',[other]);
  await db.query(`insert into public.messages(id,user_id,role,content,created_at)
    select ('31000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,$1,'user','fixture '||n,
      case when n=1 then $2::timestamptz - interval '1 microsecond' else $2 end
    from generate_series(1,76) g(n)`,[owner,stamp]);
  await db.query("insert into public.messages(id,user_id,role,content,created_at) values($1,$2,'assistant','other actor',$3)",[id(90),other,stamp]);
});
after(async()=>{await backend?.close();});

test('35-message pages traverse tied timestamps exactly once and preserve microseconds',async()=>{
  await as(owner);
  const latest=await list();
  assert.deepEqual(latest.messages.map(m=>m.id),Array.from({length:35},(_,i)=>id(i+42)));
  assert.deepEqual(latest.nextCursor,{created_at:stamp,id:id(42)});
  const middle=await list(latest.nextCursor.created_at,latest.nextCursor.id);
  assert.deepEqual(middle.messages.map(m=>m.id),Array.from({length:35},(_,i)=>id(i+7)));
  const oldest=await list(middle.nextCursor.created_at,middle.nextCursor.id);
  assert.deepEqual(oldest.messages.map(m=>m.id),Array.from({length:6},(_,i)=>id(i+1)));
  assert.equal(oldest.messages[0].created_at,'2026-05-18T01:02:03.123455+00:00');
  assert.equal(oldest.nextCursor,null);
  assert.equal(new Set([...oldest.messages,...middle.messages,...latest.messages].map(m=>m.id)).size,76);
});

test('message page is owner-only, denies anonymous calls and rejects partial cursors',async()=>{
  await as(other);
  assert.deepEqual(await list(stamp,id(42)),{messages:[],nextCursor:null});
  const result=await list();
  assert.deepEqual(result.messages.map(m=>m.id),[id(90)]);
  assert.deepEqual(Object.keys(result.messages[0]).sort(),['attachments','companion_reaction','content','created_at','id','mood_tag','reply_to_message_id','reply_to_preview','role','search_sources','user_reaction','voice_note']);
  assert.deepEqual(result.messages[0].attachments,[]);
  await assert.rejects(list(stamp,null),{code:'22023'});
  await assert.rejects(list(null,id(42)),{code:'22023'});
  await as('');
  assert.deepEqual(await list(),{messages:[],nextCursor:null});
  await as('','anon');
  await assert.rejects(list(),{code:'42501'});
  await as('','service_role');
  await assert.rejects(list(),{code:'42501'});
});

test('message pages enforce size limits and disappear after owner wipe',async()=>{
  await as(owner);
  assert.deepEqual((await list(null,null,0)).messages.map(m=>m.id),[id(76)]);
  assert.equal((await list(null,null,76)).nextCursor,null);
  await db.exec("insert into public.messages(role,content) select 'assistant','synthetic extra '||n from generate_series(1,30) g(n)");
  const limited=await list(null,null,100000);
  assert.equal(limited.messages.length,100);
  assert.ok(limited.nextCursor);
  const cursor=(await list()).nextCursor;
  await value('select public.wipe_user_memory() value');
  assert.deepEqual(await list(),{messages:[],nextCursor:null});
  assert.deepEqual(await list(cursor.created_at,cursor.id),{messages:[],nextCursor:null});
  await as(other);
  assert.equal((await list()).messages.length,1);
});
