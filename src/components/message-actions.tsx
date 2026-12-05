import { useLayoutEffect, useRef } from 'react';
import { CornerUpLeft, SmilePlus } from 'lucide-react';
import { reactions, type Reaction } from '@/lib/timeline/reactions';
import type { Language } from '@/lib/preferences';
import { MessageListenButton, type ListenControl } from './message-listen';
import { MessageCopyButton } from './message-copy';

const emojiNames={
  en:{'❤️':'Heart','😂':'Laugh','🌹':'Rose','🔥':'Fire','👍':'Thumbs up','😮':'Surprised','😢':'Sad'},
  ar:{'❤️':'قلب','😂':'ضحك','🌹':'وردة','🔥':'نار','👍':'إعجاب','😮':'دهشة','😢':'حزن'},
} satisfies Record<Language,Record<Reaction,string>>;

export const messageActionCopy={
  en:{react:'React to message',choose:'Choose a reaction',remove:'Remove your reaction',reacted:'reacted',reply:'Reply to message',replyUnavailable:'This message can’t be quoted',failed:'Couldn’t save your reaction. Try again.'},
  ar:{react:'تفاعل مع الرسالة',choose:'اختار تفاعل',remove:'شيل تفاعلك',reacted:'تفاعل',reply:'رد على الرسالة',replyUnavailable:'الرسالة دي ما ينفعش تقتبسها',failed:'ما قدرناش نحفظ التفاعل. جرّب تاني.'},
};

const triggerId=(id:string)=>`reaction-trigger-${id}`;
const pickerId=(id:string)=>`reaction-picker-${id}`;

export function MessageActions({id,language,open,onToggle,onReply,replyDisabled,replyUnavailable,listen,copyText}:{
  id:string;language:Language;open:boolean;onToggle:()=>void;onReply:()=>void;replyDisabled:boolean;replyUnavailable:boolean;listen?:ListenControl;copyText?:string;
}) {
  const copy=messageActionCopy[language];
  const replyLabel=replyUnavailable?copy.replyUnavailable:copy.reply;
  return <div className="message-actions" data-open={open} data-listening={!!listen?.phase||undefined}>
    <button id={triggerId(id)} className="message-react-trigger" type="button" aria-label={copy.react} title={copy.react}
      aria-expanded={open} aria-controls={open?pickerId(id):undefined} onClick={onToggle}
      onKeyDown={event=>{if(open&&event.key==='Escape'){event.preventDefault();onToggle();}}}><SmilePlus size={16} aria-hidden="true"/></button>
    <button className="message-reply-trigger" type="button" aria-label={replyLabel} title={replyLabel} disabled={replyDisabled||replyUnavailable} onClick={onReply}><CornerUpLeft size={16} aria-hidden="true"/></button>
    {listen&&<MessageListenButton language={language} {...listen}/>}
    {copyText&&<MessageCopyButton key={copyText} language={language} text={copyText}/>}
  </div>;
}

export function MessageReactionPicker({id,language,active,busy,onClose,onChoose}:{
  id:string;language:Language;active?:Reaction|null;busy:boolean;onClose:()=>void;onChoose:(reaction:Reaction)=>void;
}) {
  const group=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    const first=group.current?.querySelector<HTMLButtonElement>('button[aria-pressed=true]:not(:disabled)')??group.current?.querySelector<HTMLButtonElement>('button:not(:disabled)');
    first?.focus();
  },[]);
  function close() {
    document.getElementById(triggerId(id))?.focus({preventScroll:true});
    onClose();
  }
  return <div id={pickerId(id)} ref={group} className="message-reaction-picker" role="group" aria-label={messageActionCopy[language].choose}
    onKeyDown={event=>{if(event.key==='Escape'){event.preventDefault();close();}}}>
    {reactions.map(emoji=><button key={emoji} type="button" aria-pressed={active===emoji} aria-label={emojiNames[language][emoji]} title={emojiNames[language][emoji]}
      disabled={busy} onClick={()=>{close();onChoose(emoji);}}>{emoji}</button>)}
  </div>;
}

export function MessageReactionBadges({id,language,companionName,user,companion,busy,onRemove}:{
  id:string;language:Language;companionName:string;user?:Reaction|null;companion?:Reaction|null;busy:boolean;onRemove:()=>void;
}) {
  if (!user&&!companion) return null;
  const copy=messageActionCopy[language],names=emojiNames[language];
  return <div className="message-reactions" dir="ltr">
    {user&&<button className="message-emoji" type="button" aria-label={`${copy.remove}: ${names[user]}`} title={`${copy.remove}: ${names[user]}`} disabled={busy}
      onClick={()=>{document.getElementById(triggerId(id))?.focus({preventScroll:true});onRemove();}}>{user}</button>}
    {companion&&<span className="message-emoji companion-emoji" role="img" aria-label={`${companionName} ${copy.reacted}: ${names[companion]}`}>{companion}</span>}
  </div>;
}
