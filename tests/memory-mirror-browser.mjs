import assert from 'node:assert/strict';

// Call from the local synthetic browser harness while signed in, on a screen
// with the Memory Mirror action. Pass a fixture PIN only (never a real PIN).
export async function assertMemoryMirror(page,{open,pin=null,title,secret,language='en'}) {
  const ar=language==='ar';
  const dialog=page.getByRole('dialog',{name:ar?'مرآة الذاكرة':'Memory Mirror',exact:true});
  const button=name=>dialog.getByRole('button',{name,exact:true});
  const reveal=ar?'اظهر عناوين الخزنة':'Show vault titles';
  const opening=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/memory'&&r.request().method()==='GET');
  await open();
  await dialog.waitFor();
  const count=await opening;
  assert.equal(count.status(),200);
  assert.match(count.headers()['cache-control'],/private, no-store/);
  assert.equal((await count.json()).vault_count,1);
  const countBody=await count.text();
  assert.equal(countBody.includes(title)||countBody.includes(secret),false);
  await button(reveal).waitFor();
  assert.equal(await dialog.getByText(title,{exact:true}).count(),0);
  if(pin) await dialog.getByLabel(ar?'الرقم السري':'PIN',{exact:true}).fill(pin);
  const unlocking=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/memory/vault'&&r.request().method()==='POST');
  await button(reveal).click();
  const titles=await unlocking;
  assert.equal(titles.status(),200);
  assert.deepEqual(await titles.json(),{titles:[title]});
  assert.equal((await titles.text()).includes(secret),false);
  await dialog.getByText(title,{exact:true}).waitFor();
  await button(ar?'اخفِ عناوين الخزنة':'Hide vault titles').click();
  assert.equal(await dialog.getByText(title,{exact:true}).count(),0);
  assert.equal(await dialog.getAttribute('dir'),ar?'rtl':'ltr');
  assert.equal(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
}
