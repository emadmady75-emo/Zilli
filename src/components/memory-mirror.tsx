'use client';

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Fingerprint, LockKeyhole, X } from 'lucide-react';
import { normalizeDigits } from '@/lib/preferences';
import type { LifePace, MemoryMirrorChange, MemoryMirrorView } from '@/app/api/memory/contract';
import { VisualMemorySection, type VisualMemories } from './visual-memories';
import { useLanguage } from './language-provider';
import styles from './memory-mirror.module.css';

const mirrorCopy = {
  en: {
    title:'Memory Mirror', intro:'Review what your companion remembers. Edit or remove anything that’s not right.',
    identity:'Identity', bio:'About you', emptyBio:'No summary yet.', lifePace:'Life pace', calm:'Calm', balanced:'Balanced', fast:'Fast',
    traits:'Traits', emptyTraits:'No traits remembered yet.', preferences:'Preferences', emptyPreferences:'No preferences remembered yet.',
    loops:'Open loops', emptyLoops:'No active follow-ups.', limitedLoops:'Showing up to 20 active follow-ups at a time.', resolve:'Mark resolved',
    vault:'Private vault', vaultCount:'Saved entries', vaultHint:'Only titles can be shown here. Vault contents stay hidden.',
    limitedTitles:'Showing the 20 most recent titles.', showTitles:'Show vault titles', hideTitles:'Hide vault titles',
    loading:'Loading your memory…', unavailable:'Your memory couldn’t be loaded.', invalid:'Check your entry and try again.',
    stale:'This memory changed while you were reviewing it. The latest version is shown.', duplicate:'That preference is already remembered.',
    edit:'Edit', remove:'Remove', removePrompt:'Remove this memory?', removeLoop:'Delete this follow-up?', confirmDelete:'Delete',
    preference:'Preference', trait:'Trait', pinRequired:'Enter your PIN to show vault titles.', vaultEmpty:'No titles to show.',
  },
  ar: {
    title:'مرآة الذاكرة', intro:'بصّ على اللي رفيقك فاكره عنك. عدّل أو امسح أي حاجة مش مظبوطة.',
    identity:'عنّك', bio:'نبذة عنك', emptyBio:'مفيش نبذة لسه.', lifePace:'وتيرة حياتك', calm:'هادية', balanced:'متوازنة', fast:'سريعة',
    traits:'الصفات', emptyTraits:'مفيش صفات محفوظة لسه.', preferences:'التفضيلات', emptyPreferences:'مفيش تفضيلات محفوظة لسه.',
    loops:'مواضيع للمتابعة', emptyLoops:'مفيش مواضيع مفتوحة للمتابعة.', limitedLoops:'بيظهر لحد ٢٠ موضوع متابعة في كل مرة.', resolve:'علّم كمكتمل',
    vault:'الخزنة الخاصة', vaultCount:'العناصر المحفوظة', vaultHint:'هنا ممكن تشوف العناوين بس. محتوى الخزنة بيفضل مخفي.',
    limitedTitles:'دي أحدث ٢٠ عنوان.', showTitles:'اظهر عناوين الخزنة', hideTitles:'اخفِ عناوين الخزنة',
    loading:'بنحمّل ذاكرتك…', unavailable:'ما قدرناش نحمّل الذاكرة.', invalid:'راجع اللي كتبته وجرّب تاني.',
    stale:'الذاكرة اتغيّرت وإنت بتراجعها. دلوقتي ظاهر أحدث إصدار.', duplicate:'التفضيل ده محفوظ بالفعل.',
    edit:'تعديل', remove:'إزالة', removePrompt:'تمسح المعلومة دي؟', removeLoop:'تمسح موضوع المتابعة ده؟', confirmDelete:'حذف',
    preference:'تفضيل', trait:'صفة', pinRequired:'اكتب رقمك السري عشان تشوف عناوين الخزنة.', vaultEmpty:'مفيش عناوين للعرض.',
  },
} as const;

type Notice = 'saved'|'failed'|'invalid'|'stale'|'duplicate';
type VaultNotice = 'pinRequired'|'pinWrong'|'pinBlocked'|'pinRule'|'failed';
type Selection = {id:string;mode:'edit'|'remove'};
type SharedCopy = ReturnType<typeof useLanguage>['copy'];
type MirrorCopy = (typeof mirrorCopy)[keyof typeof mirrorCopy];
const paces:LifePace[]=['calm','balanced','fast'];
const sendJson={'Content-Type':'application/json'};

async function readSnapshot(signal:AbortSignal):Promise<MemoryMirrorView> {
  const response=await fetch('/api/memory',{cache:'no-store',credentials:'same-origin',signal});
  if (!response.ok) throw new Error('memory_unavailable');
  return response.json();
}

function FactEditor({label,value,maxLength,busy,copy,onSave,onCancel}: {
  label:ReactNode;value:string;maxLength:number;busy:boolean;copy:SharedCopy;onSave:(value:string)=>void;onCancel:()=>void;
}) {
  const id=useId();
  const [draft,setDraft]=useState(value);
  const input={id,value:draft,dir:'auto' as const,required:true,disabled:busy,autoFocus:true,maxLength,
    onChange:(e:{target:{value:string}})=>setDraft(e.target.value)};
  return <form className={styles.form} onSubmit={event=>{event.preventDefault();if (draft.trim()) onSave(draft);}}>
    <label htmlFor={id}>{label}</label>
    {maxLength>120?<textarea {...input} rows={4}/>:<input {...input}/>}
    <div className="actions"><button className="primary" disabled={busy||!draft.trim()}>{copy.save}</button>
      <button className="secondary" type="button" disabled={busy} onClick={onCancel}>{copy.cancel}</button></div>
  </form>;
}

function PaceEditor({value,busy,copy,text,onSave}: {value:LifePace;busy:boolean;copy:SharedCopy;text:MirrorCopy;onSave:(value:LifePace)=>void}) {
  const [pace,setPace]=useState(value);
  return <form className={styles.pace} onSubmit={event=>{event.preventDefault();if(pace!==value) onSave(pace);}}>
    <label>{text.lifePace}<select value={pace} disabled={busy} onChange={e=>{const selection=paces.find(item=>item===e.target.value);if(selection) setPace(selection);}}>
      {paces.map(item=><option key={item} value={item}>{text[item]}</option>)}
    </select></label><button className="secondary" disabled={busy||pace===value}>{copy.save}</button>
  </form>;
}

export function MemoryMirror({companionName,hasPin,visualMemory,onClose}: {companionName:string;hasPin:boolean;visualMemory:VisualMemories;onClose:()=>void}) {
  const {language,copy}=useLanguage();
  const text=mirrorCopy[language];
  const id=useId();
  const dialog=useRef<HTMLDialogElement>(null);
  const operation=useRef<AbortController|null>(null);
  const [snapshot,setSnapshot]=useState<MemoryMirrorView|null>(null);
  const [readAttempt,setReadAttempt]=useState(0);
  const [loadFailed,setLoadFailed]=useState(false);
  const [busy,setBusy]=useState(false);
  const [selected,setSelected]=useState<Selection|null>(null);
  const [notice,setNotice]=useState<Notice|null>(null);
  const [vaultNotice,setVaultNotice]=useState<VaultNotice|null>(null);
  const [vaultTitles,setVaultTitles]=useState<string[]|null>(null);
  const [pinRequested,setPinRequested]=useState(false);
  const needsPin=hasPin||pinRequested;

  useEffect(()=>{
    const element=dialog.current;
    element?.showModal();
    return ()=>{operation.current?.abort();operation.current=null;element?.close();};
  },[]);
  useEffect(()=>{
    const controller=new AbortController();
    void readSnapshot(controller.signal).then(data=>{
      if (!controller.signal.aborted) setSnapshot(data);
    }).catch(()=>{if (!controller.signal.aborted) setLoadFailed(true);});
    return ()=>controller.abort();
  },[readAttempt]);

  function close() { operation.current?.abort();setVaultTitles(null);dialog.current?.close();onClose(); }
  async function perform(run:(signal:AbortSignal)=>Promise<void>) {
    if (operation.current) return;
    const controller=new AbortController();
    operation.current=controller;setBusy(true);
    try {await run(controller.signal);}
    finally {
      if (operation.current===controller) {operation.current=null;if(!controller.signal.aborted) setBusy(false);}
    }
  }
  function change(update:MemoryMirrorChange) {
    if (!snapshot) return;
    const revision=snapshot.revision;
    void perform(async signal=>{
      setNotice(null);
      try {
        const result=await fetch('/api/memory',{method:'PATCH',headers:sendJson,body:JSON.stringify({revision,change:update}),cache:'no-store',credentials:'same-origin',signal});
        const data=await result.json();
        if(signal.aborted) return;
        if (!result.ok && data.code!=='stale' && data.code!=='missing') {
          setNotice(data.code==='duplicate'?'duplicate':data.code==='invalid'?'invalid':'failed');return;
        }
        setSelected(null);
        const outcome=result.ok?'saved':'stale';
        try {
          const next=await readSnapshot(signal);
          if (!signal.aborted) {setSnapshot(next);setNotice(outcome);}
        } catch {if(!signal.aborted){setSnapshot(null);setVaultTitles(null);setLoadFailed(true);}}
      } catch {if(!signal.aborted) setNotice('failed');}
    });
  }
  function reveal(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form=event.currentTarget;
    const pin=needsPin?normalizeDigits(String(new FormData(form).get('pin')??'')):null;
    form.reset();
    if (pin!==null&&!/^[0-9]{4}$/.test(pin)) {setVaultNotice('pinRule');return;}
    void perform(async signal=>{
      setVaultNotice(null);
      try {
        const result=await fetch('/api/memory/vault',{method:'POST',headers:sendJson,body:JSON.stringify({pin}),cache:'no-store',credentials:'same-origin',signal});
        const data=await result.json();
        if (signal.aborted) return;
        if (result.ok) setVaultTitles(data.titles);
        else if (data.code==='pin_required') {setPinRequested(true);setVaultNotice('pinRequired');}
        else setVaultNotice(data.code==='pin_invalid'?'pinWrong':data.code==='pin_blocked'?'pinBlocked':'failed');
      } catch {if(!signal.aborted) setVaultNotice('failed');}
    });
  }

  function renderFact({key,caption,value,empty,maxLength,update}: {
    key:string;caption:ReactNode;value:string;empty?:string;maxLength:number;update:(next:string|null)=>MemoryMirrorChange;
  }) {
    const mode=selected?.id===key?selected.mode:null;
    return <div className={styles.fact} key={key}>
      {mode==='edit' ? <FactEditor label={caption} value={value} maxLength={maxLength} busy={busy} copy={copy} onSave={next=>change(update(next))} onCancel={()=>setSelected(null)}/> : <>
        <p className={styles.caption}>{caption}</p><p dir={value?'auto':undefined} className={value?styles.value:'hint'}>{value||empty}</p>
        {mode==='remove' ? <><p className="hint">{text.removePrompt}</p><div className="actions">
          <button className="danger" type="button" disabled={busy} onClick={()=>change(update(null))}>{text.confirmDelete}</button>
          <button className="secondary" type="button" disabled={busy} onClick={()=>setSelected(null)}>{copy.cancel}</button>
        </div></> : <div className="actions">
          <button className="text-button" type="button" disabled={busy} onClick={()=>{setNotice(null);setSelected({id:key,mode:'edit'});}}>{text.edit}</button>
          {(value!==''||key!=='bio')&&<button className="text-button" type="button" disabled={busy} onClick={()=>{setNotice(null);setSelected({id:key,mode:'remove'});}}>{text.remove}</button>}
        </div>}
      </>}
    </div>;
  }

  return <dialog ref={dialog} className={styles.dialog} aria-labelledby={`${id}-title`} aria-describedby={`${id}-intro`} dir={language==='ar'?'rtl':'ltr'} lang={language}
    onCancel={event=>{event.preventDefault();close();}}>
    <header className={styles.header}>
      <span className="brand-mark" aria-hidden="true"><Fingerprint size={21}/></span>
      <div><p className="hint">{text.title}</p><h2 id={`${id}-title`}>{language==='ar'?<>أنا في عيون <bdi>{companionName}</bdi></>:<>How <bdi>{companionName}</bdi> Sees Me</>}</h2></div>
      <button type="button" className="icon" aria-label={copy.close} onClick={close} autoFocus><X size={19} aria-hidden="true"/></button>
    </header>
    <div className={styles.body}>
      <p className="hint" id={`${id}-intro`}>{text.intro}</p>
      <VisualMemorySection memory={visualMemory} language={language}/>
      {!snapshot && (loadFailed ? <div className={styles.fact}><p role="alert">{text.unavailable}</p><button type="button" className="secondary" onClick={()=>{setLoadFailed(false);setReadAttempt(attempt=>attempt+1);}}>{copy.retry}</button></div> : <p className="hint" role="status">{text.loading}</p>)}
      {snapshot && <>
        <section aria-labelledby={`${id}-identity`}>
          <h3 id={`${id}-identity`}>{text.identity}</h3>
          {renderFact({key:'bio',caption:text.bio,value:snapshot.bio_summary,empty:text.emptyBio,maxLength:600,update:value=>({kind:'bio',expected:snapshot.bio_summary,value})})}
          <PaceEditor key={snapshot.life_pace} value={snapshot.life_pace} busy={busy} copy={copy} text={text} onSave={value=>change({kind:'pace',expected:snapshot.life_pace,value})}/>
        </section>
        <section aria-labelledby={`${id}-traits`}>
          <h3 id={`${id}-traits`}>{text.traits}</h3>
          {Object.entries(snapshot.core_traits).map(([key,expected])=>renderFact({key:`trait-${key}`,caption:<>{text.trait}: <bdi>{key.replaceAll('_',' ')}</bdi></>,value:expected,maxLength:120,update:value=>({kind:'trait',key,expected,value})}))}
          {!Object.keys(snapshot.core_traits).length&&<p className="hint">{text.emptyTraits}</p>}
        </section>
        <section aria-labelledby={`${id}-preferences`}>
          <h3 id={`${id}-preferences`}>{text.preferences}</h3>
          {snapshot.preferences.map(({position, value:expected})=>renderFact({key:`preference-${position}`,caption:text.preference,value:expected,maxLength:120,update:value=>({kind:'preference',position,expected,value})}))}
          {!snapshot.preferences.length&&<p className="hint">{text.emptyPreferences}</p>}
        </section>
        <section aria-labelledby={`${id}-loops`}>
          <h3 id={`${id}-loops`}>{text.loops}</h3>
          {snapshot.open_loops.map(loop=><div className={styles.fact} key={loop.id}>
            <p dir="auto" className={styles.value}><strong>{loop.topic}</strong></p>{loop.context&&<p dir="auto" className="hint">{loop.context}</p>}
            {selected?.id===loop.id&&selected.mode==='remove' ? <><p className="hint">{text.removeLoop}</p><div className="actions">
              <button type="button" className="danger" disabled={busy} onClick={()=>change({kind:'loop',id:loop.id,action:'delete'})}>{text.confirmDelete}</button>
              <button type="button" className="secondary" disabled={busy} onClick={()=>setSelected(null)}>{copy.cancel}</button>
            </div></> : <div className="actions">
              <button type="button" className="text-button" disabled={busy} onClick={()=>change({kind:'loop',id:loop.id,action:'resolve'})}>{text.resolve}</button>
              <button type="button" className="text-button" disabled={busy} onClick={()=>{setNotice(null);setSelected({id:loop.id,mode:'remove'});}}>{text.remove}</button>
            </div>}
          </div>)}
          {!snapshot.open_loops.length && <p className="hint">{text.emptyLoops}</p>}
          {snapshot.open_loops.length===20 && <p className="hint">{text.limitedLoops}</p>}
        </section>
        <section aria-labelledby={`${id}-vault`} className={styles.vault}>
          <h3 id={`${id}-vault`}><LockKeyhole size={17} aria-hidden="true"/>{text.vault}</h3>
          <p className={styles.count}><span>{text.vaultCount}</span><strong>{snapshot.vault_count.toLocaleString(language==='ar'?'ar-EG':'en-US')}</strong></p>
          <p className="hint">{text.vaultHint}</p>
          {vaultTitles!==null ? <>
            {vaultTitles.length ? <ul>{vaultTitles.map((title,index)=><li key={index} dir="auto">{title}</li>)}</ul> : <p className="hint">{text.vaultEmpty}</p>}
            {snapshot.vault_count>vaultTitles.length&&vaultTitles.length===20&&<p className="hint">{text.limitedTitles}</p>}
            <button className="secondary" type="button" onClick={()=>setVaultTitles(null)}>{text.hideTitles}</button>
          </> : snapshot.vault_count>0&&<form className={styles.form} onSubmit={reveal}>
            {needsPin&&<label>{copy.pin}<input name="pin" type="password" dir="ltr" inputMode="numeric" autoComplete="off" maxLength={4} required disabled={busy}/></label>}
            <button className="secondary" disabled={busy}>{text.showTitles}</button>
          </form>}
          {vaultNotice&&<p role="status" className="hint">{vaultNotice==='pinRequired'?text.pinRequired:copy[vaultNotice]}</p>}
        </section>
      </>}
      {notice&&<p className={styles.notice} role="status">{notice==='saved'||notice==='failed'?copy[notice]:text[notice]}</p>}
    </div>
  </dialog>;
}
