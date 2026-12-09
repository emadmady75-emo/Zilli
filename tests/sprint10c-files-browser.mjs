import assert from 'node:assert/strict';

const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/FsUAAAAASUVORK5CYII=';
const documents={
  en:{name:'garden-plan.png',mimeType:'image/png',buffer:Buffer.from(png,'base64')},
  ar:{name:'garden-diagram.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.4\n% Synthetic garden drawing\n%%EOF\n')},
};
export const syntheticDescription={
  en:{title:'Garden layout',summary:'A small path divides two planted beds.'},
  ar:{title:'رسم الحديقة',summary:'ممر صغير بيفصل بين حوضين زرع.'},
};

export async function checkProjectFiles({page,lang,origin,selected,composer,send,geminiCalls}) {
  const ar=lang==='ar', file=documents[lang], description=syntheticDescription[lang];
  const labels=ar?{board:'لوحة المشروع',chat:'المحادثة',heading:'ملفات المشروع',empty:'لسه مفيش ملفات متثبّتة في المشروع.',pin:'ثبّت في ملفات المشروع',pinned:'مثبّت في ملفات المشروع',remove:'فك تثبيت الملف',zoom:'تكبير الصورة',close:'إغلاق الصورة'}
    :{board:'Project Board',chat:'Chat',heading:'Project files',empty:'No pinned project files yet.',pin:'Pin to Project Files',pinned:'Pinned to Project Files',remove:'Unpin file',zoom:'Enlarge image',close:'Close image'};
  const button=(name,scope=page)=>scope.getByRole('button',{name,exact:true});
  const board=page.getByRole('region',{name:labels.board,exact:true});
  const log=page.getByRole('log');
  const title=board.getByText(description.title,{exact:true});
  const endpoint=`${origin}/api/spaces/${selected}/files`;
  const open=async()=>{
    await button(labels.board).click();
    await board.getByRole('heading',{name:labels.heading,exact:true}).waitFor();
  };
  const chat=async()=>{await button(labels.chat).click();await composer.waitFor();};
  const get=async url=>{
    // This lives on the authenticated request context, not a renderer response
    // whose body can disappear across a Next router replacement or reload.
    const response=await page.request.get(url,{headers:{origin}});
    assert.equal(response.status(),200,await response.text());
    assert.match(response.headers()['cache-control'],/no-store/);
    return response.json();
  };
  const timeout=AbortSignal.timeout(10000);
  const anonymous=await fetch(endpoint,{signal:timeout});
  assert.equal(anonymous.status,401);
  assert.match(anonymous.headers.get('content-type'),/^application\/json/);
  assert.deepEqual(await anonymous.json(),{code:'unauthorized'});
  await open();
  await board.getByText(labels.empty,{exact:true}).waitFor();
  await chat();
  await page.locator('footer.compose input[type=file]').setInputFiles(file);
  await composer.fill('Here is the garden drawing');
  await button(send).click();
  const pin=button(`${labels.pin}: ${file.name}`,log);
  const pinned=button(`${labels.pinned}: ${file.name}`,log);
  await log.getByText('Synthetic vision reply',{exact:true}).waitFor();
  await pin.click();
  await pinned.waitFor();
  assert.equal(await pinned.isDisabled(),true);
  const summaries=geminiCalls.filter(call=>call.summary&&call.contents.at(-1).parts.some(part=>part.inlineData?.mimeType===file.mimeType));
  assert.equal(summaries.length,1);
  assert.deepEqual(summaries[0].contents.at(-1).parts[1].inlineData,{mimeType:file.mimeType,data:file.buffer.toString('base64')});
  assert.equal(JSON.parse(summaries[0].contents.at(-1).parts[0].text).language,lang);
  await open();
  await title.waitFor();
  await board.getByText(description.summary,{exact:true}).waitFor();
  assert.deepEqual(await get(`${origin}/api/memory/pin`),{pins:[]});
  const {files}=await get(endpoint);
  assert.equal(files.length,1);
  assert.equal(files[0].title,description.title);
  assert.equal(files[0].attachment.name,file.name);
  const source=files[0].attachment.url;
  assert.match(source,/^\/api\/uploads\/[\da-f-]{36}\/[\da-f-]{36}\.(png|pdf)$/);
  if(ar){
    const download=board.getByRole('link',{name:new RegExp(file.name.replace('.','\\.'))});
    assert.equal(await download.getAttribute('href'),source);
    await download.scrollIntoViewIfNeeded();
    const geometry=await download.evaluate(el=>{
      const rect=el.getBoundingClientRect();
      const board=el.closest('.space-board');
      return {left:rect.left,right:rect.right,height:rect.height,width:board.clientWidth,scrollWidth:board.scrollWidth,root:[document.documentElement.scrollWidth,document.documentElement.scrollHeight]};
    });
    assert.ok(geometry.left>=0&&geometry.right<=390&&geometry.height>0&&geometry.width===geometry.scrollWidth,JSON.stringify(geometry));
    assert.deepEqual(geometry.root,[390,844]);
  }else{
    const zoom=button(`${labels.zoom}: ${file.name}`,board);
    assert.equal(await zoom.getByRole('img').getAttribute('src'),source);
    await zoom.click();
    const lightbox=page.getByRole('dialog',{name:file.name,exact:true});
    await lightbox.waitFor();
    await lightbox.getByRole('img').evaluate(async img=>{await img.decode();});
    await button(labels.close,lightbox).click();
  }
  const verifySource=async()=>{
    const attachment=await page.request.get(`${origin}${source}`);
    assert.equal(attachment.status(),200);
    assert.equal(attachment.headers()['content-type'],file.mimeType);
    assert.match(attachment.headers()['cache-control'],/no-store/);
    assert.deepEqual(await attachment.body(),file.buffer);
  };
  await verifySource();
  assert.equal((await fetch(`${origin}${source}`,{signal:AbortSignal.timeout(10000)})).status,401);
  await page.reload();
  await open();
  await title.waitFor();
  await button(`${labels.remove}: ${description.title}`,board).click();
  await board.getByText(labels.empty,{exact:true}).waitFor();
  assert.deepEqual(await get(endpoint),{files:[]});
  await verifySource();
  await chat();
  await pin.waitFor();
  await page.reload();
  await open();
  await board.getByText(labels.empty,{exact:true}).waitFor();
  await chat();
  console.log(`PASS: ${lang} scoped ${file.mimeType} pin, authorized preview, reload, unpin and source retention`);
}
