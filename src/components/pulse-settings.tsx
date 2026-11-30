'use client';
import { useEffect, useId, useState } from 'react';
import { useLanguage } from './language-provider';
import { enableBrowserPush, PushSetupError } from '@/lib/pulse/browser';
import type { Message } from '@/lib/supabase/types';

type Status = { available: boolean; active: boolean; publicKey?: string };
const copy = {
  en: { title:'Pulse', hint:'Occasional check-ins while you’re away. Notifications never show the message from your chat.', test:'Try Pulse in the app', enable:'Enable notifications on this browser', disable:'Turn off notifications for this account', active:'Notifications are on for this account.', off:'Notifications are off.', unavailable:'Push isn’t configured. You can still try Pulse here.', unsupported:'This browser doesn’t support push here. You can still try Pulse in the app.', denied:'Notifications weren’t allowed. Check permissions in your browser settings.', in_use:'This browser is linked to another account. Turn off notifications in that account first.', failure:'Couldn’t update notifications. Please try again.', loading:'Checking notifications…', retry:'Check again' },
  ar: { title:'نبض', hint:'نفكّرك بيه من وقت للتاني وإنت بعيد. الإشعار مش بيعرض كلامك في الشات.', test:'جرّب نبض جوه التطبيق', enable:'فعّل الإشعارات على المتصفح ده', disable:'وقّف الإشعارات للحساب ده', active:'الإشعارات شغّالة للحساب ده.', off:'الإشعارات متوقّفة.', unavailable:'الإشعارات الخارجية لسه مش متاحة. ممكن تجرّب نبض هنا.', unsupported:'المتصفح ده مش بيدعم الإشعارات هنا. ممكن تجرّب نبض جوه التطبيق.', denied:'المتصفح ما سمحش بالإشعارات. راجع الأذونات في إعداداته.', in_use:'المتصفح ده مربوط بحساب تاني. وقّف الإشعارات من الحساب التاني الأول.', failure:'ما قدرناش نحدّث الإشعارات. جرّب تاني.', loading:'بنتأكد من الإشعارات…', retry:'تحقّق تاني' },
};

export function PulseSettings({onPulse}: {onPulse: (message:Message) => void}) {
  const {language} = useLanguage();
  const t = copy[language];
  const id = useId();
  const [supported,setSupported] = useState(false);
  const [status,setStatus] = useState<Status | null>(null);
  const [loading,setLoading] = useState(true);
  const [revision,setRevision] = useState(0);
  const [working,setWorking] = useState(false);
  const [error,setError] = useState<PushSetupError['code'] | null>(null);
  const [testing,setTesting] = useState(false);

  useEffect(() => {
    const signal = new AbortController();
    setSupported(window.isSecureContext && 'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window);
    void (async () => {
      try {
        const response = await fetch('/api/push',{signal:signal.signal,cache:'no-store'});
        if (!response.ok) throw new Error('Push status unavailable');
        const config: Status = await response.json();
        if (!signal.signal.aborted) setStatus(config);
      } catch {
        if (!signal.signal.aborted) setError('failure');
      } finally { if (!signal.signal.aborted) setLoading(false); }
    })();
    return () => signal.abort();
  },[revision]);

  async function change(enable: boolean) {
    if (!status || working) return;
    setWorking(true); setError(null);
    try {
      if (enable && status.publicKey && supported) {
        await enableBrowserPush(status.publicKey,{
          permission:() => Notification.permission==='default' ? Notification.requestPermission() : Promise.resolve(Notification.permission),
          async manager() {
            const registration = await navigator.serviceWorker.register('/sw.js');
            if (registration.active) return registration.pushManager;
            const timeout=AbortSignal.timeout(8_000);
            return new Promise<PushManager>((resolve,reject) => {
              const cancel=()=>reject(new PushSetupError('failure'));
              timeout.addEventListener('abort',cancel,{once:true});
              void navigator.serviceWorker.ready.then(ready=>{timeout.removeEventListener('abort',cancel);resolve(ready.pushManager);},reject);
            });
          },
          async save(subscription) {
            const response = await fetch('/api/push/subscribe',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(subscription.toJSON())});
            if (!response.ok) throw new PushSetupError(response.status===409?'in_use':'failure');
          },
        });
      } else if (!enable) {
        const response = await fetch('/api/push/subscribe',{method:'DELETE'});
        if (!response.ok) throw new PushSetupError('failure');
        // Server-side opt-out also works from another device. Don't revoke a different user's browser permission.
      } else return;
      setStatus({...status,active:enable});
    } catch (failure) { setError(failure instanceof PushSetupError ? failure.code : 'failure'); }
    finally { setWorking(false); }
  }

  async function testPulse() {
    setTesting(true);setError(null);
    try {
      const response=await fetch('/api/pulse/test',{method:'POST'});
      if (!response.ok) throw new Error('Pulse unavailable');
      const {hook}:{hook:{message:Message;created:boolean}}=await response.json();
      if (!hook?.message?.id) throw new Error('Pulse unavailable');
      if (hook.created && status?.active && supported && Notification.permission==='granted') {
        void navigator.serviceWorker.getRegistration().then(registration=>registration?.showNotification(language==='ar'?'ظلّي':'Zilli',{
          body:language==='ar'?'افتح ظلّي علشان نطمن عليك.':'Open Zilli for a check-in.',tag:'mared-pulse',icon:'/icons/icon-192.png',lang:language,dir:language==='ar'?'rtl':'ltr',
        })).catch(()=>{});
      }
      onPulse(hook.message);
    } catch {setError('failure');}
    finally {setTesting(false);}
  }

  return <section aria-labelledby={id} aria-busy={working||testing}>
    <h3 id={id}>{language==='ar'?'نبض الرفيق والإشعارات':'Companion Pulse & Notifications'}</h3>
    <p className="hint">{t.hint}</p>
    <div className="actions">
      <button className="secondary" type="button" disabled={testing} onClick={()=>void testPulse()}>{language==='ar'?'جرّب نبضة الآن':'Test a Pulse Hook Now'}</button>
      {status?.active ? <button className="text-button" type="button" disabled={working} onClick={()=>void change(false)}>{t.disable}</button> :
        status?.available && supported && <button className="secondary" type="button" disabled={working} onClick={()=>void change(true)}>{t.enable}</button>}
      {!status && !loading && <button className="text-button" type="button" onClick={()=>{setLoading(true);setError(null);setRevision(value=>value+1);}}>{t.retry}</button>}
    </div>
    <p className="hint" role="status">{error ? t[error] : loading ? t.loading : status?.active ? t.active : !status?.available ? t.unavailable : !supported ? t.unsupported : t.off}</p>
  </section>;
}
