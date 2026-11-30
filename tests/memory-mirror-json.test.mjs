import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { writeSnapshot } from '../scripts/local-json.mjs';
import { fixture } from './supabase-fixture.mjs';

const available=async db=>(await db.query("select to_regprocedure('public.get_memory_mirror()') is not null ready")).rows[0].ready;
const install=async db=>{
  await db.exec('reset role');
  if (!await available(db)) await db.exec(await readFile(new URL('../supabase/migrations/007_memory_mirror.sql',import.meta.url),'utf8'));
  await db.exec('set role authenticated');
};
const get=async(db,sql,params=[]) => (await db.query(`select ${sql} v`,params)).rows[0].v;

test('Memory Mirror reads preserve a snapshot and manual edits survive a JSON restart',async()=>{
  const dir=await mkdtemp(join(process.env.TMPDIR||process.cwd(),'mared-mirror-snapshot-'));
  const path=join(dir,'local-db.json');
  let f;
  try {
    f=await fixture();
    await get(f.db,"public.complete_onboarding('QA','Mared','male','mared_classic','#6366F1','en','light',null)");
    const {revision}=await get(f.db,'public.get_hot_memory()');
    const source=(await f.db.query("insert into public.messages(role,content) values('user','synthetic') returning id")).rows[0].id;
    assert.equal(await get(f.db,'public.apply_memory($1,$2,$3)',[revision,source,JSON.stringify({preferences:['Mint tea']})]),'applied');
    await f.db.exec('reset role');
    await f.db.exec("insert into public.secrets_vault(user_id,title,content) values(auth.uid(),'Synthetic entry','Synthetic body')");
    await writeSnapshot(f.db,path);
    const original=JSON.parse(await readFile(path,'utf8'));
    await install(f.db);
    assert.equal((await get(f.db,'public.get_memory_mirror()')).vault_count,1);
    await writeSnapshot(f.db,path);
    assert.deepEqual(JSON.parse(await readFile(path,'utf8')),original);
    await f.close();f=await fixture({jsonPath:path});
    await install(f.db);
    assert.equal(await get(f.db,'public.update_memory_mirror($1,$2)',[revision,JSON.stringify({kind:'preference',position:1,expected:'Mint tea',value:'Jasmine tea'})]),'applied');
    await writeSnapshot(f.db,path);
    await f.close();f=await fixture({jsonPath:path});
    await install(f.db);
    const view=await get(f.db,'public.get_memory_mirror()');
    assert.notEqual(view.revision,revision);
    assert.deepEqual(view.preferences,[{position:1,value:'Jasmine tea'}]);
    assert.deepEqual(await get(f.db,'public.get_memory_vault_titles(null)'),{status:'ok',titles:['Synthetic entry']});
    const restarted=JSON.parse(await readFile(path,'utf8'));
    assert.equal(restarted.version,original.version);
    assert.deepEqual(Object.keys(restarted.tables),Object.keys(original.tables));
    for(const table of Object.keys(original.tables)) {
      if(table!=='mared_private.memory_state') assert.deepEqual(restarted.tables[table],original.tables[table]);
    }
  } finally {await f?.close();await rm(dir,{recursive:true,force:true});}
});
