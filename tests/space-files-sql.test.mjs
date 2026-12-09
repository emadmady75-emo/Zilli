import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

const migrations = new URL('../supabase/migrations/', import.meta.url);
const baseline = (await readdir(migrations)).sort().filter(name => /^\d{3}_[a-z0-9_]+\.sql$/.test(name) && name < '020');
const readMigration = file => readFile(new URL(file, migrations), 'utf8');
const owner = randomUUID(), other = randomUUID();
const attachment = (uid=owner,ext='png',mimeType='image/png') => {
  const id = randomUUID(), storagePath = `${uid}/${id}.${ext}`;
  return {id,name:`Synthetic.${ext}`,mimeType,size:68,storagePath,url:`/api/uploads/${storagePath}`};
};
const val = async (db,sql,args=[]) => (await db.query(sql,args)).rows[0]?.value;
const become = async (db,uid,role='authenticated') => {
  await db.exec(`set role ${role}`);
  await val(db,"select set_config('request.jwt.claim.sub',$1,false) value",[uid]);
};
const list = (db,space) => val(db,'select public.list_space_visual_memories($1) value',[space]);

async function run(body) {
  const db = await PGlite.create({extensions:{pgcrypto}});
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role;
      create schema auth; create table auth.users(id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as $$select '{}'::jsonb$$;
      grant usage on schema auth to anon,authenticated;`);
    for (const file of baseline) await db.exec(await readMigration(file));
    await db.exec(await readMigration('020_space_files_rpc.sql'));
    await db.query('insert into auth.users values($1),($2)',[owner,other]);
    await db.query("insert into public.user_profiles(user_id,nickname,onboarding_completed,preferred_language) values($1,'QA',true,'en'),($2,'QA',true,'ar')",[owner,other]);
    const space = async (uid=owner) => val(db,"insert into public.spaces(user_id,title) values($1,'Synthetic') returning id value",[uid]);
    const message = async (scope,files=[],{uid=owner,role='user',text='Synthetic note',createdAt='2026-01-01T12:00:00Z',id=randomUUID()}={}) =>
      val(db,'insert into public.messages(id,user_id,space_id,role,content,attachments,created_at) values($1,$2,$3,$4,$5,$6,$7) returning id value',
        [id,uid,scope,role,text,files,createdAt]);
    const pin = async (uid,scope,source,file,{createdAt='2026-01-01T12:00:00Z',id=randomUUID()}={}) => ({
      ...(await val(db,"insert into mared_private.visual_memories(id,user_id,space_id,message_id,attachment_id,kind,title,summary,created_at) values($1,$2,$3,$4,$5,'image','Garden plan','Two raised beds.',$6) returning to_jsonb(visual_memories)-'user_id'-'space_id'-'keywords' value",
        [id,uid,scope,source,file.id,createdAt])),attachment:file,
    });
    await body({db,space,message,pin});
  } finally { await db.close(); }
}

test('Space browse returns only canonical active owner cards with a bounded stable order',()=>run(async ({db,space,message,pin})=>{
  const project=await space(), sibling=await space(), foreign=await space(other);
  const file=attachment(), cards=[];
  for (let i=0;i<101;i++) {
    const id=`10000000-0000-4000-8000-${String(i).padStart(12,'0')}`;
    cards.unshift(await pin(owner,project,await message(project,[file]),file,{id}));
  }
  const wrongPath=attachment(other), wrongRole=attachment(), absent=attachment(), unsupported=attachment(owner,'txt','text/plain');
  await pin(owner,project,await message(project,[wrongPath]),wrongPath);
  await pin(owner,project,await message(project,[wrongRole],{role:'assistant'}),wrongRole);
  await pin(owner,project,await message(project,[unsupported]),unsupported);
  await pin(owner,project,await message(project,[file]),absent);
  await pin(owner,project,await message(sibling,[file]),file);
  await pin(owner,sibling,await message(sibling,[file]),file);
  const main=await pin(owner,null,await message(null,[file]),file);
  const foreignFile=attachment(other);
  await pin(other,foreign,await message(foreign,[foreignFile],{uid:other}),foreignFile);
  await become(db,owner);
  assert.deepEqual(await list(db,project),cards.slice(0,100));
  assert.equal((await list(db,sibling)).length,1);
  assert.deepEqual(await list(db,foreign),[]);
  assert.deepEqual(await list(db,null),[]);
  assert.deepEqual(await list(db,randomUUID()),[]);
  assert.deepEqual((await val(db,'select public.browse_visual_memories() value')).map(row=>row.id),[main.id]);
  await become(db,other);
  assert.deepEqual(await list(db,project),[]);
}));

const prepare = (db,scope,source,file) => val(db,'select public.prepare_space_visual_memory($1,$2,$3) value',[scope,source,file.id]);

test('020 can be reapplied without removing an existing pin or widening grants',()=>run(async ({db,space,message,pin})=>{
  const project=await space(),file=attachment();
  const existing=await pin(owner,project,await message(project,[file]),file);
  await db.exec(await readMigration('020_space_files_rpc.sql'));
  assert.equal(await val(db,"select has_function_privilege('anon','public.list_space_visual_memories(uuid)','EXECUTE') value"),false);
  await become(db,owner);
  assert.deepEqual(await list(db,project),[existing]);
}));

test('Space prepare binds the attachment and bounded context to the same owner and timeline',()=>run(async ({db,space,message,pin})=>{
  const project=await space(), sibling=await space(), foreign=await space(other), file=attachment();
  const plain=attachment(owner,'txt','text/plain'), wrongOwnerFile=attachment(other);
  const source=await message(project,[file,plain,wrongOwnerFile],{text:'The garden layout'});
  const main=await message(null,[file],{text:'Excluded Main Room',createdAt:'2026-01-01T11:59:59Z'});
  const neighbor=await message(sibling,[file],{text:'Excluded other Space',createdAt:'2026-01-01T12:00:01Z'});
  await message(project,[],{text:'Too old',createdAt:'2026-01-01T11:39:59Z'});
  await message(project,[],{text:'Earlier same Space',createdAt:'2026-01-01T11:59:50Z'});
  await message(project,[],{text:'A'.repeat(641),createdAt:'2026-01-01T11:59:58Z'});
  const assistant=await message(project,[file],{text:'Two raised beds',createdAt:'2026-01-01T12:00:02Z',role:'assistant'});
  await message(project,[],{text:'Another assistant message',createdAt:'2026-01-01T12:00:03Z',role:'assistant'});
  const pinnedFile=attachment(), pinnedSource=await message(project,[pinnedFile],{createdAt:'2026-01-01T10:00:00Z'});
  const {attachment: _attachment,...expectedPin}=await pin(owner,project,pinnedSource,pinnedFile);
  const foreignSource=await message(foreign,[wrongOwnerFile],{uid:other});
  await become(db,owner);
  const ready=await prepare(db,project,source,file);
  assert.match(ready.revision,/^[0-9a-f-]{36}$/);
  assert.deepEqual({...ready,revision:undefined},{status:'ready',revision:undefined,attachment:file,language:'en',context:[
    {role:'user',text:'Earlier same Space'}, {role:'user',text:'The garden layout',source:true}, {role:'assistant',text:'Two raised beds'},
  ]});
  assert.deepEqual(await prepare(db,project,pinnedSource,pinnedFile),{status:'existing',pin:expectedPin});
  assert.deepEqual(await prepare(db,project,source,plain),{status:'unsupported'});
  for (const [scope,id,item] of [[project,assistant,file],[project,main,file],[project,neighbor,file],[sibling,source,file],
    [project,source,wrongOwnerFile],[project,source,attachment()],[null,main,file],[foreign,foreignSource,wrongOwnerFile]]) {
    assert.deepEqual(await prepare(db,scope,id,item),{status:'missing'});
  }
  await val(db,'select public.archive_space($1) value',[project]);
  assert.deepEqual(await prepare(db,project,source,file),{status:'missing'});
  assert.deepEqual(await list(db,project),[]);
}));

const commit = (db,scope,source,file,revision,title='Garden plan',summary='Two raised beds.') =>
  val(db,'select public.commit_space_visual_memory($1,$2,$3,$4,$5,$6) value',[scope,source,file.id,revision,title,summary]);

test('Space commit rechecks source, auth owner and revision, and converges on an immutable pin',()=>run(async ({db,space,message})=>{
  const project=await space(), sibling=await space(), file=attachment(owner,'pdf','application/pdf');
  const alternate=attachment(), foreign=await space(other), foreignFile=attachment(other);
  const source=await message(project,[file,alternate]), main=await message(null,[file]), foreignSource=await message(foreign,[foreignFile],{uid:other});
  const assistant=await message(project,[file],{role:'assistant'}), unsupported=attachment(owner,'txt','text/plain');
  const unsupportedSource=await message(project,[unsupported]);
  await become(db,owner);
  const {revision}=await prepare(db,project,source,file);
  const {revision:mainRevision}=await val(db,'select public.prepare_visual_memory($1,$2) value',[main,file.id]);
  for (const [scope,id,item,token] of [[sibling,source,file,revision],[foreign,foreignSource,foreignFile,revision],
    [project,assistant,file,revision],[project,source,alternate,revision],[project,unsupportedSource,unsupported,revision],
    [project,main,file,mainRevision],[project,source,file,mainRevision]]) {
    assert.deepEqual(await commit(db,scope,id,item,token),{status:'stale'});
  }
  assert.deepEqual(await commit(db,project,source,file,null),{status:'invalid'});
  assert.deepEqual(await commit(db,project,source,file,revision,'<broken>'),{status:'invalid'});
  assert.deepEqual(await commit(db,project,source,file,revision,'Garden plan','x'.repeat(321)),{status:'invalid'});
  await become(db,other);
  assert.deepEqual(await commit(db,project,source,file,revision),{status:'stale'});
  await db.exec('reset role');
  const updated={...file,name:'Revised.pdf'};
  await db.query('update public.messages set attachments=$1 where id=$2',[[updated,alternate],source]);
  await become(db,owner);
  assert.deepEqual(await commit(db,project,source,file,revision),{status:'stale'});
  const beforeEdit=await prepare(db,project,source,file);
  await db.exec('reset role');
  await db.query("update public.messages set content='Changed note' where id=$1",[source]);
  await become(db,owner);
  assert.deepEqual(await commit(db,project,source,file,beforeEdit.revision),{status:'stale'});
  const ready=await prepare(db,project,source,file);
  const saved=await commit(db,project,source,file,ready.revision);
  assert.equal(saved.status,'saved');
  assert.deepEqual(saved.pin,{id:saved.pin.id,message_id:source,attachment_id:file.id,kind:'pdf',title:'Garden plan',
    summary:'Two raised beds.',created_at:saved.pin.created_at});
  assert.deepEqual(await commit(db,project,source,file,ready.revision,'Retried title'),{status:'existing',pin:saved.pin});
  assert.deepEqual(await prepare(db,project,source,file),{status:'existing',pin:saved.pin});
  assert.deepEqual(await list(db,project),[{...saved.pin,attachment:updated}]);
  const inFlight=await prepare(db,project,source,alternate);
  await val(db,'select public.archive_space($1) value',[project]);
  assert.deepEqual(await commit(db,project,source,alternate,inFlight.revision),{status:'stale'});
  assert.deepEqual(await list(db,project),[]);
}));

test('Space and Main Room pin capacity are bounded separately and duplicates stay idempotent at capacity',()=>run(async ({db,space,message,pin})=>{
  const project=await space(), sibling=await space(), file=attachment();
  for (let i=0;i<99;i++) await pin(owner,sibling,await message(sibling,[file]),file);
  const source=await message(project,[file]), overflow=await message(project,[file]), main=await message(null,[file]);
  await become(db,owner);
  const {revision:mainRevision}=await val(db,'select public.prepare_visual_memory($1,$2) value',[main,file.id]);
  await become(db,owner,'service_role');
  assert.equal((await val(db,"select public.commit_visual_memory($1,$2,$3,$4,'Main card','Main summary') value",[owner,mainRevision,main,file.id])).status,'saved');
  await become(db,owner);
  const {revision}=await prepare(db,project,source,file);
  const {revision:overflowRevision}=await prepare(db,project,overflow,file);
  const saved=await commit(db,project,source,file,revision);
  assert.equal(saved.status,'saved');
  assert.deepEqual(await commit(db,project,source,file,revision),{status:'existing',pin:saved.pin});
  assert.deepEqual(await commit(db,project,overflow,file,overflowRevision),{status:'limit'});
  const extraMainFile=attachment();
  const extraMain=await val(db,"insert into public.messages(role,content,attachments) values('user','Main extra',$1) returning id value",[[extraMainFile]]);
  const extraMainReady=await val(db,'select public.prepare_visual_memory($1,$2) value',[extraMain,extraMainFile.id]);
  await become(db,owner,'service_role');
  assert.equal((await val(db,"select public.commit_visual_memory($1,$2,$3,$4,'Main extra','Main summary') value",
    [owner,extraMainReady.revision,extraMain,extraMainFile.id])).status,'saved');
}));

const remove = (db,scope,id) => val(db,'select public.delete_space_visual_memory($1,$2) value',[scope,id]);

test('Space unpin hard-deletes only an active owner pin and fences an in-flight replay',()=>run(async ({db,space,message,pin})=>{
  const project=await space(), sibling=await space(), file=attachment(), otherFile=attachment();
  const source=await message(project,[file,otherFile]);
  const main=await pin(owner,null,await message(null,[file]),file);
  const siblingPin=await pin(owner,sibling,await message(sibling,[file]),file);
  await become(db,owner);
  const {revision}=await prepare(db,project,source,file);
  const saved=await commit(db,project,source,file,revision);
  const archivedPin=await commit(db,project,source,otherFile,(await prepare(db,project,source,otherFile)).revision);
  const legacyDelete=id=>val(db,'select public.delete_visual_memory($1) value',[id]);
  assert.equal(await legacyDelete(saved.pin.id),'missing');
  assert.equal(await remove(db,project,main.id),'missing');
  assert.equal(await remove(db,null,main.id),'missing');
  assert.equal(await remove(db,sibling,saved.pin.id),'missing');
  await become(db,other);
  assert.equal(await remove(db,project,saved.pin.id),'missing');
  await become(db,owner);
  assert.equal(await remove(db,project,saved.pin.id),'deleted');
  assert.equal(await remove(db,project,saved.pin.id),'missing');
  assert.deepEqual(await commit(db,project,source,file,revision),{status:'stale'});
  assert.deepEqual(await val(db,'select attachments value from public.messages where id=$1',[source]),[file,otherFile]);
  assert.deepEqual(await val(db,'select public.get_message_upload($1) value',[file.storagePath]),file);
  assert.equal((await list(db,sibling))[0].id,siblingPin.id);
  assert.equal(await legacyDelete(main.id),'deleted');
  await val(db,'select public.archive_space($1) value',[project]);
  assert.equal(await remove(db,project,archivedPin.pin.id),'missing');
  assert.equal(await legacyDelete(archivedPin.pin.id),'missing');
  await db.exec('reset role');
  assert.deepEqual((await db.query('select id from mared_private.visual_memories order by id')).rows.map(row=>row.id),
    [archivedPin.pin.id,siblingPin.id].sort());
}));

test('Space capture expires on wipe even when the Space and message are restored with identical IDs and metadata',()=>run(async ({db,space,message})=>{
  const project=await space(), file=attachment(), source=await message(project,[file]);
  await become(db,owner);
  const {revision}=await prepare(db,project,source,file);
  assert.equal((await commit(db,project,source,file,revision)).status,'saved');
  await val(db,'select public.wipe_user_memory() value');
  await db.exec('reset role');
  await db.query("insert into public.spaces(id,user_id,title) values($1,$2,'Synthetic')",[project,owner]);
  await message(project,[file],{id:source});
  await become(db,owner);
  assert.deepEqual(await list(db,project),[]);
  assert.deepEqual(await commit(db,project,source,file,revision),{status:'stale'});
  assert.equal((await commit(db,project,source,file,(await prepare(db,project,source,file)).revision)).status,'saved');
}));

test('Space RPC privileges allow only authenticated owner sessions, with no private schema access',()=>run(async ({db,space,message})=>{
  const project=await space(), file=attachment(), source=await message(project,[file]), token=randomUUID();
  const signatures=['list_space_visual_memories(uuid)','prepare_space_visual_memory(uuid,uuid,uuid)',
    'commit_space_visual_memory(uuid,uuid,uuid,uuid,text,text)','delete_space_visual_memory(uuid,uuid)'];
  const calls=[()=>list(db,project),()=>prepare(db,project,source,file),()=>commit(db,project,source,file,token),()=>remove(db,project,token)];
  for (let i=0;i<signatures.length;i++) {
    const def=await val(db,`select jsonb_build_object('definer',p.prosecdef,'config',p.proconfig,
      'public',exists(select from aclexplode(p.proacl) a where a.grantee=0 and a.privilege_type='EXECUTE')) value
      from pg_proc p where oid=('public.'||$1)::regprocedure`,[signatures[i]]);
    assert.deepEqual(def,{definer:true,config:['search_path=""'],public:false});
  }
  for (const role of ['anon','service_role','authenticated']) {
    await become(db,role==='authenticated'?'':owner,role);
    for (let i=0;i<signatures.length;i++) {
      assert.equal(await val(db,"select has_function_privilege(current_user,'public.'||$1,'EXECUTE') value",[signatures[i]]),role==='authenticated');
      await assert.rejects(calls[i](),{code:role==='authenticated'?'28000':'42501'});
    }
    assert.equal(await val(db,"select has_schema_privilege(current_user,'mared_private','USAGE') value"),false);
  }
  await become(db,owner);
  await assert.rejects(db.query('select * from mared_private.visual_memories'),{code:'42501'});
}));
