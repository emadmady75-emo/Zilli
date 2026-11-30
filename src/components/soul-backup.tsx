'use client';

import { useId,useState,type FormEvent } from 'react';
import { Download,ShieldCheck,Upload } from 'lucide-react';
import { cookieNames,normalizeDigits } from '@/lib/preferences';
import { useLanguage } from './language-provider';

const copy={
  ar:{title:'ملف الروح والنسخ الاحتياطي',intro:'احتفظ بنسخة مشفّرة من محادثاتك وذاكرة رفيقك وخزنته. اختار عبارة قوية؛ من غيرها الملف ما يتفتحش.',export:'تصدير ملف الروح (.soul)',import:'استيراد ملف الروح',phrase:'عبارة التشفير',again:'تأكيد عبارة التشفير',file:'اختار ملف .soul',warning:'الاستيراد هيستبدل ذاكرة رفيقك ومحادثاتك الحالية بالنسخة الاحتياطية. صدّر نسخة من البيانات الحالية الأول لو عايز تحتفظ بيها.',confirm:'فاهم إن النسخة هتحل محل البيانات الحالية',working:'لحظة…',cancel:'إلغاء',downloaded:'ملف الروح اتنزّل.',failed:'العملية ما كملتش. جرّب تاني.',cannot_decrypt:'عبارة التشفير غلط أو الملف تالف أو غير مدعوم.',pin_required:'اكتب رقم القفل الحالي.',pin_wrong:'رقم القفل مش صحيح.',pin_blocked:'محاولات القفل اتوقفت مؤقتًا. استنى شوية وجرّب تاني.',invalid:'راجع الملف وعبارة التشفير (٦ حروف على الأقل).',mismatch:'عبارتا التشفير مش متطابقتين.',too_large:'ملف الروح أكبر من الحد المسموح.',busy:'استنى لحد ما الرد أو عملية النسخ الحالية تخلص.'},
  en:{title:'Soul Backup & Restore',intro:'Keep an encrypted copy of your chat, companion memory and vault. Choose a strong passphrase; the file cannot be opened without it.',export:'Export Soul (.soul)',import:'Import Soul',phrase:'Encryption passphrase',again:'Confirm passphrase',file:'Choose a .soul file',warning:'This replaces your current companion memory and chat history with the backup. Export your current data first if you want to keep it.',confirm:'I understand that this replaces my current data',working:'One moment…',cancel:'Cancel',downloaded:'Soul file downloaded.',failed:'That didn’t work. Try again.',cannot_decrypt:'The passphrase is wrong, or the file is damaged or unsupported.',pin_required:'Enter your current app PIN.',pin_wrong:'That app PIN is incorrect.',pin_blocked:'PIN attempts are temporarily blocked. Try again later.',invalid:'Check the file and passphrase (at least 6 characters).',mismatch:'The passphrases don’t match.',too_large:'The Soul file exceeds the allowed size.',busy:'Wait for the current reply or backup operation to finish.'},
} as const;
type ErrorCode='failed'|'cannot_decrypt'|'pin_required'|'pin_wrong'|'pin_blocked'|'invalid'|'mismatch'|'too_large'|'busy';
const errors:ErrorCode[]=['failed','cannot_decrypt','pin_required','pin_wrong','pin_blocked','invalid','mismatch','too_large','busy'];

export function SoulBackup({hasPin}:{hasPin:boolean}) {
  const {language,copy:common}=useLanguage();const t=copy[language];const id=useId();
  const [mode,setMode]=useState<'export'|'import'|null>(null);
  const [notice,setNotice]=useState<ErrorCode|'downloaded'|null>(null);
  const [busy,setBusy]=useState(false);
  const [needsPin,setNeedsPin]=useState(false);
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!mode||busy)return;
    const form=event.currentTarget,data=new FormData(form);
    const phrase=data.get('passphrase'),rawPin=data.get('pin');
    const pin=typeof rawPin==='string'?normalizeDigits(rawPin):null;
    if(typeof phrase!=='string'||[...phrase].length<6||!phrase.trim()){setNotice('invalid');return;}
    if(mode==='export'&&phrase!==data.get('confirmation')){setNotice('mismatch');return;}
    if(pin!==null&&!/^\d{4}$/.test(pin)){setNotice('pin_required');return;}
    if(pin!==null)data.set('pin',pin);
    setBusy(true);setNotice(null);
    try {
      const response=await fetch(`/api/soul/${mode}`,mode==='import'?{method:'POST',body:data}:
        {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({passphrase:phrase,pin})});
      if(!response.ok){
        const body=await response.json().catch(()=>null);
        if(body?.code==='pin_required')setNeedsPin(true);
        setNotice(errors.includes(body?.code)?body.code:response.status===413?'too_large':'failed');return;
      }
      if(mode==='import'){
        const result=await response.json();
        try {localStorage.setItem(cookieNames.language,result.language);localStorage.setItem(cookieNames.theme,result.theme);} catch { /* cookies were set by the server */ }
        window.location.reload();return;
      }
      const name=response.headers.get('content-disposition')?.match(/filename="(zilli-soul-\d{4}-\d{2}-\d{2}\.soul)"/)?.[1]??'zilli-soul.soul';
      const url=URL.createObjectURL(await response.blob());
      const link=document.createElement('a');link.href=url;link.download=name;link.click();window.setTimeout(()=>URL.revokeObjectURL(url),1200);
      form.reset();setMode(null);setNotice('downloaded');
    } catch {setNotice('failed');}
    finally {
      for(const field of ['passphrase','confirmation','pin']) {
        const input=form.elements.namedItem(field);if(input instanceof HTMLInputElement)input.value='';
      }
      setBusy(false);
    }
  }
  return <section className="soul-backup" aria-labelledby={id} aria-busy={busy}>
    <h3 id={id}><ShieldCheck size={16} aria-hidden="true"/> {t.title}</h3><p className="hint">{t.intro}</p>
    {!mode&&<div className="actions"><button className="secondary" type="button" onClick={()=>{setMode('export');setNotice(null);}}><Download size={16} aria-hidden="true"/> {t.export}</button><button className="secondary" type="button" onClick={()=>{setMode('import');setNotice(null);}}><Upload size={16} aria-hidden="true"/> {t.import}</button></div>}
    {mode&&<form className="fields" onSubmit={submit}>
      {mode==='import'&&<><p className="hint">{t.warning}</p><label>{t.file}<input name="file" type="file" accept=".soul" required disabled={busy}/></label></>}
      <label>{t.phrase}<input name="passphrase" type="password" autoComplete="off" dir="auto" minLength={6} maxLength={256} required disabled={busy}/></label>
      {mode==='export'&&<label>{t.again}<input name="confirmation" type="password" autoComplete="off" dir="auto" required disabled={busy}/></label>}
      {(hasPin||needsPin)&&<label>{common.pin}<input name="pin" type="password" autoComplete="off" inputMode="numeric" dir="ltr" minLength={4} maxLength={4} required disabled={busy}/></label>}
      {mode==='import'&&<label className="soul-confirm"><input name="confirm" type="checkbox" value="replace" required disabled={busy}/> {t.confirm}</label>}
      <div className="actions"><button className="primary" disabled={busy}>{busy?t.working:t[mode]}</button><button className="text-button" type="button" disabled={busy} onClick={()=>{setMode(null);setNotice(null);}}>{t.cancel}</button></div>
    </form>}
    {notice&&<p className="hint" role={notice==='downloaded'?'status':'alert'}>{t[notice]}</p>}
  </section>;
}
