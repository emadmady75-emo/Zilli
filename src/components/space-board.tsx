import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Check, ClipboardList, FileText, Image, Plus, Trash2 } from 'lucide-react';
import type { VisualMemoryCard } from '@/lib/memory/visual';
import type { Language } from '@/lib/preferences';
import { parseSpaceId } from '@/lib/spaces/contracts';
import type { SpaceTask } from '@/lib/supabase/types';
import { MessageAttachments } from './chat-attachments';

export const boardCopy={
  en:{board:'Project Board',chat:'Chat',open:'Open tasks',tasks:'Checklist',files:'Project files',title:'Task title',addHint:'Add a new task…',due:'Due date (optional)',dueHint:'e.g. Friday',add:'Add task',remove:'Delete task',completed:'Tasks completed',empty:'No tasks yet. Add something to work on.',noFiles:'No pinned project files yet.',filesUnavailable:'Project files are currently unavailable.',
    loading:'Loading…',loadFailed:'Couldn’t load tasks.',saveFailed:'Couldn’t save the task change. Try again.',retry:'Try again',created:'Added to',checked:'Completed in'},
  ar:{board:'لوحة المشروع',chat:'المحادثة',open:'المهام المفتوحة',tasks:'المهام',files:'ملفات المشروع',title:'عنوان المهمة',addHint:'أضف مهمة جديدة…',due:'تاريخ الاستحقاق (اختياري)',dueHint:'مثلاً الجمعة',add:'أضف مهمة',remove:'احذف المهمة',completed:'المهام المكتملة',empty:'لسه مفيش مهام. ضيف أول حاجة حابب تشتغل عليها.',noFiles:'لسه مفيش ملفات متثبّتة في المشروع.',filesUnavailable:'ملفات المشروع مش متاحة حاليًا.',
    loading:'بنحمّل…',loadFailed:'مقدرناش نحمّل المهام.',saveFailed:'مقدرناش نحفظ تغيير المهمة. جرّب تاني.',retry:'جرّب تاني',created:'أضيفت لمساحة',checked:'اكتملت في مساحة'},
} as const;

type TaskPage={tasks:SpaceTask[];todoCount:number;doneCount:number};
type Change={method:'POST';fields:{title:string;due_date:string|null}}|{method:'PATCH';id:string;fields:{status:SpaceTask['status']}}|{method:'DELETE';id:string};
type LoadState='loading'|'ready'|'error';

/** The keyed Room owns this state. Late reads cannot overwrite a more recent refresh or write. */
export function useSpaceTasks(spaceId:string|null) {
  const url=spaceId?`/api/spaces/${spaceId}/tasks`:null;
  const [page,setPage]=useState<TaskPage>();
  const [load,setLoad]=useState<LoadState>('loading');
  const [pending,setPending]=useState(false);
  const [failed,setFailed]=useState(false);
  const readVersion=useRef(0), writing=useRef(false), mounted=useRef(false);
  useLayoutEffect(()=>{
    mounted.current=true;
    return ()=>{mounted.current=false;readVersion.current++;};
  },[]);

  const refresh=useCallback(async()=>{
    if(!url||!mounted.current)return;
    const version=++readVersion.current;
    setLoad('loading');
    try {
      const response=await fetch(url,{cache:'no-store'});
      if(!response.ok)throw new Error('Tasks unavailable');
      const result=await response.json() as TaskPage;
      if(version!==readVersion.current)return;
      setPage(result);setLoad('ready');
    } catch {
      if(version===readVersion.current)setLoad('error');
    }
  },[url]);
  useEffect(()=>{void refresh();},[refresh]);

  async function change(operation:Change) {
    if(!url||writing.current)return false;
    writing.current=true;setPending(true);setFailed(false);
    try {
      const {method}=operation;
      const response=await fetch(method==='POST'?url:`${url}/${operation.id}`,{
        method,...('fields' in operation?{headers:{'Content-Type':'application/json'},body:JSON.stringify(operation.fields)}:{}),
      });
      if(!response.ok)throw new Error('Task change failed');
      const task=method==='DELETE'?null:(await response.json() as {task:SpaceTask}).task;
      if(!mounted.current)return false;
      const id=task?.id??('id' in operation?operation.id:undefined);
      setPage(previous=>{
        if(!previous)return previous;
        const tasks=previous.tasks.filter(row=>row.id!==id);
        if(task)tasks.push(task);
        tasks.sort((a,b)=>Number(a.status==='done')-Number(b.status==='done')||Date.parse(b.created_at)-Date.parse(a.created_at)||b.id.localeCompare(a.id));
        const todoCount=tasks.filter(row=>row.status==='todo').length;
        return {tasks,todoCount,doneCount:tasks.length-todoCount};
      });
      void refresh();
      return true;
    } catch {
      if(mounted.current)setFailed(true);
      return false;
    } finally {
      writing.current=false;
      if(mounted.current)setPending(false);
    }
  }
  return {page,load,pending,failed,refresh,change};
}

export function SpaceBoard({spaceId,language,open,board}:{spaceId:string;language:Language;open:boolean;board:ReturnType<typeof useSpaceTasks>}) {
  const text=boardCopy[language], heading=useId();
  const [title,setTitle]=useState(''), [due,setDue]=useState('');
  const titleInput=useRef<HTMLInputElement>(null);
  const {page,load,pending,failed,refresh,change}=board;
  return <section id="space-project-board" hidden={!open} className="space-board" aria-labelledby={heading} tabIndex={0}>
    <h2 id={heading}><ClipboardList size={19} aria-hidden="true"/>{text.board}</h2>
    <section className="space-board-section">
      <header><h3>{text.tasks}</h3>{page&&<span className="space-board-progress" role="status"><span className="sr-only">{text.completed}: </span><bdi>{page.doneCount} / {page.doneCount+page.todoCount}</bdi></span>}</header>
      {load==='error'&&<div className="space-board-status" role="status"><p>{text.loadFailed}</p><button type="button" className="text-button" onClick={()=>void refresh()}>{text.retry}</button></div>}
      {!page&&load==='loading'&&<p className="hint" role="status">{text.loading}</p>}
      {page&&<>
        <form className="space-task-form" onSubmit={async event=>{
          event.preventDefault();
          if(!title.trim())return;
          const form=event.currentTarget;
          if(await change({method:'POST',fields:{title:title.trim(),due_date:due.trim()||null}})){
            setTitle('');setDue('');
            if(form.contains(document.activeElement)||document.activeElement===document.body)titleInput.current?.focus({preventScroll:true});
          }
        }}>
          <input ref={titleInput} name="title" aria-label={text.title} placeholder={text.addHint} dir="auto" required maxLength={400} value={title} readOnly={pending} onChange={event=>setTitle(event.target.value)}/>
          <input name="due_date" aria-label={text.due} placeholder={text.dueHint} title={text.due} dir="auto" maxLength={64} value={due} readOnly={pending} onChange={event=>setDue(event.target.value)}/>
          <button className="icon" type="submit" aria-label={text.add} title={text.add} disabled={pending||!title.trim()}><Plus size={18} aria-hidden="true"/></button>
        </form>
        {page.tasks.length===0?<p className="hint">{text.empty}</p>:<ul className="space-task-list">{page.tasks.map(task=><li key={task.id} className="space-task" data-done={task.status==='done'}>
          <label><input type="checkbox" aria-label={task.title} checked={task.status==='done'} aria-disabled={pending||undefined} onChange={event=>void change({method:'PATCH',id:task.id,fields:{status:event.target.checked?'done':'todo'}})}/>
            <span><bdi className="space-task-title">{task.title}</bdi>{task.due_date&&<bdi className="space-task-due" title={text.due}>{task.due_date}</bdi>}</span>
          </label>
          <button className="icon space-task-delete" type="button" aria-label={`${text.remove}: ${task.title}`} title={text.remove} disabled={pending} onClick={()=>void change({method:'DELETE',id:task.id})}><Trash2 size={16} aria-hidden="true"/></button>
        </li>)}</ul>}
        {failed&&<p className="hint" role="status">{text.saveFailed}</p>}
      </>}
    </section>
    <ProjectFiles spaceId={spaceId} language={language} open={open}/>
  </section>;
}

function ProjectFiles({spaceId,language,open}:{spaceId:string;language:Language;open:boolean}) {
  const text=boardCopy[language];
  const [result,setResult]=useState<VisualMemoryCard[]|'unavailable'|'error'>();

  useEffect(()=>{
    if(!open||result!==undefined)return;
    let current=true;
    void fetch(`/api/spaces/${spaceId}/files`,{cache:'no-store'}).then(async response=>{
      if(response.status===503||response.status===404)return 'unavailable' as const;
      if(!response.ok)throw new Error('Project files could not be loaded');
      const {files}=await response.json() as {files:VisualMemoryCard[]};
      if(!Array.isArray(files))throw new Error('Unexpected project files response');
      return files;
    }).then(value=>{if(current)setResult(value);}).catch(()=>{if(current)setResult('error');});
    return ()=>{current=false;};
  },[open,result,spaceId]);
  const date=new Intl.DateTimeFormat(language==='ar'?'ar-EG':'en',{dateStyle:'medium'});
  return <section className="space-board-section">
    <header><h3>{text.files}</h3></header>
    {result===undefined?<p className="hint" role="status">{text.loading}</p>:result==='unavailable'?<p className="hint" role="status">{text.filesUnavailable}</p>:result==='error'?<div className="space-board-status" role="status"><p>{text.filesUnavailable}</p><button className="text-button" type="button" onClick={()=>setResult(undefined)}>{text.retry}</button></div>:!result.length?<p className="hint">{text.noFiles}</p>:<ul className="space-file-list">{result.map(file=>{
      const Icon=file.kind==='image'?Image:FileText;
      return <li key={file.id}><div className="space-file-copy"><Icon size={18} aria-hidden="true"/><div><strong dir="auto">{file.title}</strong><p dir="auto">{file.summary}</p>{Number.isFinite(Date.parse(file.created_at))&&<time dateTime={file.created_at}>{date.format(new Date(file.created_at))}</time>}</div></div>
        {file.attachment&&<MessageAttachments items={[file.attachment]} language={language}/>}</li>;
    })}</ul>}
  </section>;
}

export type SpaceAction={status:'created'|'completed';space:{id:string;title:string};task:{id:string;title:string}};
export function parseSpaceAction(value:unknown):SpaceAction|null {
  const action=value as Partial<SpaceAction>|null;
  if((action?.status!=='created'&&action?.status!=='completed')||!action.space||!action.task||!parseSpaceId(action.space.id)||!parseSpaceId(action.task.id)||typeof action.space.title!=='string'||typeof action.task.title!=='string')return null;
  return action as SpaceAction;
}

export function SpaceActionReceipt({action,language}:{action:SpaceAction;language:Language}) {
  const text=boardCopy[language];
  return <p className="space-action-receipt"><Check size={15} aria-hidden="true"/><span>{action.status==='created'?text.created:text.checked} <bdi>{action.space.title}</bdi>: <bdi>{action.task.title}</bdi></span></p>;
}
