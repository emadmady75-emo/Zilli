import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

test('fresh-project bootstrap runs twice, keeps user rows and provisions a private owner bucket',async()=>{
  const script=await readFile(new URL('../supabase/ALL_MIGRATIONS_COMBINED.sql',import.meta.url),'utf8');
  const db=await PGlite.create({extensions:{pgcrypto}});
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role;
      create schema auth; create table auth.users(id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as $$select '{}'::jsonb$$;
      grant usage on schema auth to anon,authenticated;
      create schema storage; create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint);
      create table storage.objects(id uuid primary key default gen_random_uuid(),bucket_id text,name text);
      alter table storage.objects enable row level security;
      create function storage.foldername(text) returns text[] language sql immutable as $$select (string_to_array($1,'/'))[1:array_length(string_to_array($1,'/'),1)-1]$$;
      grant usage on schema storage to authenticated; grant select,insert,delete on storage.objects to authenticated;`);
    await db.exec(script);
    const owner='12345678-1234-4234-8234-123456789012', other='22222222-1234-4234-8234-123456789012';
    await db.query('insert into auth.users values($1),($2)',[owner,other]);
    await db.query("insert into public.user_profiles(user_id,nickname) values($1,'QA')",[owner]);
    await db.exec(script);
    assert.deepEqual((await db.query('select nickname from public.user_profiles')).rows,[{nickname:'QA'}]);
    const check=(await db.query(`select (select public from storage.buckets where id='zilli-uploads') as bucket_public,
      (select count(*)::int from pg_policies where schemaname='storage' and policyname like 'zilli_attachment_%') as storage_policies,
      has_function_privilege('anon','public.wipe_user_memory()','EXECUTE') as anon_wipe,
      to_regclass('mared_private.visual_memories') is not null as visuals,
      has_function_privilege('authenticated','public.commit_space_visual_memory(uuid,uuid,uuid,uuid,text,text)','EXECUTE') as scoped_commit,
      has_function_privilege('service_role','public.commit_space_visual_memory(uuid,uuid,uuid,uuid,text,text)','EXECUTE') as service_scoped_commit,
      exists(select 1 from information_schema.columns where table_schema='public' and table_name='companion_settings' and column_name='personality_tuner') as tuner`)).rows[0];
    assert.deepEqual(check,{bucket_public:false,storage_policies:3,anon_wipe:false,visuals:true,scoped_commit:true,service_scoped_commit:false,tuner:true});
    await db.exec('set role authenticated');
    await db.query("select set_config('request.jwt.claim.sub',$1,false)",[owner]);
    await db.query("insert into storage.objects(bucket_id,name) values('zilli-uploads',$1)",[`${owner}/qa.png`]);
    await assert.rejects(db.query("insert into storage.objects(bucket_id,name) values('zilli-uploads',$1)",[`${other}/qa.png`]),{code:'42501'});
    await db.query("select set_config('request.jwt.claim.sub',$1,false)",[other]);
    assert.deepEqual((await db.query('select name from storage.objects')).rows,[]);
  }finally{await db.close();}
});
