import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Archive, ArrowLeft, BriefcaseBusiness, ClipboardList, Code, Ellipsis, Folder, Heart, House, Layers, Lightbulb, MessagesSquare, Pencil, Plus, Rocket, Trash2, Wallet, X } from 'lucide-react';
import type { Language } from '@/lib/preferences';
import { spaceColors, spaceIcons, type Space, type SpaceColor, type SpaceFields, type SpaceIcon } from '@/lib/spaces/contracts';
import type { SpacesState } from './spaces-state';
import { boardCopy } from './space-board';
import './spaces.css';

export const spacesCopy={
  en:{spaces:'Spaces',main:'Main Room',home:'Your everyday conversation',new:'New Space',create:'Create Space',edit:'Edit Space',save:'Save changes',
    title:'Title',goal:'Goal (optional)',icon:'Icon',color:'Color',close:'Close',cancel:'Cancel',back:'Back to Main Room',
    empty:'No Spaces yet. Start one for a project, an idea, or anything you want to focus on.',loading:'Loading Spaces…',failed:'Couldn’t load Spaces.',retry:'Try again',
    updateFailed:'Couldn’t save the change. Try again.',options:'Space options',archive:'Archive',delete:'Delete Space',
    archiveHint:'This Space will be hidden from the switcher. Its messages won’t be deleted.',deleteHint:'This permanently deletes the Space and its messages.',
    callTitle:'Calls are in the Main Room',callHint:'Return to the Main Room to start a call. Your Space conversation stays here.',
    hello:(title:string)=>`Welcome to ${title}. What should we start with?`},
  ar:{spaces:'مساحات العمل',main:'الغرفة الرئيسية',home:'حديثك اليومي مع ظلّك',new:'مساحة جديدة',create:'أنشئ المساحة',edit:'عدّل المساحة',save:'احفظ التغييرات',
    title:'العنوان',goal:'الهدف (اختياري)',icon:'الأيقونة',color:'اللون',close:'إغلاق',cancel:'إلغاء',back:'العودة للغرفة الرئيسية',
    empty:'لسه مفيش مساحات. افتح مساحة لمشروع، فكرة، أو أي حاجة حابب تركز عليها.',loading:'بنحمّل المساحات…',failed:'مقدرناش نحمّل المساحات.',retry:'جرّب تاني',
    updateFailed:'مقدرناش نحفظ التغيير. جرّب تاني.',options:'خيارات المساحة',archive:'أرشفة',delete:'احذف المساحة',
    archiveHint:'المساحة هتختفي من القائمة، لكن رسائلها مش هتتمسح.',deleteHint:'المساحة وكل رسائلها هتتمسح نهائيًا.',
    callTitle:'المكالمات في الغرفة الرئيسية',callHint:'ارجع للغرفة الرئيسية عشان تبدأ مكالمة. حديث المساحة هيفضل هنا.',
    hello:(title:string)=>`دي مساحة ${title}… قولي نبدأ بإيه؟`},
} as const;

const icons={briefcase:BriefcaseBusiness,code:Code,lightbulb:Lightbulb,rocket:Rocket,wallet:Wallet,heart:Heart,folder:Folder};
const iconLabels:Record<Language,Record<SpaceIcon,string>>={
  en:{briefcase:'Briefcase',code:'Code',lightbulb:'Lightbulb',rocket:'Rocket',wallet:'Wallet',heart:'Heart',folder:'Folder'},
  ar:{briefcase:'حقيبة عمل',code:'برمجة',lightbulb:'فكرة',rocket:'صاروخ',wallet:'محفظة',heart:'قلب',folder:'مجلد'},
};
const colorLabels:Record<Language,Record<SpaceColor,string>>={
  en:{indigo:'Indigo',emerald:'Emerald',amber:'Amber',rose:'Rose',sky:'Sky',violet:'Violet'},
  ar:{indigo:'نيلي',emerald:'زمردي',amber:'كهرماني',rose:'وردي',sky:'سماوي',violet:'بنفسجي'},
};

export function SpacesButton({language,open,onClick}:{language:Language;open:boolean;onClick:()=>void}) {
  const label=spacesCopy[language].spaces;
  return <button className="icon space-switcher" type="button" aria-label={label} title={label} aria-haspopup="dialog" aria-expanded={open} onClick={onClick}><Layers size={18} aria-hidden="true"/></button>;
}

function SpaceMark({space}:{space:Space}) {
  const Icon=icons[space.icon]??BriefcaseBusiness;
  return <span className="space-mark" data-space-color={space.color} aria-hidden="true"><Icon size={16}/><span className="space-dot"/></span>;
}

export function SpaceContext({space,language,onMain,boardOpen,boardDisabled,todoCount,onBoard}:{space:Space;language:Language;onMain:()=>void;boardOpen:boolean;boardDisabled:boolean;todoCount?:number;onBoard:(open:boolean)=>void}) {
  const text=boardCopy[language], badgeId=useId();
  return <header className="conversation-header space-context" data-space-color={space.color}>
    <div className="space-context-line"><SpaceMark space={space}/><div className="space-copy"><h2 id="room-title" tabIndex={-1}><bdi>{space.title}</bdi></h2>{space.goal&&<p title={space.goal}><bdi>{space.goal}</bdi></p>}</div>
      <button className="text-button space-back" type="button" onClick={onMain}><ArrowLeft className="forward" size={15} aria-hidden="true"/>{spacesCopy[language].back}</button></div>
    <div className="space-board-switch">
      <button type="button" aria-pressed={!boardOpen} aria-controls="space-chat-history" onClick={()=>onBoard(false)}><MessagesSquare size={15} aria-hidden="true"/>{text.chat}</button>
      <button type="button" aria-label={text.board} aria-describedby={todoCount===undefined?undefined:badgeId} aria-pressed={boardOpen} aria-controls="space-project-board" disabled={boardDisabled} onClick={()=>onBoard(true)}><ClipboardList size={16} aria-hidden="true"/>{text.board}
        {todoCount!==undefined&&<><span className="space-board-badge" data-open-tasks aria-hidden="true">{todoCount}</span><span className="sr-only" id={badgeId}>{text.open}: {todoCount}</span></>}
      </button>
    </div>
  </header>;
}

function Modal({className,label,onCancel,children}:{className:string;label:string;onCancel:()=>void;children:ReactNode}) {
  const dialog=useRef<HTMLDialogElement>(null);
  useLayoutEffect(()=>{
    const element=dialog.current;
    element?.showModal();
    return ()=>{element?.close();};
  },[]);
  return <dialog ref={dialog} className={`glass ${className}`} aria-labelledby={label} onCancel={event=>{event.preventDefault();onCancel();}}>{children}</dialog>;
}

type Step={mode:'new'}|{mode:'edit'|'archive'|'delete';space:Space};
export function SpacesDrawer({language,workspace,onClose}:{language:Language;workspace:SpacesState;onClose:()=>void}) {
  const text=spacesCopy[language];
  const titleId=useId();
  const [options,setOptions]=useState<string|null>(null);
  const [step,setStep]=useState<Step|null>(null);
  function choose(id:string|null) {
    workspace.select(id);onClose();
  }
  return <><Modal className="drawer spaces-drawer" label={titleId} onCancel={onClose}>
    <header className="drawer-header"><h2 id={titleId}><Layers size={21} aria-hidden="true"/>{text.spaces}</h2>
      <button className="icon" type="button" aria-label={text.close} onClick={onClose}><X size={19} aria-hidden="true"/></button></header>
    <button className="space-row space-main" type="button" aria-label={text.main} aria-current={!workspace.space&&!workspace.waiting?'true':undefined} onClick={()=>choose(null)}>
      <span className="space-mark" aria-hidden="true"><House size={17}/></span><span className="space-copy"><strong>{text.main}</strong><small>{text.home}</small></span>
    </button>
    <ul className="space-list">
      {workspace.spaces?.map(space=><li key={space.id} className="space-item" data-space-color={space.color}>
        <button className="space-row" type="button" aria-label={space.title} aria-current={workspace.space?.id===space.id?'true':undefined} onClick={()=>choose(space.id)}>
          <SpaceMark space={space}/><span className="space-copy"><strong><bdi>{space.title}</bdi></strong>{space.goal&&<small><bdi>{space.goal}</bdi></small>}</span>
        </button>
        <button className="icon space-options" type="button" aria-label={`${text.options}: ${space.title}`} aria-expanded={options===space.id} onClick={()=>setOptions(value=>value===space.id?null:space.id)}><Ellipsis size={19} aria-hidden="true"/></button>
        {options===space.id&&<div className="space-commands">
          <button type="button" onClick={()=>setStep({mode:'edit',space})}><Pencil size={15} aria-hidden="true"/>{text.edit}</button>
          <button type="button" onClick={()=>setStep({mode:'archive',space})}><Archive size={15} aria-hidden="true"/>{text.archive}</button>
          <button type="button" onClick={()=>setStep({mode:'delete',space})}><Trash2 size={15} aria-hidden="true"/>{text.delete}</button>
        </div>}
      </li>)}
    </ul>
    {workspace.listState==='error'&&<p className="hint space-list-status" role="status">{text.failed} <button className="text-button" type="button" onClick={()=>void workspace.refresh()}>{text.retry}</button></p>}
    {!workspace.spaces&&workspace.listState==='loading'&&<p className="hint space-list-status" role="status">{text.loading}</p>}
    {workspace.listState==='ready'&&!workspace.spaces?.length&&<p className="hint space-list-status">{text.empty}</p>}
    <button type="button" className="primary space-new" onClick={()=>setStep({mode:'new'})}><Plus size={19} aria-hidden="true"/>{text.new}</button>
  </Modal>
  {step&&(step.mode==='new'||step.mode==='edit'?<SpaceEditor language={language} space={step.mode==='edit'?step.space:undefined} cancel={()=>setStep(null)} submit={async fields=>{
    await (step.mode==='new'?workspace.mutate('POST',undefined,fields):workspace.mutate('PATCH',step.space.id,fields));
    setStep(null);if(step.mode==='new') onClose();
  }}/>:<SpaceConfirmation label={step.mode==='archive'?text.archive:text.delete} name={step.space.title} hint={step.mode==='archive'?text.archiveHint:text.deleteHint} cancelLabel={text.cancel} fail={text.updateFailed} destructive={step.mode==='delete'} cancel={()=>setStep(null)} action={async()=>{
    await (step.mode==='archive'?workspace.mutate('PATCH',step.space.id,{is_archived:true}):workspace.mutate('DELETE',step.space.id));setStep(null);setOptions(null);
  }}/>)}</>;
}

function SpaceEditor({language,space,cancel,submit}:{language:Language;space?:Space;cancel:()=>void;submit:(fields:SpaceFields)=>Promise<void>}) {
  const text=spacesCopy[language];
  const label=useId();
  const [fields,setFields]=useState<SpaceFields>(space?{title:space.title,goal:space.goal,icon:space.icon,color:space.color}:{title:'',goal:null,icon:'briefcase',color:'indigo'});
  const [pending,setPending]=useState(false);
  const [failed,setFailed]=useState(false);
  return <Modal className="confirm space-modal" label={label} onCancel={()=>{if(!pending)cancel();}}>
    <h2 id={label}>{space?text.edit:text.new}</h2>
    <form className="fields" onSubmit={async event=>{
      event.preventDefault();if(pending||!fields.title.trim())return;
      setPending(true);setFailed(false);
      try {await submit({...fields,title:fields.title.trim(),goal:fields.goal?.trim()||null});}
      catch {setFailed(true);setPending(false);}
    }}>
      <label>{text.title}<input required autoFocus dir="auto" maxLength={80} value={fields.title} disabled={pending} onChange={e=>setFields({...fields,title:e.target.value})}/></label>
      <label>{text.goal}<input dir="auto" maxLength={280} value={fields.goal??''} disabled={pending} onChange={e=>setFields({...fields,goal:e.target.value})}/></label>
      <fieldset disabled={pending}><legend>{text.icon}</legend><div className="space-picker">{spaceIcons.map(key=>{
        const Icon=icons[key],name=iconLabels[language][key];
        return <button className="icon" type="button" key={key} aria-label={name} title={name} aria-pressed={key===fields.icon} onClick={()=>setFields({...fields,icon:key})}><Icon size={17} aria-hidden="true"/></button>;
      })}</div></fieldset>
      <fieldset disabled={pending}><legend>{text.color}</legend><div className="space-picker">{spaceColors.map(key=>{
        const name=colorLabels[language][key];
        return <button className="icon" type="button" key={key} data-space-color={key} aria-label={name} title={name} aria-pressed={key===fields.color} onClick={()=>setFields({...fields,color:key})}><span className="space-dot" aria-hidden="true"/></button>;
      })}</div></fieldset>
      {failed&&<p className="hint" role="status">{text.updateFailed}</p>}
      <div className="actions"><button className="secondary" type="button" disabled={pending} onClick={cancel}>{text.cancel}</button>
        <button className="primary" type="submit" disabled={pending||!fields.title.trim()}>{space?text.save:text.create}</button></div>
    </form>
  </Modal>;
}

function SpaceConfirmation({label,name,hint,cancelLabel,fail,destructive,cancel,action}:{label:string;name:string;hint:string;cancelLabel:string;fail:string;destructive:boolean;cancel:()=>void;action:()=>Promise<void>}) {
  const titleId=useId();
  const [pending,setPending]=useState(false);
  const [failed,setFailed]=useState(false);
  return <Modal className="confirm space-modal" label={titleId} onCancel={()=>{if(!pending)cancel();}}>
    <h2 id={titleId}>{label}</h2><p><strong><bdi>{name}</bdi></strong></p><p className="hint">{hint}</p>
    {failed&&<p className="hint" role="status">{fail}</p>}
    <div className="actions"><button className="secondary" type="button" disabled={pending} autoFocus onClick={cancel}>{cancelLabel}</button>
      <button className={destructive?'danger':'primary'} type="button" disabled={pending} onClick={async()=>{
        if(pending)return;setPending(true);setFailed(false);
        try {await action();} catch {setFailed(true);setPending(false);}
      }}>{label}</button></div>
  </Modal>;
}

export function SpaceCallNotice({language,cancel,onMain}:{language:Language;cancel:()=>void;onMain:()=>void}) {
  const text=spacesCopy[language],label=useId();
  return <Modal className="confirm space-modal" label={label} onCancel={cancel}>
    <h2 id={label}>{text.callTitle}</h2><p className="hint">{text.callHint}</p>
    <div className="actions"><button className="secondary" type="button" autoFocus onClick={cancel}>{text.cancel}</button><button className="primary" type="button" onClick={onMain}>{text.back}</button></div>
  </Modal>;
}
