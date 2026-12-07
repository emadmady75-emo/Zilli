import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';
import { demoAccount, fixture } from './supabase-fixture.mjs';

const backend=await fixture();
let server,browser,output='';
try {
  await backend.db.exec("select public.complete_onboarding('QA','Mared','male','mared_classic','#6366F1','en','dark',null)");
  await backend.db.exec(`insert into public.messages(id,role,content,created_at)
    select ('31000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'assistant','Synthetic message '||n,
      case when n<36 then '2026-05-18T20:59:59.123456Z'::timestamptz else '2026-05-18T21:00:00.123456Z'::timestamptz end
    from generate_series(1,76) g(n)`);
  const socket=createServer();socket.listen(0,'127.0.0.1');await once(socket,'listening');
  const port=socket.address().port;await new Promise(resolve=>socket.close(resolve));
  const origin=`http://localhost:${port}`;
  server=spawn(process.execPath,['node_modules/next/dist/bin/next','dev','-H','127.0.0.1','-p',String(port)],{
    env:{...process.env,MARED_LOCAL_MODE:'0',NEXT_TELEMETRY_DISABLED:'1',NEXT_PUBLIC_SUPABASE_URL:backend.url,NEXT_PUBLIC_SUPABASE_ANON_KEY:backend.apiKey,MARED_APP_URL:origin,AI_PROVIDER:'gemini',GEMINI_API_KEY:'',AI_API_KEY:'',GROQ_API_KEY:'',OPENROUTER_API_KEY:'',MEMORY_AI_PROVIDER:'local'},
    stdio:['ignore','pipe','pipe']
  });
  server.stdout.on('data',chunk=>output+=chunk);server.stderr.on('data',chunk=>output+=chunk);
  let live=false;
  for(let attempt=0;attempt<80&&server.exitCode===null;attempt++) {
    try {if((await fetch(`${origin}/login`,{signal:AbortSignal.timeout(5000)})).ok){live=true;break;}}catch{}
    await sleep(200);
  }
  assert.ok(live,output);
  browser=await chromium.launch({channel:process.env.MARED_BROWSER_CHANNEL||'chrome',headless:true});
  const page=await browser.newPage({viewport:{width:390,height:844},timezoneId:'Africa/Cairo',reducedMotion:'reduce'});
  page.setDefaultTimeout(12000);
  assert.equal((await page.request.get(`${origin}/api/messages`)).status(),401);
  await page.goto(`${origin}/login`);
  const button=(name,scope=page)=>scope.getByRole('button',{name,exact:true});
  await page.locator('[name=email]').fill(demoAccount.email);
  await page.locator('[name=password]').fill(demoAccount.password);
  await page.locator('.auth-card form.fields button[type=submit]').click();
  await page.waitForURL(`${origin}/`);
  const latest=await page.request.get(`${origin}/api/messages`);
  assert.equal(latest.status(),200);
  assert.equal(latest.headers()['cache-control'],'private, no-store');
  assert.equal((await latest.json()).messages.length,35);
  const rows=page.locator('.timeline article.message:not(.live-reply)');
  const dates=page.locator('.timeline .timeline-day time');
  const timeline=page.getByRole('log');
  const older=button('Load older messages');
  await page.getByText('Synthetic message 76',{exact:true}).waitFor();
  assert.equal(await rows.count(),35);
  assert.deepEqual(await dates.evaluateAll(nodes=>nodes.map(node=>node.dateTime)),['2026-05-19']);
  assert.equal(await dates.first().textContent(),'May 19, 2026');
  assert.ok(await timeline.evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop<2));

  // A failed load remains retryable without dropping or moving the current page.
  await page.route('**/api/messages?*',route=>route.fulfill({status:503,body:'{}'}),{times:1});
  await timeline.evaluate(el=>el.scrollTop=0);
  await older.click();
  await page.getByText('Couldn’t load older messages.',{exact:true}).waitFor();
  assert.equal(await rows.count(),35);
  const anchor=page.getByText('Synthetic message 42',{exact:true});
  await older.focus();
  const before=(await anchor.boundingBox()).y;
  await older.press('Enter');
  await page.getByText('Synthetic message 7',{exact:true}).waitFor({state:'attached'});
  assert.equal(await rows.count(),70);
  assert.ok(Math.abs((await anchor.boundingBox()).y-before)<=2,'prepend moved the visible anchor');
  assert.deepEqual(await dates.evaluateAll(nodes=>nodes.map(node=>node.dateTime)),['2026-05-18','2026-05-19']);

  await backend.db.exec(`insert into public.messages(id,role,content,created_at)
    select ('32000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'assistant',
      case when n=42 then 'Synthetic Pulse update' else 'Synthetic device message '||n end,'2026-05-18T21:00:01Z'::timestamptz
    from generate_series(1,42) g(n)`);
  await page.evaluate(()=>navigator.serviceWorker.dispatchEvent(new MessageEvent('message',{data:{type:'mared:pulse'}})));
  await page.getByText('Synthetic Pulse update',{exact:true}).waitFor({state:'attached'});
  assert.equal(await page.getByText('Synthetic device message 1',{exact:true}).count(),1);
  assert.equal(await rows.count(),70+42);
  assert.ok(Math.abs((await anchor.boundingBox()).y-before)<=2,'Pulse moved the reader away from history');
  assert.equal(new Set(await rows.locator('p').allTextContents()).size,70+42);
  await button('Switch to Arabic').click();
  assert.equal(await dates.last().textContent(),new Intl.DateTimeFormat('ar',{timeZone:'Africa/Cairo',dateStyle:'long'}).format(new Date('2026-05-18T21:00:00Z')));
  await button('التبديل إلى الإنجليزية').click();

  let intercepted,release,settled;
  const pending=new Promise(resolve=>intercepted=resolve);
  const blocked=new Promise(resolve=>release=resolve);
  const completed=new Promise(resolve=>settled=resolve);
  await page.route('**/api/messages?*',async route=>{
    const response=await route.fetch();intercepted(response);await blocked;
    try {await route.fulfill({response});} catch {/* The browser may have aborted the request. */}
    finally {settled();}
  },{times:1});
  await timeline.evaluate(el=>el.scrollTop=0);
  await older.click();
  const stale=await Promise.race([pending,sleep(12000,undefined,{ref:false}).then(()=>{throw new Error('Final older page was not requested');})]);
  assert.equal(stale.status(),200);
  assert.equal((await stale.json()).messages.length,6);
  await button('Settings').click();
  await button('Erase everything between us').click();
  await button('Erase everything between us',page.getByRole('dialog',{name:'Erase everything between us'})).click();
  await page.getByText('Your conversations and memory were erased.',{exact:true}).waitFor();
  release();await completed;
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(await rows.count(),0);
  assert.equal(await older.count(),0);
  assert.equal((await backend.db.query('select count(*)::int as count from public.messages')).rows[0].count,0);
  console.log('PASS: 35 latest rows, Cairo dividers, retry and viewport anchor, Pulse merge, and wipe during a delayed older request.');
} catch(error) {
  console.error(output);throw error;
} finally {
  await browser?.close();
  if (server&&server.exitCode===null) {
    if(process.platform==='win32') spawnSync('taskkill',['/PID',String(server.pid),'/T','/F'],{stdio:'ignore'});
    else server.kill('SIGTERM');
    if(server.exitCode===null) await once(server,'exit');
  }
  await backend.close();
}
