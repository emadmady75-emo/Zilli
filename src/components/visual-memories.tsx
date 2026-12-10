'use client';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, Pin } from 'lucide-react';
import { visualMime, type VisualMemoryCard } from '@/lib/memory/visual';
import type { Attachment } from '@/lib/attachments/types';
import { MessageAttachments } from './chat-attachments';

type Language='ar'|'en';
type MemoryScope='main'|{spaceId:string}|null;
type MemoryError='failed'|'unsafe'|'limit';
const copy={
  ar:{heading:'ذاكرة البصريات',empty:'لما تثبّت صورة أو PDF، ملخّصه هيظهر هنا.',pin:'ثبّت في الذاكرة',pinned:'مثبّت',busy:'لحظة…',remove:'فك التثبيت',failed:'ما قدرناش نحدّث الذاكرة البصرية. جرّب تاني.',retry:'جرّب تاني',limit:'الذاكرة البصرية فيها ١٠٠ عنصر. فك تثبيت عنصر الأول.',unsafe:'ما قدرناش نعمل ملخّص آمن للملف ده.',notice:'التثبيت يرسل الملف لـ Gemini ويحتفظ بملخّص للرجوع إليه، مش بكل تفاصيله.'},
  en:{heading:'Visual Memories',empty:'Pin an image or PDF to see its summary here.',pin:'Pin to Memory',pinned:'Pinned',busy:'Working…',remove:'Unpin',failed:'Couldn’t update visual memory. Try again.',retry:'Retry',limit:'Visual memory holds up to 100 items. Unpin one first.',unsafe:'A safe summary wasn’t available for this file.',notice:'Pinning sends the file to Gemini and saves a summary for later, not every detail.'},
};

const spaceCopy={
  ar:{pin:'ثبّت في ملفات المشروع',pinned:'مثبّت في ملفات المشروع',failed:'مقدرناش نحدّث ملفات المشروع. جرّب تاني.',limit:'المشروع فيه ١٠٠ ملف متثبّت. فك تثبيت ملف الأول.'},
  en:{pin:'Pin to Project Files',pinned:'Pinned to Project Files',failed:'Couldn’t update Project Files. Try again.',limit:'Project Files holds up to 100 pins. Unpin one first.'},
};
const memoryCopy=(language:Language,scoped:boolean)=>scoped?{...copy[language],...spaceCopy[language]}:copy[language];

export function useVisualMemories(scope:MemoryScope='main') {
  const scoped=scope!==null&&scope!=='main';
  const endpoint=scope===null?null:scope==='main'?'/api/memory/pin':`/api/spaces/${scope.spaceId}/files`;
  const [pins,setPins]=useState<VisualMemoryCard[]>([]);
  const [busy,setBusy]=useState<string>();
  const [error,setError]=useState<MemoryError>();
  const [loaded,setLoaded]=useState(false);
  const operation=useRef<{controller?:AbortController}|null>(null);
  const viewVersion=useRef(0);
  const cancel=useCallback(()=>{
    const current=operation.current;
    operation.current=null;
    current?.controller?.abort();
  },[]);
  const refresh=useCallback(async()=>{
    if (!endpoint||operation.current) return;
    // Invalidate this read on lock/remount without aborting React's dev fetch instrumentation.
    const read={};operation.current=read;setError(undefined);
    try {
      const r=await fetch(endpoint,{cache:'no-store'});
      if(!r.ok) throw Error();
      const data=await r.json() as {pins?:VisualMemoryCard[];files?:VisualMemoryCard[]};
      const cards=scoped?data.files:data.pins;
      if(!Array.isArray(cards)) throw Error();
      if(operation.current===read) {setPins(cards);setLoaded(true);}
    } catch {if(operation.current===read)setError('failed');}
    finally {if(operation.current===read)operation.current=null;}
  },[endpoint,scoped]);
  useLayoutEffect(()=>{
    setPins([]);setBusy(undefined);setError(undefined);setLoaded(false);
    return cancel;
  },[endpoint,cancel]);
  useEffect(()=>{void refresh();},[refresh]);
  // Keep a same-Space save alive across tabs, but do not surface an error in a tab that didn't initiate it.
  const changeView=useCallback(()=>{
    viewVersion.current++;
    setError(undefined);
    if(!loaded&&!operation.current?.controller){
      cancel();
      void refresh();
    }
  },[loaded,refresh,cancel]);
  const mutate=useCallback(async(input:{messageId:string;file:Attachment}|{pin:VisualMemoryCard})=>{
    if(!endpoint||operation.current)return;
    const controller=new AbortController(), mutation={controller};operation.current=mutation;
    const version=viewVersion.current;
    const current=()=>operation.current===mutation&&!controller.signal.aborted;
    const showError=(code:MemoryError)=>{if(current()&&viewVersion.current===version)setError(code);};
    const file='file' in input?input.file:null;
    setBusy('pin' in input?input.pin.attachment_id:input.file.id);setError(undefined);
    try {
      if('pin' in input){
        const id=input.pin.id;
        const r=await fetch(scoped?endpoint:`${endpoint}/${id}`,{method:'DELETE',signal:controller.signal,
          ...(scoped?{headers:{'Content-Type':'application/json'},body:JSON.stringify({id})}:{})});
        if(!r.ok&&r.status!==404)throw Error();
        if(!current())return;
        setPins(list=>list.filter(pin=>pin.id!==id));
      }else{
        const r=await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({messageId:input.messageId,attachmentId:input.file.id}),signal:controller.signal});
        const data=await r.json().catch(()=>null);
        if(!current())return;
        if(!r.ok) {showError(data?.code==='limit'?'limit':data?.code==='unsafe_source'||data?.code==='summary_unavailable'?'unsafe':'failed');return;}
        const saved=data?.pin as VisualMemoryCard|undefined;
        if(!saved||saved.message_id!==input.messageId||saved.attachment_id!==input.file.id||!file)throw Error();
        setPins(list=>[{...saved,attachment:file},...list.filter(pin=>pin.id!==saved.id)]);
      }
      setError(undefined);
    }catch{showError('failed');}
    finally{if(operation.current===mutation){operation.current=null;setBusy(undefined);}}
  },[endpoint,scoped]);
  const clear=useCallback(()=>{cancel();setPins([]);setBusy(undefined);setError(undefined);},[cancel]);
  return {pins,busy,error,loaded,refresh,mutate,clear,changeView,scoped};
}
export type VisualMemories=ReturnType<typeof useVisualMemories>;

export function PinAttachments({messageId,items,language,memory}:{messageId:string;items?:Attachment[];language:Language;memory:VisualMemories}) {
  const text=memoryCopy(language,memory.scoped);
  const files=items?.filter(f=>visualMime(f.mimeType));
  if(!files?.length)return null;
  return <div className="actions visual-pin-actions">{files.map(file=>{
    const pinned=memory.pins.some(p=>p.message_id===messageId&&p.attachment_id===file.id);
    return <button type="button" className="text-button" key={file.id} disabled={pinned||!!memory.busy||!memory.loaded} title={pinned?file.name:text.notice}
      aria-label={`${pinned?text.pinned:text.pin}: ${file.name}`} onClick={()=>void memory.mutate({messageId,file})}>
      {pinned?<Check size={13} aria-hidden="true"/>:<Pin size={13} aria-hidden="true"/>} {pinned?text.pinned:memory.busy===file.id?text.busy:text.pin}
      {files.length>1&&<> · <bdi>{file.name}</bdi></>}
    </button>;
  })}</div>;
}

export function VisualMemoryNotice({memory,language}:{memory:VisualMemories;language:Language}) {
  const text=memoryCopy(language,memory.scoped);
  if(!memory.error)return null;
  return <p role="status" className="hint">{text[memory.error]} {!memory.loaded&&<button type="button" className="text-button" onClick={()=>void memory.refresh()}>{text.retry}</button>}</p>;
}

export function VisualMemorySection({memory,language}:{memory:VisualMemories;language:Language}) {
  const text=copy[language];
  return <section><h3>{text.heading}</h3><p className="hint">{text.notice}</p>
    {memory.loaded&&!memory.pins.length&&<p className="hint">{text.empty}</p>}
    {memory.pins.map(pin=><div className="visual-memory-card" key={pin.id}>
      <strong dir="auto">{pin.title}</strong><p dir="auto">{pin.summary}</p>
      {pin.attachment&&<MessageAttachments items={[pin.attachment]} language={language}/>}
      <button type="button" className="text-button" disabled={!!memory.busy} onClick={()=>void memory.mutate({pin})}>{memory.busy===pin.attachment_id?text.busy:text.remove}</button>
    </div>)}
    <VisualMemoryNotice memory={memory} language={language}/>
  </section>;
}
