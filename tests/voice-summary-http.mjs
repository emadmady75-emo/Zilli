// Builds and exercises the real Next handler against synthetic loopback services.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {createServer as tcpServer} from 'node:net';
import {setTimeout as sleep} from 'node:timers/promises';
import {createServerClient} from '@supabase/ssr';
import {fixture,demoAccount} from './supabase-fixture.mjs';
import {parseVoiceSummaryCard} from '../src/lib/voice/summary-card.ts';

const backend=await fixture();
const modelCalls=[];
const fake=createServer(async(req,res)=>{
  const chunks=[];for await(const chunk of req)chunks.push(chunk);
  const body=JSON.parse(Buffer.concat(chunks));
  const input=JSON.parse(body.messages[1].content);
  modelCalls.push(input);
  const model={title:'Workshop plan',bullets:['The venue is set.','The user will send the agenda.'],nextStepSourceIds:[input.exchanges[1].id]};
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  res.end(`data: ${JSON.stringify({choices:[{delta:{content:JSON.stringify(model)},finish_reason:'stop'}]})}\n\n`);
});
await new Promise(resolve=>fake.listen(0,'127.0.0.1',resolve));
const port=await new Promise(resolve=>{const s=tcpServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});
const origin=`http://127.0.0.1:${port}`;
const baseEnv=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(path|systemroot|windir|localappdata|userprofile|home|tmp|temp|tmpdir)$/i.test(k)));
const env={...baseEnv,MARED_LOCAL_MODE:'1',MARED_APP_URL:origin,
  NEXT_PUBLIC_SUPABASE_URL:backend.url,NEXT_PUBLIC_SUPABASE_ANON_KEY:backend.apiKey,SUPABASE_SERVICE_ROLE_KEY:backend.serviceKey,
  AI_PROVIDER:'openai_compatible',AI_MODEL:'voice-summary-fixture',AI_BASE_URL:`http://127.0.0.1:${fake.address().port}/v1`,AI_API_KEY:'',MEMORY_AI_PROVIDER:'local'};
const start=(args)=>spawn(process.execPath,['node_modules/next/dist/bin/next',...args],{env,stdio:['ignore','pipe','pipe']});
const exit=child=>new Promise((resolve,reject)=>{child.once('exit',resolve);child.once('error',reject);});
let next,done;
try {
  // Public Supabase config is inlined, even in server route bundles.
  const build=start(['build']);
  let log='';
  build.stdout.on('data',v=>{log+=v;});build.stderr.on('data',v=>{log+=v;});
  assert.equal(await exit(build),0,log);
  next=start(['start','-H','127.0.0.1','-p',String(port)]);
  log='';
  next.stdout.on('data',v=>{log+=v;});next.stderr.on('data',v=>{log+=v;});
  done=exit(next);
  let ready=false;
  for(let i=0;i<100&&next.exitCode===null;i++) {
    try {if((await fetch(`${origin}/login`,{signal:AbortSignal.timeout(1000)})).ok){ready=true;break;}}catch{}
    await sleep(100);
  }
  assert.equal(ready,true,log);
  const cookies=new Map();
  const session=createServerClient(backend.url,backend.apiKey,{cookies:{
    getAll:()=>Array.from(cookies,([name,value])=>({name,value})),
    setAll:list=>{for(const {name,value} of list) cookies.set(name,value);},
  }});
  assert.equal((await session.auth.signInWithPassword(demoAccount)).error,null);
  assert.equal((await session.rpc('complete_onboarding',{p_nickname:'QA',p_name:'Nour',p_gender:'female',p_avatar:'nour_echo',p_aura:'#10B981',p_language:'en',p_theme:'dark',p_pin:null})).error,null);
  const callId=randomUUID(), durationMs=56000;
  const summary=(authed=true)=>fetch(`${origin}/api/voice/summary`,{method:'POST',headers:{origin,'Content-Type':'application/json',
    ...(authed?{Cookie:Array.from(cookies,([name,value])=>`${name}=${value}`).join('; ')}:{})},body:JSON.stringify({callId,durationMs})});
  const spoken=[];
  const turn=async (user,assistant)=>{
    const p_id=randomUUID(),p_message_id=randomUUID();
    const start=await session.rpc('begin_voice_chat',{p_id,p_message_id,p_call_id:callId,p_content:user});
    assert.equal(start.error,null); assert.equal(start.data.status,'ok');
    const finish=await session.rpc('finish_voice_chat',{p_id,p_content:assistant,p_mood:'copilot'});
    assert.equal(finish.error,null); assert.equal(finish.data.content,assistant);
    return {id:p_message_id,user,assistant};
  };
  assert.equal((await summary(false)).status,401);
  spoken.push(await turn('The venue is the community centre.','The venue is set.'));
  const short=await summary();
  assert.equal(short.status,204,JSON.stringify({cookieCount:cookies.size,calls:backend.calls,log}));
  await turn('Who won the final?','[Live search reply — shown in this session]');
  spoken.push(await turn('I will send the workshop agenda.','Thank you.'));
  const result=await summary();
  assert.equal(result.status,200);
  assert.equal(result.headers.get('cache-control'),'private, no-store');
  const {message}=await result.json();
  assert.equal(message.mood_tag,'call_summary');
  assert.equal(parseVoiceSummaryCard(message.content).durationMs,durationMs);
  assert.deepEqual(modelCalls,[{language:'en',companionName:'Nour',exchanges:spoken}]);
  assert.deepEqual(await (await summary()).json(),{message});
  assert.equal(modelCalls.length,1);
  const pages=await session.rpc('list_messages',{p_limit:35});
  assert.equal(pages.error,null);
  assert.deepEqual(pages.data.messages.filter(m=>m.mood_tag==='call_summary'),[message]);
  await backend.db.exec('reset role');
  assert.deepEqual((await backend.db.query('select topic from public.open_loops')).rows,[{topic:'send the workshop agenda'}]);
  console.log('Voice summary HTTP: verified authenticated Next route, 204 minimum, safe provider input, persisted card/tasks and replay.');
} finally {
  if(next?.exitCode===null)next.kill();
  await done?.catch(()=>{});
  fake.closeAllConnections();await new Promise(resolve=>fake.close(resolve));
  await backend.close();
}
