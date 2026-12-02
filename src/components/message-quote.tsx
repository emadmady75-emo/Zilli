import { X } from 'lucide-react';
import type { Language } from '@/lib/preferences';

export const chatQuoteCopy={
  en:{replying:'Replying to',cancel:'Cancel reply',quote:'Quoted message',unavailable:'Original message unavailable',jump:'Jump to quoted message',failed:'Couldn’t reply to that message. Cancel the quote to send without it.',textRequired:'Add text or cancel the quote to send the attachment.'},
  ar:{replying:'بترد على',cancel:'إلغاء الرد',quote:'رسالة مقتبسة',unavailable:'الرسالة الأصلية مش متاحة',jump:'اذهب للرسالة المقتبسة',failed:'ما قدرناش نرد على الرسالة دي. الغِ الاقتباس عشان تبعت من غيره.',textRequired:'اكتب رد أو الغِ الاقتباس عشان تبعت المرفق.'},
};

export function ReplyDraft({language,sender,preview,pending,cancel}:{
  language:Language;sender:string;preview:string;pending:boolean;cancel:()=>void;
}) {
  const copy=chatQuoteCopy[language];
  return <div className="quote-draft">
    <div className="message-quote" role="status"><strong>{copy.replying} <bdi>{sender}</bdi></strong><bdi>{preview}</bdi></div>
    <button type="button" aria-label={copy.cancel} title={copy.cancel} disabled={pending} onClick={cancel}><X size={18} aria-hidden="true"/></button>
  </div>;
}

export function MessageQuote({language,sender,preview,jump}:{
  language:Language;sender?:string;preview?:string|null;jump?:()=>void;
}) {
  const copy=chatQuoteCopy[language];
  const snippet=<><strong><bdi>{sender??copy.quote}</bdi></strong><bdi>{preview??copy.unavailable}</bdi></>;
  return jump?<button className="message-quote" type="button" aria-label={`${copy.jump}: ${sender??copy.quote}`} onClick={jump}>{snippet}</button>
    :<blockquote className="message-quote">{snippet}</blockquote>;
}
