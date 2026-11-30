import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from './supabase-fixture.mjs';
const demoAccount = { email:'mared@example.test', password:'synthetic-local-only' };

const scratch = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA,'hermes','cache','scratch') : process.cwd();
const open = (backend, path, data, headers = {}) => fetch(`${backend.url}${path}`, {
  method: data === undefined ? 'GET' : 'POST', headers: {'content-type':'application/json', apikey:backend.apiKey,...headers},
  ...(data === undefined ? {} : {body:JSON.stringify(data)}),
});
const tokenPath = '/auth/v1/token?grant_type=password';

test('local sign-in only accepts the test account; no real signup or anonymous session', async () => {
  const backend = await fixture();
  try {
    assert.equal((await open(backend,tokenPath,demoAccount,{apikey:'wrong'})).status,401);
    assert.equal((await open(backend,tokenPath,{...demoAccount,password:'not-it'})).status,400);
    assert.equal((await open(backend,'/auth/v1/signup',{...demoAccount,email:'other@example.test'})).status,400);
    const r = await open(backend,tokenPath,demoAccount);
    assert.equal(r.status,200);
    const {access_token} = await r.json();
    assert.equal((await open(backend,'/auth/v1/user',undefined,{authorization:`Bearer ${access_token}`})).status,200);
    assert.equal((await open(backend,'/rest/v1/messages?select=content')).status,401);
  } finally { await backend.close(); }
});

test('a local preview database preserves onboarding and messages across restarts', async () => {
  const folder = await mkdtemp(join(scratch,'mared-qa-'));
  const opts = { dataDir:join(folder,'pgdata') };
  let backend;
  try {
    backend = await fixture(opts);
    await backend.db.exec("select public.complete_onboarding('QA','Mared','male','mared_classic','#6366F1','ar','dark',null); insert into public.messages(role,content) values ('user','persisted synthetic message');");
    await backend.close();
    backend = undefined;
    backend = await fixture(opts);
    assert.deepEqual((await backend.db.query('select nickname from public.user_profiles')).rows,[{nickname:'QA'}]);
    assert.deepEqual((await backend.db.query('select content from public.messages')).rows,[{content:'persisted synthetic message'}]);
  } finally { await backend?.close(); await rm(folder,{recursive:true,force:true}); }
});
