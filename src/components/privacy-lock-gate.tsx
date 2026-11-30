'use client';
import { useRef, useState, useTransition, type ReactNode } from 'react';
import { Delete, Fingerprint, LockKeyhole } from 'lucide-react';
import { verifyPin } from '@/app/actions';
import { beginBiometricUnlock, finishBiometricUnlock } from '@/app/biometrics';
import { isPin, normalizeDigits } from '@/lib/preferences';
import { PublicHeader } from './brand';
import { useLanguage } from './language-provider';

export function PrivacyLockGate({ locked, biometrics, onUnlock, children }: { locked: boolean; biometrics: boolean; onUnlock: () => void; children: ReactNode }) {
  if (!locked) return children;
  return <PinScreen biometrics={biometrics} onUnlock={onUnlock}/>;
}
function PinScreen({ biometrics, onUnlock }: { biometrics: boolean; onUnlock: () => void }) {
  const { copy } = useLanguage();
  const input = useRef<HTMLInputElement>(null);
  const [pin,setPin] = useState('');
  const [feedback,setFeedback] = useState<keyof typeof copy | null>(null);
  const [pending,start] = useTransition();
  function update(value: string) { setPin(normalizeDigits(value).replace(/\D/g,'').slice(0,4)); setFeedback(null); }
  function submit() {
    if (pending || !isPin(pin)) return;
    start(async () => {
      try {
        const result = await verifyPin(pin);
        if (result === 'ok' || result === 'unset') onUnlock();
        else { setPin('');setFeedback(result === 'blocked' ? 'pinBlocked' : result === 'invalid' ? 'pinWrong' : 'failed'); }
      } catch { setFeedback('failed'); }
    });
  }
  function useBiometrics() {
    start(async () => {
      try {
        const { platformAuthenticatorIsAvailable, startAuthentication } = await import('@simplewebauthn/browser');
        if (!(await platformAuthenticatorIsAvailable())) {setFeedback('bioFallback');return;}
        const optionsJSON = await beginBiometricUnlock();
        if (optionsJSON && await finishBiometricUnlock(await startAuthentication({ optionsJSON }))) onUnlock();
        else setFeedback('bioFallback');
      } catch { setFeedback('bioFallback'); }
    });
  }
  return <div className="frame"><PublicHeader label={copy.brand}/><main className="lock-layout"><section className="glass lock-card">
    <span className="brand-mark"><LockKeyhole size={22}/></span><h1>{copy.lockedTitle}</h1><p className="hint">{copy.lockedHint}</p>
    <form className="fields" onSubmit={e => {e.preventDefault();submit();}}>
      <label className="sr-only" htmlFor="unlock-pin">{copy.pin}</label><input id="unlock-pin" className="pin-input" ref={input} inputMode="numeric" type="password" dir="ltr" maxLength={4} autoComplete="off" placeholder="••••" value={pin} onChange={e => update(e.target.value)}/>
      <div className="pinpad" dir="ltr">{['1','2','3','4','5','6','7','8','9',null,'0','delete'].map((n,i) => n === null ? <span key={i}/> : <button type="button" key={i} className="secondary" aria-label={n === 'delete' ? copy.eraseDigit : n} disabled={pending} onClick={() => update(n === 'delete' ? pin.slice(0,-1) : pin+n)}>{n === 'delete' ? <Delete size={18}/> : n}</button>)}</div>
      <button className="primary" disabled={pending || pin.length !== 4}>{pending ? copy.saving : copy.unlock}</button>
      {biometrics && <button className="text-button" type="button" disabled={pending} onClick={useBiometrics}><Fingerprint size={17}/> {copy.bio}</button>}
    </form>{feedback && <p className="hint" role="status">{copy[feedback]}</p>}
  </section></main></div>;
}
