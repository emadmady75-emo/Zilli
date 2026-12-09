// Point MARED_SPACES_APP_DIR at a credential-free app directory with a parent-built .next.
// Optional --dev creates an independent scratch directory, without a build or repository .env files.
// Optional --files-only runs the scoped file flow without setting the service-role key.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { demoAccount, fixture } from './supabase-fixture.mjs';
import { checkProjectBoard } from './sprint10b-board-browser.mjs';
import { checkProjectFiles, syntheticDescription } from './sprint10c-files-browser.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const scratch=process.env.LOCALAPPDATA?join(process.env.LOCALAPPDATA,'hermes','cache','scratch'):process.env.TMPDIR;
const dev=process.argv.includes('--dev');
const filesOnly=process.argv.includes('--files-only');
const builtDir=process.env.MARED_SPACES_APP_DIR;
assert.ok(dev||builtDir,'Set MARED_SPACES_APP_DIR to the credential-free parent build directory or use --dev');
assert.ok(scratch,'Set TMPDIR to a writable scratch directory');
if(!dev){
  assert.ok(!(await readdir(builtDir)).some(name=>/^\.env(?:$|\.(?:local|production)(?:\.local)?$)/.test(name)), 'The built fixture must not contain production environment files');
  await readFile(join(builtDir,'.next','BUILD_ID'));
}
const backend = await fixture();
const modelCalls = [];
const geminiCalls = [];
let heldTurn;
const model = createServer(async (req, res) => {
  const parts = [];
  for await (const chunk of req) parts.push(chunk);
  const turn = JSON.parse(Buffer.concat(parts).toString());
  if(req.url.startsWith('/v1beta/models/')&&req.headers['x-goog-api-key']==='synthetic-spaces-gemini'){
    const summary=turn.systemInstruction.parts[0].text.startsWith('Describe only the explicitly pinned image or PDF');
    geminiCalls.push({...turn,summary});
    const lang=summary?JSON.parse(turn.contents.at(-1).parts[0].text).language:null;
    const text=summary?JSON.stringify(syntheticDescription[lang]):'[[MOOD:anchor]]\nSynthetic vision reply';
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end(`data: ${JSON.stringify({candidates:[{content:{parts:[{text}]},finishReason:'STOP'}]})}\n\n`);
    return;
  }
  if(req.url!=='/v1/chat/completions') {res.writeHead(404);res.end();return;}
  modelCalls.push(turn);
  const latest=turn.messages.at(-1).content;
  res.writeHead(200, {'content-type':'text/event-stream'});
  if(latest==='Add a task: review the scope'&&turn.tools?.some(item=>item.function.name==='create_space_task')){
    const calls=[{index:0,id:'fixture-task',type:'function',function:{name:'create_space_task',arguments:JSON.stringify({title:'review the scope'})}}];
    res.end(`data: ${JSON.stringify({choices:[{delta:{tool_calls:calls},finish_reason:'tool_calls'}]})}\n\ndata: [DONE]\n\n`);
    return;
  }
  const result=turn.messages.at(-1).role==='tool'?JSON.parse(latest):null;
  const text=result?.status==='created'?'Synthetic task confirmed':`Synthetic reply to ${latest}`;
  if(heldTurn?.content===latest){
    res.write(`data: ${JSON.stringify({choices:[{delta:{content:'[[MOOD:anchor]]\nScoped streaming preview.'}}]})}\n\n`);
    await heldTurn.release.promise;
  }
  res.end(`data: ${JSON.stringify({choices:[{delta:{content:`[[MOOD:anchor]]\n${text}`}}]})}\n\ndata: [DONE]\n\n`);
});
let server, browser, sandbox, output = '';
const listen = async socket => {
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  return socket.address().port;
};
const mainNote = 'Synthetic Main Room history';

try {
  await mkdir(scratch,{recursive:true});
  sandbox=await mkdtemp(join(scratch,'zilli-spaces-browser-'));
  const appDir=dev?sandbox:builtDir;
  const fonts=join(sandbox,'fonts.cjs'), networkGuard=join(sandbox,'loopback-only.cjs');

  if(dev){
    for(const entry of ['src','public','package.json','next.config.mjs','postcss.config.mjs','tsconfig.json'])
      await cp(join(root,entry),join(sandbox,entry),{recursive:true});
    const dependencies=join(root,'node_modules'),target=join(sandbox,'node_modules');
    if(process.platform==='win32'){
      // A cross-volume junction breaks webpack's path resolution on Windows.
      const copy=spawnSync('robocopy.exe',[dependencies,target,'/E','/MT:16','/R:0','/W:0','/XD','.cache','/NFL','/NDL','/NJH','/NJS','/NP'],{encoding:'utf8'});
      assert.ok(copy.status!==null&&copy.status<8,`Could not prepare isolated dependencies: ${copy.error??copy.status}`);
    }else await cp(dependencies,target,{recursive:true,filter:path=>!/[\\/]node_modules[\\/]\.cache(?:[\\/]|$)/.test(path)});
    const config=join(sandbox,'next.config.mjs');
    await writeFile(config,(await readFile(config,'utf8')).replace('export default {','export default { devIndicators: false,'));
    await writeFile(fonts,'module.exports = new Proxy({}, { get: (_, url) => `@font-face { font-family: "${new URL(url).searchParams.get("family").split(":")[0].replaceAll("+", " ")}"; src: local("Arial"); }` });');
  }
  await backend.db.exec("select public.complete_onboarding('QA','Workspace QA','male','mared_classic','#6366F1','en','dark',null)");
  await backend.db.query('insert into public.messages(role,content) values ($1,$2)', ['assistant', mainNote]);
  const modelPort = await listen(model);
  await writeFile(networkGuard,`const fetchReal=globalThis.fetch;globalThis.fetch=(input,init)=>{
    const url=new URL(typeof input==='string'||input instanceof URL?input:input.url);
    const headers=new Headers(init?.headers??(input instanceof Request?input.headers:undefined));
    if(url.origin==='https://generativelanguage.googleapis.com'&&/^\\/v1beta\\/models\\/[a-z0-9._-]+:streamGenerateContent$/.test(url.pathname)&&headers.get('x-goog-api-key')==='synthetic-spaces-gemini')
      return fetchReal(new URL(url.pathname+url.search,'http://127.0.0.1:${modelPort}'),{...init,redirect:'error'});
    return ['localhost','127.0.0.1','[::1]'].includes(url.hostname)?fetchReal(input,init):Promise.reject(new Error('Non-loopback request blocked in Spaces fixture'));
  };`);
  const probe = createServer();
  const port = await listen(probe);
  await new Promise(resolve => probe.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [join(appDir,'node_modules/next/dist/bin/next'),...(dev?['dev','--webpack']:['start']),'-H','127.0.0.1','-p',String(port)], {
    cwd:appDir,
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(path|systemroot|windir|localappdata|userprofile|home|tmp|temp|tmpdir)$/i.test(key))),
      NODE_OPTIONS:`--require "${networkGuard.replaceAll('\\','/')}"`, ...(dev?{NEXT_FONT_GOOGLE_MOCKED_RESPONSES:fonts}:{}),
      NEXT_TELEMETRY_DISABLED:'1', MARED_APP_URL:origin, NEXT_PUBLIC_SUPABASE_URL:backend.url,
      NEXT_PUBLIC_SUPABASE_ANON_KEY:backend.apiKey, ...(!filesOnly?{SUPABASE_SERVICE_ROLE_KEY:backend.serviceKey}:{}),
      MARED_LOCAL_ATTACHMENTS:'1', MARED_UPLOADS_DIR:join(sandbox,'uploads'),
      AI_PROVIDER:'openai_compatible', AI_MODEL:'spaces-fixture', AI_BASE_URL:`http://127.0.0.1:${modelPort}/v1`,
      AI_API_KEY:'', AI_FALLBACK_ORDER:'gemini,groq,openrouter', GEMINI_API_KEY:'synthetic-spaces-gemini', GROQ_API_KEY:'', OPENROUTER_API_KEY:'',
      MEMORY_AI_PROVIDER:'off', AI_GOOGLE_SEARCH:'off',
    },
    stdio:['ignore','pipe','pipe'],
  });
  server.stdout.on('data', chunk=>output+=chunk);
  server.stderr.on('data', chunk=>output+=chunk);
  let ready = false;
  for (let attempt=0;attempt<50&&server.exitCode===null;attempt++) {
    if ((await fetch(`${origin}/login`,{signal:AbortSignal.timeout(dev?45000:3000)}).catch(()=>null))?.ok) {ready=true;break;}
    await sleep(200);
  }
  assert.ok(ready,`Isolated Next app did not serve login\n${output}`);
  browser = await chromium.launch({channel:process.env.MARED_BROWSER_CHANNEL||'chrome'});
  for (const layout of [
    {lang:'en', options:{viewport:{width:1440,height:900}}, spaces:'Spaces', main:'Main Room', create:'New Space', title:'Title', goal:'Goal (optional)', submit:'Create Space', back:'Back to Main Room', send:'Send', call:'Call', settings:'Settings'},
    {lang:'ar', options:{viewport:{width:390,height:844},isMobile:true,hasTouch:true}, spaces:'مساحات العمل', main:'الغرفة الرئيسية', create:'مساحة جديدة', title:'العنوان', goal:'الهدف (اختياري)', submit:'أنشئ المساحة', back:'العودة للغرفة الرئيسية', send:'إرسال', call:'مكالمة', settings:'الإعدادات'},
  ]) {
    await backend.db.query('update public.user_profiles set preferred_language=$1,preferred_theme=$2',[layout.lang,layout.lang==='ar'?'light':'dark']);
    const context = await browser.newContext({...layout.options,reducedMotion:'reduce',serviceWorkers:'block'});
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(dev?60000:9000);
      const errors = [];
      page.on('pageerror',error=>errors.push(error.message));
      await context.route('**/*',route=>route.request().url().startsWith(`${origin}/`)?route.continue():route.abort());
      await context.addCookies([{name:'mared_language',value:layout.lang,url:origin}]);
      const btn = (name, scope=page) => scope.getByRole('button',{name,exact:true});
      const exact = (text, scope=page) => scope.getByText(text,{exact:true});
      const header = page.locator('.workspace-frame > .header');
      const log = page.getByRole('log');
      const composer = page.locator('#message');
      await page.goto(`${origin}/login`);
      await page.locator('[name=email]').fill(demoAccount.email);
      await page.locator('[name=password]').fill(demoAccount.password);
      await page.locator('.auth-card form').filter({has:page.locator('[name=email]')}).locator('button[type=submit]').click();
      await page.waitForURL(`${origin}/`,{waitUntil:'domcontentloaded'});
      await exact(mainNote,log).waitFor();
      assert.equal(await page.locator('html').getAttribute('dir'),layout.lang==='ar'?'rtl':'ltr');
      await btn(layout.spaces,header).click();
      const drawer = page.getByRole('dialog',{name:layout.spaces,exact:true});
      await drawer.waitFor();
      assert.equal(await btn(layout.main,drawer).getAttribute('aria-current'),'true');
      await btn(layout.create,drawer).click();
      const editor = page.getByRole('dialog',{name:layout.create,exact:true});
      const name = layout.lang==='ar'?'الخطة التجريبية':'Synthetic planning';
      const brief = layout.lang==='ar'?'هدف تجريبي واضح':'Synthetic project brief';
      const note = `Room-specific note: ${layout.lang}`;
      await editor.getByLabel(layout.title,{exact:true}).fill(name);
      await editor.getByLabel(layout.goal,{exact:true}).fill(brief);
      await btn(layout.lang==='ar'?'صاروخ':'Rocket',editor).click();
      await btn(layout.lang==='ar'?'زمردي':'Emerald',editor).click();
      await btn(layout.submit,editor).click();
      const strip = page.locator('.space-context');
      await exact(name,strip).waitFor();
      await exact(brief,strip).waitFor();
      assert.equal(await strip.getAttribute('data-space-color'),'emerald');
      assert.equal(await exact(mainNote,log).count(),0);
      const selected = new URL(page.url()).searchParams.get('space');
      assert.match(selected,/^[\da-f-]{36}$/);
      await page.getByRole('region',{name:'Workspace QA',exact:true}).waitFor();
      await log.getByRole('heading').waitFor();
      assert.equal(modelCalls.filter(call=>call.messages.at(-1).content.includes('first cafe conversation')).length,0,'a new Space does not auto-greet');
      if (layout.options.isMobile) {
        const geometry = await page.evaluate(()=>{
          const box = el => { const {left,right,top,bottom,height}=el.getBoundingClientRect();return {left,right,top,bottom,height}; };
          const header = document.querySelector('.workspace-frame > .header');
          const frame = document.documentElement;
          const controls = [...header.querySelectorAll('button')].filter(el=>el.getClientRects().length);
          return {header:box(header),brand:box(header.querySelector('.brand')),controls:controls.map(box),stage:box(document.querySelector('.stage')),compose:box(document.querySelector('footer.compose')),inputs:[...document.querySelectorAll('.compose form textarea,.compose form button')].map(box),width:frame.clientWidth,height:frame.clientHeight,scrollWidth:frame.scrollWidth,scrollHeight:frame.scrollHeight};
        });
        assert.equal(geometry.controls.length,3);
        assert.ok(geometry.header.height<=53 && geometry.stage.height<=50,JSON.stringify(geometry));
        for (const control of geometry.controls) assert.ok(Math.abs((control.top+control.bottom)-(geometry.brand.top+geometry.brand.bottom))<=2);
        assert.deepEqual([geometry.width,geometry.height,geometry.scrollWidth,geometry.scrollHeight],[390,844,390,844]);
        assert.ok(geometry.compose.bottom>=842&&geometry.compose.bottom<=844);
        for (const input of geometry.inputs) assert.ok(input.left>=0&&input.right<=390&&input.top>=geometry.compose.top&&input.bottom<=844&&input.height>=44);
      }
      if(!filesOnly)await checkProjectBoard({page,lang:layout.lang,origin,selected,name,backend,composer,send:layout.send});
      await checkProjectFiles({page,lang:layout.lang,origin,selected,composer,send:layout.send,geminiCalls});
      if(filesOnly){assert.deepEqual(errors,[]);continue;}
      await composer.fill(note);
      await btn(layout.send).click();
      await exact(note,log).waitFor();
      await exact(`Synthetic reply to ${note}`,log).waitFor({timeout:12000});
      assert.ok(modelCalls.at(-1).messages[0].content.includes('<active_space'));
      const drafts = 'do not carry this draft across rooms';
      await composer.fill(drafts);
      await btn(layout.back,strip).click();
      await exact(mainNote,log).waitFor();
      assert.equal(await composer.inputValue(),'');
      assert.equal(await exact(note,log).count(),0);
      await page.reload();
      await exact(mainNote,log).waitFor();
      assert.equal(await exact(note,log).count(),0);
      await btn(layout.spaces,header).click();
      await btn(name,drawer).click();
      await exact(note,log).waitFor();
      assert.equal(await exact(mainNote,log).count(),0);
      await page.reload();
      await exact(note,log).waitFor();
      assert.equal(new URL(page.url()).searchParams.get('space'),selected);
      assert.equal(await exact(mainNote,log).count(),0);
      assert.equal(await composer.inputValue(),'');
      assert.ok(await btn(layout.call,header).isVisible() && await btn(layout.settings,header).isVisible());
      await btn(layout.call,header).click();
      const callNotice=page.getByRole('dialog',{name:layout.lang==='ar'?'المكالمات في الغرفة الرئيسية':'Calls are in the Main Room',exact:true});
      await callNotice.waitFor();
      assert.equal(new URL(page.url()).searchParams.get('space'),selected);
      await btn(layout.back,callNotice).click();
      await exact(mainNote,log).waitFor();
      assert.equal(await exact(note,log).count(),0);
      if(layout.lang==='en') {
        const blocked=Promise.withResolvers(), completed=Promise.withResolvers();
        await page.route(url=>url.pathname==='/api/messages'&&url.searchParams.get('spaceId')===selected,async route=>{
          const response=await route.fetch();
          blocked.resolve();
          await completed.promise;
          await route.fulfill({response}).catch(()=>{});
        },{times:1});
        await btn(layout.spaces,header).click();
        await btn(name,drawer).click();
        await Promise.race([blocked.promise,sleep(12000,undefined,{ref:false}).then(()=>{throw new Error('The selected Space timeline was not requested');})]);
        await btn(layout.back,strip).click();
        await exact(mainNote,log).waitFor();
        completed.resolve();
        assert.equal(await exact(note,log).count(),0);
        await btn(layout.spaces,header).click();
        await btn(name,drawer).click();
        await exact(note,log).waitFor();

        const draft='Synthetic turn held across switch';
        heldTurn={content:draft,release:Promise.withResolvers()};
        try {
          await composer.fill(draft);
          await btn(layout.send).click();
          await page.locator('.live-reply').waitFor({timeout:14000});
          const failed=page.waitForEvent('requestfailed',{predicate:request=>new URL(request.url()).pathname==='/api/chat'});
          await btn(layout.back,strip).click();
          await failed;
          await exact(mainNote,log).waitFor();
          assert.equal(await exact(draft,log).count(),0);
          assert.equal(await page.locator('.live-reply').count(),0);
        } finally {heldTurn.release.resolve();}
        await btn(layout.spaces,header).click();
        await btn(`Space options: ${name}`,drawer).click();
        await btn('Edit Space',drawer).click();
        const edit=page.getByRole('dialog',{name:'Edit Space',exact:true});
        const renamed='Synthetic renamed planning';
        await edit.getByLabel('Title',{exact:true}).fill(renamed);
        await btn('Save changes',edit).click();
        await btn(renamed,drawer).waitFor();
        if(!await btn('Delete Space',drawer).isVisible())await btn(`Space options: ${renamed}`,drawer).click();
        await btn('Delete Space',drawer).click();
        const confirm=page.getByRole('dialog',{name:'Delete Space',exact:true});
        await btn('Cancel',confirm).click();
        assert.ok(await btn(renamed,drawer).isVisible());
        await btn('Delete Space',drawer).click();
        await btn('Delete Space',confirm).click();
        await btn(renamed,drawer).waitFor({state:'detached'});
        assert.equal((await backend.db.query('select id from public.spaces where id=$1',[selected])).rows.length,0);
        assert.equal((await backend.db.query('select id from public.messages where space_id=$1',[selected])).rows.length,0);
      } else {
        await btn(layout.spaces,header).click();
        await btn(`خيارات المساحة: ${name}`,drawer).click();
        await btn('أرشفة',drawer).click();
        const archiveResponse=page.waitForResponse(response=>response.request().method()==='PATCH'&&new URL(response.url()).pathname===`/api/spaces/${selected}`);
        await btn('أرشفة',page.getByRole('dialog',{name:'أرشفة',exact:true})).click();
        const archived=await archiveResponse;
        assert.equal(archived.status(),200);
        await btn(name,drawer).waitFor({state:'detached'});
        // The application role intentionally cannot see archived rows. Audit persistence locally.
        await backend.db.transaction(async tx=>{
          await tx.exec('set local role none');
          const row=(await tx.query('select is_archived from public.spaces where id=$1',[selected])).rows[0];
          assert.equal(row.is_archived,true);
          assert.ok((await tx.query('select id from public.messages where space_id=$1',[selected])).rows.length>0);
        });
      }
      assert.deepEqual(errors,[]);
      console.log(`PASS: ${layout.options.viewport.width}×${layout.options.viewport.height} ${layout.lang}: create, scoped send, switch and reload, Main-only call, layout, and ${layout.lang==='en'?'stale request/stream isolation, edit and confirmed delete':'archive without deleting history'}`);
    } finally { await context.close(); }
  }
} catch (error) {
  console.error(output);
  throw error;
} finally {
  await browser?.close();
  if (server && server.exitCode===null) {
    const exited=once(server,'exit');
    if (process.platform==='win32') spawnSync('taskkill',['/PID',String(server.pid),'/T','/F'],{stdio:'ignore'});
    else server.kill();
    await exited;
  }
  model.closeAllConnections();
  if (model.listening) await new Promise(resolve=>model.close(resolve));
  await backend.close();
  if(sandbox)await rm(sandbox,{recursive:true,force:true,maxRetries:5,retryDelay:200});
}
