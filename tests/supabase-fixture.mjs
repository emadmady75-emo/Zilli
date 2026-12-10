import { createServer } from 'node:http';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { readSnapshot, restoreSnapshot, writeSnapshot } from '../scripts/local-json.mjs';

const uid = '20000000-0000-4000-8000-000000000001';
export const demoAccount = Object.freeze({email:'mared@example.test',password:'synthetic-local-only'});
const user = { id:uid, email:demoAccount.email, aud:'authenticated', role:'authenticated', app_metadata:{}, user_metadata:{}, created_at:'2026-01-01T00:00:00Z' };
const encode = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
const allowedRpc = new Set(['complete_onboarding','has_privacy_pin','save_companion','verify_privacy_pin','change_privacy_pin','wipe_user_memory','get_passkey','put_passkey_challenge','take_passkey_challenge','save_passkey','remove_passkey','advance_passkey','begin_chat','finish_chat','get_hot_memory','apply_memory','vault_save','vault_recall']);
const readOnlyRpc = new Set(['has_privacy_pin','get_passkey','vault_recall','get_memory_mirror','pulse_status']);
for (const name of ['get_memory_mirror','update_memory_mirror','get_memory_vault_titles','pulse_status','pulse_subscribe','pulse_unsubscribe','pulse_test']) allowedRpc.add(name);
for (const name of ['soul_export','soul_import','list_messages','get_message_upload','prepare_visual_memory','list_visual_memories','delete_visual_memory','browse_visual_memories']) allowedRpc.add(name);
for (const name of ['begin_voice_chat','finish_voice_chat','prepare_voice_summary','begin_chat_reply','finish_chat_reaction','toggle_message_reaction','begin_chat_note','finish_chat_note']) allowedRpc.add(name);
for (const name of ['list_messages','get_message_upload','list_visual_memories','browse_visual_memories']) readOnlyRpc.add(name);
for (const name of ['list_spaces','list_scoped_messages','begin_scoped_chat','archive_space','delete_space']) allowedRpc.add(name);
for (const name of ['list_spaces','list_scoped_messages']) readOnlyRpc.add(name);
for (const name of ['list_space_visual_memories','prepare_space_visual_memory','commit_space_visual_memory','delete_space_visual_memory']) allowedRpc.add(name);
readOnlyRpc.add('list_space_visual_memories');
const serviceFns={
  '/rest/v1/rpc/commit_visual_memory':['commit_visual_memory',['p_user_id','p_revision','p_message_id','p_attachment_id','p_title','p_summary']],
  '/rest/v1/rpc/commit_voice_summary':['commit_voice_summary',['p_user_id','p_call_id','p_capture','p_card','p_next_step_ids']],
};
const selection = /^[a-z_]+(?:,[a-z_]+)*$/;
const uuidFilter=/^eq\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const spaceFields=new Set(['user_id','title','goal','icon','color']);
const taskInsertFields=new Set(['id','user_id','space_id','title','status','due_date','source_message_id']);
const taskPatchFields=new Set(['title','status','due_date']);
export async function fixture({ dataDir, jsonPath } = {}) {
  const sid = randomUUID();
  const apiKey = randomBytes(32).toString('base64url');
  const serviceKey = `sb_secret_${randomBytes(32).toString('base64url')}`;
  const signingKey = randomBytes(32);
  const refresh = randomBytes(32).toString('base64url');
  const snapshot = jsonPath ? await readSnapshot(jsonPath) : null;
  const db = await PGlite.create(snapshot ? 'memory://' : dataDir ?? 'memory://',{extensions:{pgcrypto}});
  const migration = await readFile(new URL('../supabase/migrations/001_initial_schema.sql',import.meta.url),'utf8');
  const baseline = createHash('sha256').update(migration.replaceAll('\r\n','\n')).digest('hex');
  try {
    const { rows:[status] } = await db.query("select to_regclass('mared_fixture.baseline') is not null ready");
    if (status.ready) {
      const { rows:[applied] } = await db.query('select digest from mared_fixture.baseline');
      if (applied?.digest !== baseline) throw new Error('Local schema baseline changed. Keep the existing preview folder as a backup and initialize a new local preview.');
    } else {
      await db.transaction(async tx => {
        await tx.exec(`create role anon; create role authenticated; create schema auth; create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    create function auth.jwt() returns jsonb language sql stable as $$select jsonb_build_object('session_id',current_setting('request.jwt.claim.session_id',true))$$;
    grant usage on schema auth to anon,authenticated; insert into auth.users values ('${uid}');`);
        await tx.exec(migration.replace(/^\s*begin\s*;/i,'').replace(/commit\s*;\s*$/i,''));
        await tx.exec('create schema mared_fixture; create table mared_fixture.baseline(digest text primary key)');
        await tx.query('insert into mared_fixture.baseline(digest) values($1)',[baseline]);
      });
    }
    const {rows:[chat]} = await db.query("select to_regclass('mared_private.chat_turns') is not null ready");
    if (!chat.ready) await db.exec(await readFile(new URL('../supabase/migrations/002_streaming_chat.sql',import.meta.url),'utf8'));
    const {rows:[gender]}=await db.query("select to_regprocedure('public.save_companion(text,text,text,text,text,text)') is not null ready");
    if (!gender.ready) await db.exec(await readFile(new URL('../supabase/migrations/003_user_gender.sql',import.meta.url),'utf8'));
    const {rows:[memory]}=await db.query("select to_regprocedure('public.get_hot_memory()') is not null ready");
    if (!memory.ready) await db.exec(await readFile(new URL('../supabase/migrations/004_living_memory.sql',import.meta.url),'utf8'));
    const {rows:[idempotency]}=await db.query("select to_regprocedure('public.begin_chat(uuid,text,text,uuid)') is not null ready");
    const {rows:[{ready:attachmentChat}]}=await db.query("select to_regprocedure('public.begin_chat(uuid,text,text,uuid,jsonb)') is not null ready");
    if (!idempotency.ready && !attachmentChat) {
      let sql;
      try { sql=await readFile(new URL('../supabase/migrations/005_idempotent_chat.sql',import.meta.url),'utf8'); }
      catch(error) { if(error.code!=='ENOENT') throw error; }
      if (sql) await db.exec(sql);
    }
    await db.exec("do $$begin if not exists(select 1 from pg_roles where rolname='service_role') then create role service_role; end if; end$$");
    for (const [fn,file] of [['pulse_status','006_push_and_pulse.sql'],['get_memory_mirror','007_memory_mirror.sql'],['pulse_test','008_persist_pulse.sql']]) {
      const {rows:[{ready}]}=await db.query('select to_regprocedure($1) is not null ready',[`public.${fn}()`]);
      if (!ready) await db.exec(await readFile(new URL(`../supabase/migrations/${file}`,import.meta.url),'utf8'));
    }
    for(const [signature,file] of [['list_messages(timestamp with time zone,uuid,integer)','009_message_pagination.sql'],['soul_export(text)','010_portable_soul.sql']]) {
      const {rows:[{ready}]}=await db.query('select to_regprocedure($1) is not null ready',[`public.${signature}`]);
      if(!ready) await db.exec(await readFile(new URL(`../supabase/migrations/${file}`,import.meta.url),'utf8'));
    }
    if(!attachmentChat) await db.exec(await readFile(new URL('../supabase/migrations/011_attachments.sql',import.meta.url),'utf8'));
    const {rows:[{ready:attachmentProjection}]}=await db.query("select to_regprocedure('public.list_scoped_messages(timestamptz,uuid,integer,uuid)') is not null or position('m.attachments' in pg_get_functiondef('public.list_messages(timestamptz,uuid,integer)'::regprocedure))>0 ready");
    if(!attachmentProjection) await db.exec(await readFile(new URL('../supabase/migrations/012_attachment_projections.sql',import.meta.url),'utf8'));
    for(const [signature,file] of [['save_companion(text,text,text,text,text,text,jsonb,boolean)','013_personality_tuner.sql'],['list_visual_memories()','014_visual_memories.sql'],['prepare_voice_summary(uuid)','015_voice_calls.sql'],['toggle_message_reaction(uuid,text)','016_reactions_and_reply.sql']]) {
      const {rows:[{ready}]}=await db.query('select to_regprocedure($1) is not null ready',[`public.${signature}`]);
      if(!ready) await db.exec(await readFile(new URL(`../supabase/migrations/${file}`,import.meta.url),'utf8'));
    }
    const {rows:[{ready:casting}]}=await db.query("select to_regprocedure('public.save_companion(text,text,text,text,text,text,jsonb,boolean,text)') is not null ready");
    if(!casting) await db.exec(await readFile(new URL('../supabase/migrations/017_voice_casting.sql',import.meta.url),'utf8'));
    const {rows:[{ready:notes}]}=await db.query("select to_regprocedure('public.finish_chat_note(uuid,text,text,text,boolean,jsonb)') is not null ready");
    if(!notes) await db.exec(await readFile(new URL('../supabase/migrations/018_message_voice_notes.sql',import.meta.url),'utf8'));
    const {rows:[{ready:scopes}]}=await db.query("select to_regprocedure('public.begin_scoped_chat(uuid,text,text,uuid,uuid,boolean,jsonb,uuid)') is not null ready");
    if(!scopes) await db.exec(await readFile(new URL('../supabase/migrations/019_spaces_and_tasks.sql',import.meta.url),'utf8'));
    const {rows:[{ready:spaceFiles}]}=await db.query("select to_regprocedure('public.commit_space_visual_memory(uuid,uuid,uuid,uuid,text,text)') is not null ready");
    if(!spaceFiles) await db.exec(await readFile(new URL('../supabase/migrations/020_space_files_rpc.sql',import.meta.url),'utf8'));
    const upgraded=snapshot && await restoreSnapshot(db,snapshot);
    await db.exec(`set role authenticated; select set_config('request.jwt.claim.sub','${uid}',false), set_config('request.jwt.claim.session_id','${sid}',false);`);
    if (jsonPath && (!snapshot || upgraded)) await writeSnapshot(db,jsonPath);
  } catch (error) { await db.close(); throw error; }
  if (dataDir && jsonPath && !snapshot) {
    await db.close();
    return fixture({jsonPath});
  }
  let storageFailed=false;
  const persist = async () => {
    if (!jsonPath) return;
    try {await writeSnapshot(db,jsonPath);}
    catch {storageFailed=true;throw new Error('Local persistence failed');}
  };
  let token;
  const session = () => {
    const expires = Math.floor(Date.now()/1000)+3600;
    const payload = `${encode({alg:'HS256',typ:'JWT'})}.${encode({sub:uid,session_id:sid,role:'authenticated',aud:'authenticated',exp:expires})}`;
    token = `${payload}.${createHmac('sha256',signingKey).update(payload).digest('base64url')}`;
    return { access_token:token, token_type:'bearer', refresh_token:refresh, expires_in:3600, expires_at:expires, user };
  };
  const calls = [];
  const values = async (sql,params=[]) => (await db.query(sql,params)).rows;
  const handle = async (req,res) => {
    const u = new URL(req.url,'http://localhost');
    const path = u.pathname, method = req.method;
    if (calls.length < 1000) calls.push(`${method} ${path}`);
    const result = (value,status=200,headers={}) => {res.writeHead(status,{'content-type':'application/json',...headers});res.end(JSON.stringify(value));};
    try {
      const service=method==='POST'&&req.headers.apikey===serviceKey&&Object.hasOwn(serviceFns,path)?serviceFns[path]:null;
      if (req.headers.apikey !== apiKey && !service) return result({message:'Local API key required',code:'401'},401);
      if (storageFailed) return result({message:'Local storage unavailable; restart after checking disk access',code:'storage_failed'},503);
      const chunks=[];
      let size=0;
      const maxBody=path==='/rest/v1/rpc/soul_import' && token && req.headers.authorization===`Bearer ${token}` ? 48*1024*1024 : 65_536;
      for await (const chunk of req) { size+=chunk.length;if (size>maxBody) return result({message:'Body too large'},413);chunks.push(chunk); }
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      if (service) {
        const [fn,args]=service;
        if (Object.keys(body).length!==args.length||body.p_user_id!==uid||args.some(key=>!Object.hasOwn(body,key))) return result({message:'Invalid service payload'},400);
        if (fn==='commit_visual_memory'&&args.some(key=>typeof body[key]!=='string')) return result({message:'Invalid visual pin'},400);
        const value=await db.transaction(async tx=>{
          await tx.exec('set local role service_role');
          const {rows:[row]}=await tx.query(`select public.${fn}(${args.map((_,i)=>`$${i+1}`).join(',')}) as value`,args.map(key=>body[key]));
          return row.value;
        });
        await persist();
        return result(value);
      }
      if (method==='POST' && ['/auth/v1/signup','/auth/v1/token'].includes(path)) {
        if (path==='/auth/v1/token' && u.searchParams.get('grant_type')==='refresh_token') {
          if (body.refresh_token===refresh && token) return result(session());
          return result({message:'Local session expired',code:'refresh_token_not_found'},400);
        }
        if (body.email===demoAccount.email && body.password===demoAccount.password) return result(session());
        return result({message:'Use the local demo account',code:'invalid_credentials'},400);
      }
      if (!token || req.headers.authorization!==`Bearer ${token}`) return result({message:'Fixture session missing',code:'session_not_found'},401);
      if (path==='/auth/v1/user') return result(user);
      if (path==='/auth/v1/logout') {res.writeHead(204);return res.end();}
      if (path.startsWith('/rest/v1/rpc/')) {
        const fn=path.split('/').at(-1), params=Object.keys(body);
        if (!allowedRpc.has(fn) || !params.every(k=>/^p_[a-z_]+$/.test(k))) return result({message:'Unsupported RPC'},400);
        const [row] = await values(`select public.${fn}(${params.map((p,i)=>`${p}=>$${i+1}`).join(',')}) as value`,Object.values(body));
        if (!readOnlyRpc.has(fn)) await persist();
        return result(row.value === '' ? null : row.value);
      }
      const table=path.split('/').at(-1), select=u.searchParams.get('select');
      const single=(req.headers.accept ?? '').includes('application/vnd.pgrst.object');
      if (path==='/rest/v1/spaces' && ['GET','POST','PATCH'].includes(method) && (select==='*'||selection.test(select))) {
        const id=u.searchParams.get('id'), owner=u.searchParams.get('user_id'), active=u.searchParams.get('is_archived'), title=u.searchParams.get('title');
        if ((id!==null&&!uuidFilter.test(id))||(owner!==null&&!uuidFilter.test(owner))||(active!==null&&active!=='eq.false')||(title!==null&&!title.startsWith('eq.'))) return result({message:'Unsupported Space filter'},400);
        const keys=Object.keys(body), params=method==='GET'?[]:Object.values(body);
        const idWhere=id?` and id=$${params.push(id.slice(3))}::uuid`:'';
        const ownerWhere=owner?` and user_id=$${params.push(owner.slice(3))}::uuid`:'';
        const activeWhere=active?' and not is_archived':'';
        const titleWhere=title!==null?` and title=$${params.push(title.slice(3))}`:'';
        let rows;
        if(method==='POST') {
          if(!keys.length||keys.some(key=>!spaceFields.has(key))||id||owner||active||title!==null) return result({message:'Unsupported Space insert'},400);
          rows=await values(`insert into public.spaces (${keys.join(',')}) values (${keys.map((_,i)=>`$${i+1}`).join(',')}) returning ${select}`,params);
          await persist();
        } else if(method==='PATCH') {
          if(!id||!keys.length||keys.some(key=>!spaceFields.has(key)||key==='user_id')) return result({message:'Unsupported Space update'},400);
          rows=await values(`update public.spaces set ${keys.map((key,i)=>`${key}=$${i+1}`).join(',')} where user_id=auth.uid()${idWhere}${ownerWhere}${activeWhere}${titleWhere} returning ${select}`,params);
          await persist();
        } else {
          rows=await values(`select ${select} from public.spaces where user_id=auth.uid()${idWhere}${ownerWhere}${activeWhere}${titleWhere}`,params);
        }
        if(single&&rows.length!==1)return result({message:'No row',details:'The result contains 0 rows',code:'PGRST116'},406);
        return result(single?rows[0]:rows,method==='POST'?201:200);
      }
      if(path==='/rest/v1/space_tasks'&&['GET','POST','PATCH','DELETE'].includes(method)&&(select==='*'||selection.test(select))) {
        const keys=Object.keys(body), params=Object.values(body), predicates=[];
        const onConflict=u.searchParams.get('on_conflict');
        const ignoreDuplicate=method==='POST'&&onConflict==='id'&&(req.headers.prefer??'').includes('resolution=ignore-duplicates');
        if(onConflict!==null&&!ignoreDuplicate)return result({message:'Unsupported Task conflict handling'},400);
        for(const [key,filter] of u.searchParams){
          if(['select','order','offset','limit','on_conflict'].includes(key))continue;
          if(['id','user_id','space_id'].includes(key)&&uuidFilter.test(filter)){
            predicates.push(`${key}=$${params.push(filter.slice(3))}::uuid`);
          }else if(method==='GET'&&key==='space_id'&&filter.startsWith('in.(')&&filter.endsWith(')')){
            const ids=filter.slice(4,-1).split(',');
            if(!ids.length||ids.length>100||ids.some(id=>!uuidFilter.test(`eq.${id}`)))return result({message:'Unsupported Task scope'},400);
            predicates.push(`space_id=any($${params.push(ids)}::uuid[])`);
          }else if((key==='status'&&['eq.todo','eq.done'].includes(filter))||(key==='title'&&filter.startsWith('eq.'))){
            predicates.push(`${key}=$${params.push(filter.slice(3))}`);
          }else return result({message:'Unsupported Task filter'},400);
        }
        const where=predicates.length?` where ${predicates.join(' and ')}`:'';
        let rows, responseHeaders;
        if(method==='POST'){
          if(!keys.length||keys.some(key=>!taskInsertFields.has(key))||where)return result({message:'Unsupported Task insert'},400);
          rows=await values(`insert into public.space_tasks (${keys.join(',')}) values (${keys.map((_,i)=>`$${i+1}`).join(',')})${ignoreDuplicate?' on conflict(id) do nothing':''} returning ${select}`,params);
        }else if(method==='PATCH'){
          if(!keys.length||keys.some(key=>!taskPatchFields.has(key))||!where)return result({message:'Unsupported Task update'},400);
          rows=await values(`update public.space_tasks set ${keys.map((key,i)=>`${key}=$${i+1}`).join(',')} ${where} returning ${select}`,params);
        }else if(method==='DELETE'){
          if(!where)return result({message:'Unsupported Task delete'},400);
          rows=await values(`delete from public.space_tasks ${where} returning ${select}`,params);
        }else{
          const order=u.searchParams.get('order'), offset=u.searchParams.get('offset')??'0', limit=u.searchParams.get('limit')??'1000';
          const sort=(order??'').split(',');
          if((order!==null&&sort.some(field=>!/^(status|created_at|id)\.(asc|desc)$/.test(field)))||!/^\d{1,8}$/.test(offset)||!/^\d{1,4}$/.test(limit))return result({message:'Unsupported Task pagination'},400);
          const orderBy=order?` order by ${sort.map(field=>field.replace('.',' ')).join(',')}`:'';
          const exactCount=(req.headers.prefer??'').split(',').some(preference=>preference.trim()==='count=exact');
          const total=exactCount?(await values(`select count(*)::int as count from public.space_tasks ${where}`,params))[0].count:null;
          rows=await values(`select ${select} from public.space_tasks ${where}${orderBy} offset $${params.push(Number(offset))} limit $${params.push(Math.min(Number(limit),1000))}`,params);
          if(total!==null)responseHeaders={'content-range':`${rows.length?`${offset}-${Number(offset)+rows.length-1}`:'*'}/${total}`};
        }
        if(method!=='GET')await persist();
        if(single&&rows.length!==1)return result({message:'No row',details:`The result contains ${rows.length} rows`,code:'PGRST116'},406);
        return result(single?rows[0]:rows,method==='POST'?201:200,responseHeaders);
      }
      if (method==='GET' && ['user_profiles','companion_settings','messages'].includes(table) && selection.test(select)) {
        const requestedLimit=u.searchParams.get('limit');
        const limit=requestedLimit && /^\d{1,3}$/.test(requestedLimit)?Math.min(Number(requestedLimit),100):100;
        const ownerFilter=u.searchParams.get('user_id');
        const idFilter=table==='messages'?u.searchParams.get('id'):null;
        const roleFilter=table==='messages'?u.searchParams.get('role'):null;
        const scopeFilter=table==='messages'?u.searchParams.get('space_id'):null;
        if (idFilter!==null && !uuidFilter.test(idFilter)) return result({message:'Unsupported message id filter'},400);
        if (ownerFilter!==null && !uuidFilter.test(ownerFilter)) return result({message:'Unsupported owner filter'},400);
        if (roleFilter!==null && !['eq.user','eq.assistant'].includes(roleFilter)) return result({message:'Unsupported message role filter'},400);
        if (scopeFilter!==null && scopeFilter!=='is.null' && !uuidFilter.test(scopeFilter)) return result({message:'Unsupported message Space filter'},400);
        const params=idFilter?[idFilter.slice(3)]:[];
        const roleWhere=roleFilter?` and role=$${params.push(roleFilter.slice(3))}`:'';
        const scopeWhere=scopeFilter==='is.null'?' and space_id is null':scopeFilter?` and space_id=$${params.push(scopeFilter.slice(3))}::uuid`:'';
        const ownerWhere=ownerFilter?` and user_id=$${params.push(ownerFilter.slice(3))}::uuid`:'';
        const rows=await values(`select ${select} from public.${table} where user_id=auth.uid()${idFilter?' and id=$1::uuid':''}${roleWhere}${scopeWhere}${ownerWhere}${table==='messages'?` order by created_at desc,id desc limit ${limit}`:''}`,params);
        if (single && rows.length!==1) return result({message:'No row',details:'The result contains 0 rows',code:'PGRST116'},406);
        return result(single ? rows[0] : rows);
      }
      if (method==='PATCH' && table==='user_profiles') {
        const [key] = Object.keys(body);
        if (!['preferred_language','preferred_theme'].includes(key)) return result({message:'Unsupported preference'},400);
        await values(`update public.user_profiles set ${key}=$1 where user_id=auth.uid() and onboarding_completed`,[body[key]]);
        await persist();
        res.writeHead(204);return res.end();
      }
      if (method==='POST' && table==='messages' && selection.test(select)) {
        const rows=await values(`insert into public.messages(role,content) values($1,$2) returning ${select}`,[body.role,body.content]);
        await persist();
        return result(single ? rows[0] : rows,201);
      }
      return result({message:`Unsupported fixture request: ${method} ${path}`},404);
    } catch(error) { console.error('Fixture error:',error.code??error.name);return result({message:'Fixture DB request failed',code:error.code??'XX000'},storageFailed?503:400); }
  };
  let queue=Promise.resolve();
  const server = createServer((req,res) => {
    queue=queue.then(()=>handle(req,res)).catch(()=>{if(!res.destroyed)res.destroy();});
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  return { db, calls, apiKey, serviceKey, url:`http://127.0.0.1:${server.address().port}`, close:async()=>{server.closeAllConnections(); await new Promise(resolve=>server.close(resolve)); await queue;await db.close();} };
}
