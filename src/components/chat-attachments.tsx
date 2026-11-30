'use client';
import { useEffect,useRef,useState } from 'react';
import { FileText, X } from 'lucide-react';
import type { Attachment } from '@/lib/attachments/types';
import { attachmentPath } from '@/lib/attachments/validation';
import { attachmentExtension, ATTACHMENT_MIME } from '@/lib/attachments/accept';

export type DraftAttachment={key:string;file:File};
export const attachmentCopy={
  ar:{pick:'أرفق صورة أو ملف',drop:'ارمي الصورة أو الملف هنا',remove:'إزالة المرفق',zoom:'تكبير الصورة',close:'إغلاق الصورة',missing:'الملف الأصلي مش متاح هنا.',invalid:'اختار ملفات مدعومة؛ لحد ٣ ملفات، وكل ملف لحد ١٠ ميجابايت.',vision:'الصورة أو الـPDF محتاج Gemini، وهو مش متاح دلوقتي. الملف محفوظ وتقدر تجرّب تاني.',vault:'ابعت المرفق في رسالة عادية؛ الخزنة حاليًا بتقبل نص فقط.'},
  en:{pick:'Attach an image or file',drop:'Drop an image or file here',remove:'Remove attachment',zoom:'Enlarge image',close:'Close image',missing:'The original file isn’t available here.',invalid:'Choose supported files: up to 3 attachments, 10 MB each.',vision:'Gemini is needed for images and PDFs and isn’t available right now. Your file is saved; you can retry.',vault:'Send the file in a regular message. The private vault currently accepts text only.'},
};
function sizeLabel(bytes:number) {
  return bytes<1024?`${bytes} B`:bytes<1024*1024?`${(bytes/1024).toFixed(1)} KB`:`${(bytes/(1024*1024)).toFixed(1)} MB`;
}
export function AttachmentPreviews({items,remove,pending,language}:{items:DraftAttachment[];remove:(key:string)=>void;pending:boolean;language:'ar'|'en'}) {
  if(!items.length)return null;
  return <ul className="attachment-strip">{items.map(item=><DraftPreview key={item.key} item={item} remove={remove} pending={pending} language={language}/>)}</ul>;
}
function DraftPreview({item,remove,pending,language}:{item:DraftAttachment;remove:(key:string)=>void;pending:boolean;language:'ar'|'en'}) {
  const [url,setUrl]=useState('');
  useEffect(()=>{
    const ext=attachmentExtension(item.file.name);
    if(!ext||!ATTACHMENT_MIME[ext].startsWith('image/'))return;
    const preview=URL.createObjectURL(item.file);setUrl(preview);return ()=>URL.revokeObjectURL(preview);
  },[item.file]);
  return <li className="attachment-pill">{url?<img src={url} alt=""/>:<FileText size={16} aria-hidden="true"/>}<span><bdi>{item.file.name}</bdi><small>{sizeLabel(item.file.size)}</small></span><button type="button" disabled={pending} className="attachment-remove" aria-label={`${attachmentCopy[language].remove}: ${item.file.name}`} onClick={()=>remove(item.key)}><X size={15}/></button></li>;
}
export function MessageAttachments({items,language}:{items?:Attachment[];language:'ar'|'en'}) {
  if(!items?.length)return null;
  return <ul className="message-attachments">{items.map(item=><SavedAttachment key={item.id} item={item} language={language}/>)}</ul>;
}
function SavedAttachment({item,language}:{item:Attachment;language:'ar'|'en'}) {
  const [missing,setMissing]=useState(false), dialog=useRef<HTMLDialogElement>(null);
  const t=attachmentCopy[language], segments=item.storagePath.split('/'), path=attachmentPath(segments[0],segments);
  const url=path&&path.id===item.id&&path.mimeType===item.mimeType?`/api/uploads/${path.storagePath}`:null;
  if(!url||missing)return <li className="attachment-pill"><FileText size={16} aria-hidden="true"/><span><bdi>{item.name}</bdi><small>{t.missing}</small></span></li>;
  if(item.mimeType.startsWith('image/'))return <li><button className="attachment-image" type="button" aria-label={`${t.zoom}: ${item.name}`} onClick={()=>dialog.current?.showModal()}><img src={url} alt={item.name} loading="lazy" onError={()=>setMissing(true)}/></button><dialog ref={dialog} className="glass attachment-lightbox" aria-label={item.name} onClick={e=>{if(e.target===e.currentTarget)dialog.current?.close();}}><button type="button" className="icon" aria-label={t.close} onClick={()=>dialog.current?.close()}><X size={20}/></button><img src={url} alt={item.name} loading="lazy"/></dialog></li>;
  return <li><a className="attachment-pill" href={url} download={item.name}><FileText size={16} aria-hidden="true"/><span><bdi>{item.name}</bdi><small>{sizeLabel(item.size)}</small></span></a></li>;
}
