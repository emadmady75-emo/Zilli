import { test } from 'node:test';
import assert from 'node:assert/strict';

const handlers=await import('../src/app/api/memory/handlers.ts').catch(error=>{
  if(error.code!=='ERR_MODULE_NOT_FOUND') throw error;
  return null;
});
const origin='https://mared.example.test';
const call=(handler,method,body,headers={})=>handler(new Request(`${origin}/api/memory`,{
  method,headers:{origin,'content-type':'application/json',...headers},...(body===undefined?{}:{body:JSON.stringify(body)})
}));
const check=async(response,status,body)=>{
  assert.equal(response.status,status);
  assert.match(response.headers.get('cache-control'),/private, no-store/);
  assert.equal(response.headers.get('access-control-allow-origin'),null);
  assert.deepEqual(await response.json(),body);
};
const view={revision:null,bio_summary:'',life_pace:'balanced',core_traits:{focus:'Deep work'},preferences:[{position:1,value:'Tea'}],open_loops:[{id:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',topic:'Do it',context:null}],vault_count:1};
const harness=(overrides={})=>{
  assert.ok(handlers,'Memory Mirror HTTP handlers are not implemented');
  const calls=[];
  const api=handlers.memoryHandlers(async()=>{
    calls.push('connect');
    return {
      owner:async()=>{calls.push('owner'); return 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';},
      read:async()=>{calls.push('read'); return {data:view,error:null};},
      update:async(rev,change)=>{calls.push([rev,change]);return {data:'applied',error:null};},
      titles:async(pin)=>{calls.push(pin);return {data:{status:'ok',titles:['A title']},error:null};},
      ...overrides,
    };
  },()=>origin);
  return {api,calls};
};

test('same-origin is required before reaching the data plane',async()=>{
  const {api,calls}=harness();
  await check(await call(api.get,'GET',undefined,{origin:'https://cross.example.test'}),403,{code:'unauthorized'});
  await check(await api.get(new Request(`${origin}/api/memory`)),403,{code:'unauthorized'});
  await check(await call(api.titles,'POST',{pin:'0000'},{'sec-fetch-site':'same-site'}),403,{code:'unauthorized'});
  assert.deepEqual(calls,[]);
  await check(await api.get(new Request(`${origin}/api/memory`,{headers:{'sec-fetch-site':'same-origin'}})),200,view);
});

test('authenticated count and title responses whitelist their fields independently',async()=>{
  const {api}=harness({
    read:async()=>({data:{...view,vault_titles:['private title'],content:'private body',open_loops:[{...view.open_loops[0],user_id:'hidden'}]},error:null}),
    titles:async()=>({data:{status:'ok',titles:['A title'],content:'private body',tags:['hidden']},error:null}),
  });
  await check(await call(api.get,'GET'),200,view);
  await check(await call(api.titles,'POST',{pin:null}),200,{titles:['A title']});
});

test('missing authentication or a storage failure never returns any data',async()=>{
  const {api,calls}=harness({owner:async()=>null});
  await check(await call(api.get,'GET'),401,{code:'unauthorized'});
  await check(await call(api.titles,'POST',{pin:null}),401,{code:'unauthorized'});
  assert.deepEqual(calls,['connect','connect']);
  const denied=harness({read:async()=>({data:view,error:{code:'28000',message:'hidden'}})}).api;
  await check(await call(denied.get,'GET'),403,{code:'unauthorized'});
  const broken=harness({titles:async()=>({data:{titles:['must not leak'],status:'unknown'},error:null})}).api;
  await check(await call(broken.titles,'POST',{pin:null}),503,{code:'unavailable'});
});

test('rejects extra keys, invalid or oversized writes before the owner RPC',async()=>{
  const {api,calls}=harness();
  await check(await call(api.update,'PATCH',{revision:null,change:{kind:'bio',expected:'',value:'a',user_id:'other'}}),400,{code:'invalid'});
  await check(await call(api.titles,'POST',{pin:'12'}),400,{code:'invalid'});
  await check(await call(api.titles,'POST',{pin:'0000'},{'content-type':'text/plain'}),415,{code:'invalid'});
  await check(await call(api.update,'PATCH',{revision:null,change:{kind:'bio',expected:'',value:'a'.repeat(9000)}}),413,{code:'invalid'});
  assert.equal(calls.every(x=>x==='owner'||x==='connect'),true);
  const change={kind:'preference',position:1,expected:'Tea',value:'Coffee'};
  await check(await call(api.update,'PATCH',{revision:null,change}),200,{status:'applied'});
  assert.deepEqual(calls.at(-1),[null,change]);
});

test('PIN failure codes and stale mutation are surfaced without accepting a privileged client hint',async()=>{
  for(const [status,code,http] of [['invalid','pin_invalid',403],['pin_required','pin_required',403],['blocked','pin_blocked',429]]) {
    const {api}=harness({titles:async()=>({data:{status,titles:['hidden']},error:null})});
    await check(await call(api.titles,'POST',{pin:'0000'}),http,{code});
  }
  const {api}=harness({update:async()=>({data:'stale',error:null})});
  await check(await call(api.update,'PATCH',{revision:null,change:{kind:'bio',expected:'',value:'a'}}),409,{code:'stale'});
});
