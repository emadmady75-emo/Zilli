import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const impl=await import('../src/app/api/search/live/handler.ts').catch(error=>{
  if(error.code!=='ERR_MODULE_NOT_FOUND'||!error.url?.endsWith('/search/live/handler.ts')) throw error;
  return null;
});
const origin='https://mared.example.com';
const request=(body={query:'سعر الدهب',language:'ar'},headers={})=>new Request(`${origin}/api/search/live`,{
  method:'POST',headers:{origin,'sec-fetch-site':'same-origin','content-type':'application/json',...headers},
  body:typeof body==='string'?body:JSON.stringify(body),
});
const env={SERPER_API_KEY:'offline-fixture',MARED_APP_URL:origin};
const never=async()=>assert.fail('must not hit Serper');
const handler=(options={})=>{
  assert.ok(impl,'Live search handler is not implemented');
  return impl.createLiveSearchHandler({owner:async()=> 'fixture-user',env,send:never,...options});
};

test('Next route binds server-authenticated owner to POST',()=>{
  assert.ok(impl,'Live search handler is not implemented');
  const route=readFileSync(new URL('../src/app/api/search/live/route.ts',import.meta.url),'utf8');
  assert.match(route,/import \{ voiceOwner \} from /);
  assert.match(route,/export const POST\s*=\s*createLiveSearchHandler\(\{owner:voiceOwner,env:process.env\}\)/);
});

test('rejects foreign origins before reading session or body',async()=>{
  const handle=handler({owner:async()=>assert.fail('must not check session')});
  for(const headers of [{origin:'https://other.example.com'},{'sec-fetch-site':'same-site'}]){
    const req=request(undefined,headers);
    assert.equal((await handle(req)).status,403);
    assert.equal(req.bodyUsed,false);
  }
});

test('requires an authenticated owner before reading the request body',async()=>{
  const req=request();
  assert.equal((await handler({owner:async()=>null})(req)).status,401);
  assert.equal(req.bodyUsed,false);
});

test('only sends the standalone current query to Serper and returns the Live tool response shape',async()=>{
  const res=await handler({send:async(url,init)=>{
    assert.equal(String(url),'https://google.serper.dev/search');
    assert.deepEqual(JSON.parse(init.body),{q:'سعر الدهب',gl:'eg',hl:'ar',num:5});
    return Response.json({answerBox:{answer:'123 Egyptian pounds'},organic:[{title:'Example report',snippet:'Reported today.',link:'https://example.com/news'}]});
  }})(request({query:'سعر الدهب',language:'ar',history:'do-not-send',quote:'do-not-send'}));
  assert.equal(res.status,200);
  assert.equal(res.headers.get('cache-control'),'private, no-store');
  assert.equal(res.headers.get('cross-origin-resource-policy'),'same-origin');
  assert.deepEqual(await res.json(),{answer:'123 Egyptian pounds',items:[{title:'Example report',snippet:'Reported today.',link:'https://example.com/news',date:null}]});
});

test('bounds content-type, query, language and actual body bytes',async()=>{
  const handle=handler();
  assert.equal((await handle(request(undefined,{'content-type':'text/plain'}))).status,415);
  assert.equal((await handle(request({query:'x'.repeat(501),language:'en'}))).status,400);
  assert.equal((await handle(request({query:'abc',language:'fr'}))).status,400);
  assert.equal((await handle(request('{bad JSON'))).status,400);
  assert.equal((await handle(request('x'.repeat(4097),{'content-length':'1'}))).status,413);
});

test('caps paid searches by verified owner and by process in a bounded time window',async()=>{
  let uid='first',now=1000,calls=0;
  const handle=handler({owner:async()=>uid,now:()=>now,send:async()=>{calls++;return Response.json({organic:[]});}});
  for(let i=0;i<6;i++) assert.equal((await handle(request())).status,200);
  const limited=await handle(request({query:'other',language:'en',ownerId:'replace-me'}));
  assert.equal(limited.status,429);
  assert.equal(limited.headers.get('retry-after'),'60');
  for(let i=0;i<54;i++) {
    uid=`user-${i}`;
    assert.equal((await handle(request())).status,200);
  }
  uid='new-user';
  assert.equal((await handle(request())).status,429);
  assert.equal(calls,60);
  now+=60_000;
  assert.equal((await handle(request())).status,200);
});

test('upstream auth and quota failures return a generic unavailable response',async()=>{
  for(const status of [403,429]) {
    const res=await handler({send:async()=>new Response('secret diagnostic',{status})})(request());
    assert.equal(res.status,503);
    assert.deepEqual(await res.json(),{code:'unavailable'});
  }
});
