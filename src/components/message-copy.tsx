import { useLayoutEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import type { Language } from '@/lib/preferences';
import { writeMessageClipboard } from '@/lib/timeline/message-copy';

const labels = {
  en:{copy:'Copy message', copied:'Copied', failed:'Couldn’t copy this message.'},
  ar:{copy:'انسخ الرسالة', copied:'تم النسخ', failed:'ما قدرناش ننسخ الرسالة دي.'},
};

export function MessageCopyButton({language,text}:{language:Language;text:string}) {
  const [feedback,setFeedback] = useState<'copied'|'failed'>();
  const timer = useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const attempt = useRef(0);
  useLayoutEffect(()=>()=>{attempt.current++;clearTimeout(timer.current);},[text]);
  const copy=labels[language];
  const label=feedback==='copied'?copy.copied:copy.copy;
  return <>
    <button className="message-copy-trigger" type="button" title={label} aria-label={label}
      data-copied={feedback==='copied'||undefined} onClick={async()=>{
        const id=++attempt.current;
        clearTimeout(timer.current);
        const copied=await writeMessageClipboard(text);
        if (attempt.current!==id) return;
        setFeedback(copied?'copied':'failed');
        timer.current=setTimeout(()=>setFeedback(undefined),1_800);
      }}>
      {feedback==='copied'?<Check size={16} aria-hidden="true"/>:<Copy size={16} aria-hidden="true"/>}
    </button>
    <span role="status" className="sr-only">{feedback?copy[feedback]:''}</span>
  </>;
}
