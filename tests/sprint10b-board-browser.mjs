import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export async function checkProjectBoard({page,lang,origin,selected,name,backend,composer,send}) {
  const ar=lang==='ar';
  const labels=ar?{board:'لوحة المشروع',chat:'المحادثة',title:'عنوان المهمة',due:'تاريخ الاستحقاق (اختياري)',remove:'احذف المهمة',files:'ملفات المشروع',unavailable:'ملفات المشروع مش متاحة حاليًا.'}
    :{board:'Project Board',chat:'Chat',title:'Task title',due:'Due date (optional)',remove:'Delete task',files:'Project files',unavailable:'Project files are currently unavailable.'};
  const board=page.getByRole('region',{name:labels.board,exact:true});
  const toggle=page.getByRole('button',{name:labels.board,exact:true});
  const badge=toggle.locator('[data-open-tasks]');
  const taskName=ar?'مراجعة عرض السعر':'Review the project quote';
  const checkbox=title=>board.getByRole('checkbox',{name:title,exact:true});
  const log=page.getByRole('log');
  const open=async()=>{await toggle.click();await board.waitFor();};
  const waitCount=async value=>{await badge.filter({hasText:new RegExp(`^${value}$`)}).waitFor();};
  const tasksPath=`/api/spaces/${selected}/tasks`;
  const readTasks=async()=>{
    const response=await page.request.get(`${origin}${tasksPath}`);
    assert.equal(response.status(),200,await response.text());
    return response.json();
  };
  await composer.fill('Draft stays in chat');
  const footer=page.locator('footer.compose');
  const before=await footer.boundingBox();
  const unavailable=page.waitForResponse(response=>new URL(response.url()).pathname===`/api/spaces/${selected}/files`);
  await open();
  const fileResponse=await unavailable;
  assert.equal(fileResponse.status(),503);
  assert.deepEqual(await fileResponse.json(),{code:'space_files_unavailable'});
  await footer.waitFor({state:'hidden'});
  if(ar){
    const geometry=await board.evaluate(panel=>{
      const {left,right,bottom}=panel.getBoundingClientRect();
      const header=document.querySelector('.workspace-frame > .header').getBoundingClientRect();
      const controls=[...document.querySelectorAll('.workspace-frame > .header button')].filter(button=>button.getClientRects().length).map(button=>button.getBoundingClientRect().top);
      return {left,right,bottom,headerHeight:header.height,controls,root:[document.documentElement.scrollWidth,document.documentElement.scrollHeight],scroll:[window.scrollX,window.scrollY]};
    });
    assert.ok(geometry.left>=0&&geometry.right<=390&&geometry.bottom<=844,JSON.stringify(geometry));
    assert.ok(geometry.headerHeight<=53&&geometry.controls.length===3&&geometry.controls.every(top=>Math.abs(top-geometry.controls[0])<=2),JSON.stringify(geometry));
    assert.deepEqual(geometry.root,[390,844]);
    assert.deepEqual(geometry.scroll,[0,0]);
  }
  await board.getByRole('heading',{name:labels.files,exact:true}).waitFor();
  await board.getByText(labels.unavailable,{exact:true}).waitFor();
  await page.getByRole('button',{name:labels.chat,exact:true}).click();
  await footer.waitFor();
  assert.equal(await composer.inputValue(),'Draft stays in chat');
  assert.deepEqual(await footer.boundingBox(),before);
  await composer.fill('');
  await open();
  await board.getByLabel(labels.title,{exact:true}).fill(taskName);
  await board.getByLabel(labels.due,{exact:true}).fill('2027-01-20');
  if(ar)assert.equal(await board.evaluate(el=>el.scrollWidth-el.clientWidth),0,'the task form fits the mobile scrollport');
  await board.getByLabel(labels.title,{exact:true}).press('Enter');
  await checkbox(taskName).waitFor();
  await waitCount(1);
  assert.equal((await readTasks()).tasks.find(task=>task.title===taskName)?.due_date,'2027-01-20');
  await page.reload();
  await open();
  await checkbox(taskName).waitFor();
  assert.equal(await checkbox(taskName).isChecked(),false);
  await checkbox(taskName).click();
  await waitCount(0);
  await board.getByText('1 / 1',{exact:true}).waitFor();
  await page.reload();
  await open();
  await checkbox(taskName).waitFor();
  assert.equal(await checkbox(taskName).isChecked(),true);
  await checkbox(taskName).click();
  await waitCount(1);
  await board.getByRole('button',{name:`${labels.remove}: ${taskName}`,exact:true}).click();
  await checkbox(taskName).waitFor({state:'detached'});
  await page.reload();
  await open();
  await waitCount(0);
  assert.equal(await checkbox(taskName).count(),0);
  assert.deepEqual(await readTasks(),{tasks:[],todoCount:0,doneCount:0});
  await page.getByRole('button',{name:labels.chat,exact:true}).click();
  console.log(`PASS: ${lang} project board: safe file fallback and task add/toggle/delete persisted across reload`);

  if(ar)return;
  await composer.fill('Add a task: review the scope');
  await page.getByRole('button',{name:send,exact:true}).click();
  await log.getByText('Synthetic task confirmed',{exact:true}).waitFor();
  await log.locator('.space-action-receipt').filter({hasText:`Added to ${name}: review the scope`}).waitFor();
  await waitCount(1);
  assert.equal((await readTasks()).tasks[0].title,'review the scope');
  await open();
  await board.getByRole('button',{name:`${labels.remove}: review the scope`,exact:true}).click();
  await waitCount(0);
  await page.getByRole('button',{name:labels.chat,exact:true}).click();
  console.log('PASS: Chromium → chat API → model tool request → scoped task saved → receipt and refreshed badge');

  // Inject only the stream transport to force a duplicate and model reset. The board GET and database are real.
  const taskId=randomUUID(), title='Send the project recap';
  for(const status of ['created','completed']){
    await page.route('**/api/chat',async route=>{
      const {content,messageId}=route.request().postDataJSON();
      const {rows:[task]}=status==='created'
        ?await backend.db.query('insert into public.space_tasks(id,space_id,title) values($1,$2,$3) returning *',[taskId,selected,title])
        :await backend.db.query("update public.space_tasks set status='done' where id=$1 returning *",[taskId]);
      const at=new Date().toISOString();
      const action={type:'space_action',data:{status,space:{id:selected,title:name},task}};
      const events=[{type:'user',data:{id:messageId,role:'user',content,created_at:at}},action,
        {type:'reset',data:{}},action,{type:'done',data:{id:randomUUID(),role:'assistant',content:`Synthetic ${status} tool reply`,created_at:at}}];
      await route.fulfill({contentType:'text/event-stream',body:events.map(event=>`data: ${JSON.stringify(event)}\n\n`).join('')});
    },{times:1});
    await composer.fill(`Synthetic tool request: ${status}`);
    await page.getByRole('button',{name:send,exact:true}).click();
    await log.getByText(`Synthetic ${status} tool reply`,{exact:true}).waitFor();
    const receipt=log.locator('.space-action-receipt').filter({hasText:`${status==='created'?'Added to':'Completed in'} ${name}: ${title}`});
    await receipt.waitFor();
    assert.equal(await receipt.count(),1);
    await waitCount(status==='created'?1:0);
    await open();
    assert.equal(await checkbox(title).isChecked(),status==='completed');
    await page.getByRole('button',{name:labels.chat,exact:true}).click();
  }
  console.log('PASS: duplicate tool receipts survive model reset once per task and status; board refreshes from storage');
}
