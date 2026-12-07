import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {createServer as httpServer} from 'node:http';
import {setTimeout as sleep} from 'node:timers/promises';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {chromium} from 'playwright';
import {fixture} from './supabase-fixture.mjs';

const backend=await fixture();
const requests=[];
const fake=httpServer(async(req,res)=>{
  const chunks=[];for await(const c of req)chunks.push(c);
  const body=JSON.parse(Buffer.concat(chunks));requests.push(body);
  if(body.messages[0].content.startsWith('Write a short call-summary card')){
    const input=JSON.parse(body.messages[1].content);
    const card={title:'Garden planning call',bullets:['Review the garden on Tuesday.','Order garden timber.'],nextStepSourceIds:[input.exchanges[1].id]};
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.end(`data: ${JSON.stringify({choices:[{delta:{content:JSON.stringify(card)},finish_reason:'stop'}]})}\n\ndata: [DONE]\n\n`);return;
  }
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  const text=body.messages.at(-1).content.includes('<quoted_message')
    ?'[[MOOD:playful]][[REACT:🔥]]\nThat garden idea is a keeper.'
    :'[[MOOD:copilot]]\nLet’s review the garden plan tomorrow.';
  res.end(`data: ${JSON.stringify({choices:[{delta:{content:text}}]})}\n\ndata: [DONE]\n\n`);
});
await new Promise(r=>fake.listen(0,'127.0.0.1',r));
const port=await new Promise(r=>{const s=createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>r(p));});});
const origin=`http://localhost:${port}`;
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(path|systemroot|windir|localappdata|userprofile|home|tmp|temp|tmpdir)$/i.test(k)));
const scratch=process.env.LOCALAPPDATA?join(process.env.LOCALAPPDATA,'hermes','cache','scratch'):process.cwd();
const uploads=await mkdtemp(join(scratch,'zilli-voice-uploads-'));
const searchFixture=join(uploads,'search-fixture.mjs');
await writeFile(searchFixture,`const real=globalThis.fetch;
globalThis.fetch=(resource,init)=>{
  const url=new URL(typeof resource==='string'||resource instanceof URL?resource:resource.url);
  if(url.hostname==='generativelanguage.googleapis.com') {
    const body=JSON.parse(init.body);
    if (!body.tools) return Promise.resolve(new Response(null,{status:400}));
    if(!body.tools?.[0]?.google_search || !body.systemInstruction?.parts?.[0]?.text?.startsWith('CAPABILITY OVERRIDE:'))
      throw new Error('Expected grounded setup');
    return Promise.resolve(Response.json({error:{code:429,status:'RESOURCE_EXHAUSTED'}},{status:429}));
  }
  return real(resource,init);
};`);
const childEnv={...env,
  MARED_LOCAL_MODE:'1',
  NEXT_PUBLIC_SUPABASE_URL:backend.url,NEXT_PUBLIC_SUPABASE_ANON_KEY:backend.apiKey,MARED_APP_URL:origin,
  MARED_LOCAL_ATTACHMENTS:'1',MARED_UPLOADS_DIR:uploads,
  SUPABASE_SERVICE_ROLE_KEY:backend.serviceKey,AI_PROVIDER:'openai_compatible',AI_MODEL:'voice-fixture',AI_BASE_URL:`http://127.0.0.1:${fake.address().port}/v1`,AI_API_KEY:'',MEMORY_AI_PROVIDER:'local',AI_GOOGLE_SEARCH:'on',
  AI_FALLBACK_ORDER:'groq,gemini', GEMINI_API_KEY:'search-fixture',GROQ_API_KEY:'',OPENROUTER_API_KEY:'',ELEVENLABS_API_KEY:'',SERPER_API_KEY:'',SEARCH_PROVIDER:'',
};
let browser,next,output='';
const launch=(args)=>{
  const child=spawn(process.execPath,['--import',pathToFileURL(searchFixture).href,'node_modules/next/dist/bin/next',...args],{env:childEnv,stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',x=>{output+=x;});child.stderr.on('data',x=>{output+=x;});
  return child;
};
const uuid=()=>crypto.randomUUID();
try{
  const build=launch(['build']);
  assert.equal(await new Promise((done,fail)=>{build.once('exit',done);build.once('error',fail);}),0,output);
  next=launch(['start','-H','127.0.0.1','-p',String(port)]);
  let ready=false;
  for(let i=0;i<100;i++){try{if(next.exitCode===null&&(await fetch(origin+'/login',{signal:AbortSignal.timeout(1500)})).ok){ready=true;break;}}catch{} await sleep(150);}
  assert.ok(ready,output);
  const unauthorized=await fetch(origin+'/api/voice/speak',{method:'POST',headers:{origin,'content-type':'application/json'},body:'{}'});
  assert.equal(unauthorized.status,401);
  browser=await chromium.launch({channel:process.env.MARED_BROWSER_CHANNEL||'chrome',headless:true});
  const context=await browser.newContext({viewport:{width:390,height:844},timezoneId:'Africa/Cairo'});
  const page=await context.newPage();page.setDefaultTimeout(10000);
  await backend.db.exec(`reset role;
  insert into public.user_profiles(user_id,nickname,user_gender,preferred_language,onboarding_completed) values(auth.uid(),'Voice QA','male','en',true);
  insert into public.companion_settings(user_id,companion_name,companion_gender,avatar_preset) values(auth.uid(),'Nour','female','nour_classic');
  insert into public.identity_profile(user_id,bio_summary) values(auth.uid(),'Working on a garden plan.');
  insert into public.messages(user_id,role,content) values(auth.uid(),'assistant','Earlier test fixture.'); set role authenticated;`);
  await page.goto(origin+'/login');
  await page.getByRole('button',{name:'التبديل إلى الإنجليزية',exact:true}).click();
  await page.locator('[name=email]').fill('mared@example.test');
  await page.locator('[name=password]').fill('synthetic-local-only');
  await page.locator('.auth-card form.fields button[type=submit]').click();
  await page.waitForURL(origin+'/');
  const calls=page.getByRole('button',{name:'Call',exact:true});
  await calls.first().waitFor();assert.equal(await calls.count(),2);
  await calls.first().click({timeout:20_000}).catch(async error=>{
    console.error({calls:backend.calls.slice(-20),body:(await page.locator('body').innerText()).slice(0,500)});throw error;
  });
  const dialog=page.getByRole('dialog');await dialog.waitFor();
  assert.match(await dialog.innerText(),/Nour/);
  await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
  const callId=uuid();
  const submit=async body=>{
    const res=await page.request.post(origin+'/api/chat',{headers:{origin},data:body});
    assert.equal(res.status(),200,await res.text());
    return (await res.text()).split('\n').filter(l=>l.startsWith('data: ')).map(l=>JSON.parse(l.slice(6)));
  };
  const payload={mode:'message',channel:'voice_call',callId,timezone:'Africa/Cairo',clientIsoTime:new Date().toISOString()};
  try {
    await backend.db.exec('reset role; alter function public.begin_voice_chat(uuid,text,uuid,uuid) rename to unavailable_voice_chat; set role authenticated;');
    const missing=await page.request.post(origin+'/api/chat',{headers:{origin},data:{...payload,content:'Synthetic setup probe.',messageId:uuid()}});
    assert.equal(missing.status(),503);
    assert.equal((await missing.json()).code,'voice_setup_required');
    assert.equal(requests.length,0,'missing migration must fail before the model');
  } finally {
    await backend.db.exec('reset role; alter function public.unavailable_voice_chat(uuid,text,uuid,uuid) rename to begin_voice_chat; set role authenticated;');
  }
  const messageIds=[uuid(),uuid()];
  const entries=[];
  for(const [i,content] of ['Let us review the garden on Tuesday.','Please remind me to order garden timber.'].entries()){
    const event=await submit({...payload,content,messageId:messageIds[i]});
    assert.equal(event.find(x=>x.type==='user')?.data.id,messageIds[i]);
    assert.equal(event.find(x=>x.type==='user')?.data.mood_tag,'voice_call');
    entries.push(event.find(x=>x.type==='done')?.data);
  }
  assert.ok(entries.every(x=>x?.content.includes('garden plan')));
  const spoken=requests.filter(x=>x.messages[0].content.includes('VOICE CALL MODE'));
  assert.ok(spoken.length>0&&spoken.every(turn=>turn.max_tokens===180));
  assert.equal(spoken.length,2);for(const x of spoken){assert.match(x.messages[0].content,/Working on a garden plan/);assert.match(x.messages[0].content,/Africa\/Cairo/);}
  const replay=await submit({...payload,content:'Let us review the garden on Tuesday.',messageId:messageIds[0]});
  assert.equal(replay.find(x=>x.type==='done')?.data.id,entries[0].id);
  const ids=[...messageIds,...entries.map(x=>x.id)];
  assert.equal((await backend.db.query('select count(*)::int n from public.messages where id=any($1::uuid[])',[ids])).rows[0].n,4);
  const summary=await page.request.post(origin+'/api/voice/summary',{headers:{origin},data:{callId,durationMs:84000}});
  assert.equal(summary.status(),200,await summary.text());
  const card=(await summary.json()).message;
  assert.equal(card.mood_tag,'call_summary');
  const attachment=await page.evaluate(async raw=>{
    const body=new FormData();for(const [key,value] of Object.entries(raw)) body.set(key,value);
    body.set('files',new File(['Garden blueprint label: North wall.'],'label.txt',{type:'text/plain'}));
    const res=await fetch('/api/chat',{method:'POST',body});return {status:res.status,text:await res.text()};
  },{mode:'message',messageId:uuid(),content:'Read the label in this file.'});
  if(attachment.status===200&&attachment.text.includes('event: done')) {
    const last=requests.findLast(x=>x.messages[0].content.includes('CURRENT ATTACHMENT TURN')).messages;
    assert.equal(last.length,2);
    assert.match(last[0].content,/CURRENT ATTACHMENT TURN/);
    assert.match(last[1].content,/North wall/);
    assert.doesNotMatch(JSON.stringify(last),/Earlier test fixture|order garden timber/);
  } else throw new Error(`Attachment flow missing: ${attachment.status} ${attachment.text}`);
  await page.reload();await page.getByText('Please remind me to order garden timber.',{exact:true}).waitFor();
  assert.equal(await page.locator(`article[data-message-id="${messageIds[1]}"]`).getByText('Voice call',{exact:true}).count(),1);
  const savedCard=page.locator(`article[data-message-id="${card.id}"]`);
  await savedCard.getByRole('heading',{name:'Garden planning call'}).waitFor();
  assert.equal(await savedCard.getByRole('listitem').count(),2);
  assert.equal(await savedCard.getByText('01:24').count(),1);

  const original=(await backend.db.query("select id from public.messages where content='Earlier test fixture.'")).rows[0].id;
  const react=()=>page.request.patch(`${origin}/api/messages/${entries[1].id}/reaction`,{headers:{origin},data:{reaction:'❤️'}});
  const liked=await react();
  assert.equal(liked.status(),200,await liked.text());
  assert.equal((await liked.json()).user_reaction,'❤️');
  const replyId=uuid();
  const quoted=await submit({mode:'message',messageId:replyId,replyToMessageId:original,content:'Great news: I finished the garden project. What did you mean here?'});
  assert.equal(quoted.find(x=>x.type==='user')?.data.reply_to_message_id,original);
  assert.equal(quoted.find(x=>x.type==='user')?.data.reply_to_preview,'Earlier test fixture.');
  assert.deepEqual(quoted.find(x=>x.type==='reaction')?.data,{id:replyId,companion_reaction:'🔥'});
  assert.equal(quoted.find(x=>x.type==='done')?.data.content,'That garden idea is a keeper.');
  assert.equal(quoted.filter(x=>x.type==='delta').map(x=>x.data.text).join(''),'That garden idea is a keeper.');
  const quoteRequest=requests.findLast(x=>x.messages.at(-1).content.includes('<quoted_message'));
  assert.match(quoteRequest.messages.at(-1).content,/<quoted_message sender="assistant">Earlier test fixture\.<\/quoted_message>/);
  assert.ok(quoteRequest.messages.some(x=>x.content.includes('[User reaction: ❤️]')));
  const removed=await react();
  assert.equal(removed.status(),200,await removed.text());
  assert.equal((await removed.json()).user_reaction,null);
  const rows=(await backend.db.query('select reply_to_message_id,reply_to_preview,companion_reaction from public.messages where id=$1',[replyId])).rows;
  assert.deepEqual(rows,[{reply_to_message_id:original,reply_to_preview:'Earlier test fixture.',companion_reaction:'🔥'}]);
  await page.reload();
  const quotedBubble=page.locator(`article[data-message-id="${replyId}"]`);
  await quotedBubble.getByText('Earlier test fixture.',{exact:true}).waitFor();
  await quotedBubble.getByText('🔥',{exact:true}).waitFor();
  const search='What is the gold price in Egypt today?';
  const composer=page.locator('#message');
  const send=page.getByRole('button',{name:'Send',exact:true});
  await composer.fill(search);await send.click();
  const quota=page.getByText(/Google Search reached its usage limit/);
  await quota.waitFor();
  await page.getByRole('button',{name:'Try again',exact:true}).click();
  await quota.waitFor();
  assert.equal((await backend.db.query('select id from public.messages where content=$1',[search])).rows.length,1);
  await composer.fill('Hello, how are you?');await send.click();
  await quota.waitFor({state:'hidden'});
  await page.getByText('Hello, how are you?',{exact:true}).waitFor();
  await page.waitForFunction(()=>document.querySelector('.stage')?.dataset.phase==='idle');
  assert.equal((await backend.db.query("select role from public.messages order by created_at desc,id desc limit 1")).rows[0].role,'assistant');
  console.log('PASS: built Zilli voice, quote, reactions, search quota UI, deduplicated Retry and a successful follow-up.');
}catch(error){console.error(output);throw error;}
finally{await browser?.close();next?.kill();fake.closeAllConnections();await new Promise(r=>fake.close(r));await backend.close();await rm(uploads,{recursive:true,force:true});}
