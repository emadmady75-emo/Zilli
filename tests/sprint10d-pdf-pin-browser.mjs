// Isolated browser regression: real React components, no Next build or live endpoints.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { chromium } from 'playwright';

const require=createRequire(import.meta.url);
const {webpack}=require('next/dist/compiled/webpack/webpack');
const root=process.cwd();
const scratch=process.env.TMPDIR||join(process.env.LOCALAPPDATA,'hermes','cache','scratch');
const dir=await mkdtemp(join(scratch,'zilli-10d-browser-'));
const origin='https://pin-fixture.invalid';
let browser;
try {
  await writeFile(join(dir,'transpile.cjs'), `const ts=require(${JSON.stringify(require.resolve('typescript'))}); module.exports=source=>ts.transpileModule(source,{compilerOptions:{jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText;`);
  await writeFile(join(dir,'harness.tsx'), `
    import {useState} from 'react';
    import {createRoot} from 'react-dom/client';
    import {PinAttachments,useVisualMemories,VisualMemoryNotice} from '@/components/visual-memories';
    import {SpaceBoard} from '@/components/space-board';
    const file={id:'20000000-0000-4000-8000-000000000003',name:'خطة الحديقة.pdf',mimeType:'application/pdf',size:256000,
      storagePath:'20000000-0000-4000-8000-000000000001/20000000-0000-4000-8000-000000000003.pdf'};
    const messageId='20000000-0000-4000-8000-000000000002';
    const pin={id:'20000000-0000-4000-8000-000000000004',message_id:messageId,attachment_id:file.id,kind:'pdf',
      title:file.name,summary:'ملف PDF مثبّت بالاسم فقط؛ لم يُحلَّل محتواه.',created_at:'2026-01-01T00:00:00Z'};
    const requests=[];
    // Deliberately ignore cancellation to exercise stale completions independently of fetch.
    window.fetch=(url,init)=>{
      if(!/^\\/api\\/spaces\\/(alpha|beta)\\/files$/.test(url))throw Error('Unexpected fixture URL: '+url);
      return new Promise(resolve=>requests.push({url,method:init?.method??'GET',signal:init?.signal,resolve}));
    };
    window.requests=requests;
    window.finish=(index,status)=>requests[index].resolve(Response.json(status===200?
      requests[index].method==='GET'?{files:[]}:{pin}:{code:'summary_unavailable'},{status}));
    function Harness(){
      const [open,setOpen]=useState(false),[space,setSpace]=useState('alpha');
      const memory=useVisualMemories({spaceId:space});
      return <><button onClick={()=>setOpen(!open)}>{open?'Chat':'Board'}</button>
        <button onClick={()=>{setOpen(false);setSpace(space==='alpha'?'beta':'alpha');}}>Switch Space</button>
        <section hidden={open}><PinAttachments messageId={messageId} items={[file]} language='ar' memory={memory}/><VisualMemoryNotice memory={memory} language='ar'/></section>
        <SpaceBoard language='ar' open={open} files={memory} board={{load:'loading'}}/></>;
    }
    createRoot(document.getElementById('root')).render(<Harness/>);
  `);
  const compiler=webpack({mode:'development',devtool:false,entry:join(dir,'harness.tsx'),output:{path:dir,filename:'bundle.js'},
    resolve:{alias:{'@':join(root,'src')},extensions:['.tsx','.ts','.js'],modules:[join(root,'node_modules')]},
    module:{rules:[{test:/\.tsx?$/,use:join(dir,'transpile.cjs')}]}});
  await new Promise((resolve,reject)=>compiler.run((error,stats)=>compiler.close(closeError=>{
    if(error||closeError||stats?.hasErrors())reject(error??closeError??new Error(stats.toString({all:false,errors:true})));else resolve();
  })));
  browser=await chromium.launch({channel:'chrome',...(process.env.CHROME_EXECUTABLE?{executablePath:process.env.CHROME_EXECUTABLE}:{})});
  const page=await browser.newPage();
  page.setDefaultTimeout(3000);
  const browserErrors=[];
  page.on('pageerror',error=>browserErrors.push(error.message));
  const bundle=await readFile(join(dir,'bundle.js'));
  await page.route('**/*',route=>{
    const url=route.request().url();
    if(url===`${origin}/`)return route.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html><html lang="ar" dir="rtl"><div id="root"></div><script src="/bundle.js"></script></html>'});
    if(url===`${origin}/bundle.js`)return route.fulfill({contentType:'text/javascript; charset=utf-8',body:bundle});
    return route.abort();
  });
  await page.goto(origin);
  const button=name=>page.getByRole('button',{name,exact:true});
  const pin=button('ثبّت في ملفات المشروع: خطة الحديقة.pdf');
  const pinned=button('مثبّت في ملفات المشروع: خطة الحديقة.pdf');
  const notice=page.getByRole('status').filter({hasText:'ما قدرناش نعمل ملخّص آمن للملف ده.'});
  const pending=async n=>page.waitForFunction(n=>window.requests.length===n,n);
  const finish=(index,status)=>page.evaluate(([index,status])=>window.finish(index,status),[index,status]);
  await pending(1);await finish(0,200);

  await pin.click();await pending(2);await finish(1,503);await notice.waitFor();
  await button('Board').click();await page.getByRole('region',{name:'لوحة المشروع'}).waitFor();
  assert.equal(await notice.count(),0,'a failed chat pin must not leave a stale notice on the board');
  await button('Chat').click();
  await pin.click();await pending(3);
  await button('Board').click();await finish(2,503);
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(await notice.count(),0,'a delayed error must not repopulate the board');
  await button('Chat').click();
  await pin.click();await pending(4);await finish(3,503);await notice.waitFor();
  await pin.click();await pending(5);assert.equal(await notice.count(),0,'retry clears the previous error immediately');
  await button('Switch Space').click();await pending(6);
  assert.equal(await page.evaluate(()=>window.requests[4].signal.aborted),true);
  assert.equal(await pin.isDisabled(),true,'new scope must wait for its own file list');
  await finish(4,200);await finish(5,200);
  await pin.click();await pending(7);await finish(6,503);await notice.waitFor();
  await pin.click();await pending(8);
  await button('Board').click();await finish(7,200);
  await page.getByText('ملف PDF مثبّت بالاسم فقط؛ لم يُحلَّل محتواه.',{exact:true}).waitFor();
  assert.equal(await notice.count(),0);
  await button('Chat').click();await pinned.waitFor();
  assert.deepEqual(browserErrors,[]);
  console.log('PASS: Arabic PDF pin retry, tab clearance, Space switch, stale response, and fallback card');
} finally {
  await browser?.close();
  await rm(dir,{recursive:true,force:true});
}
