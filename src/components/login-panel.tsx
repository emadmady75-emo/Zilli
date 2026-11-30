'use client';
import { useEffect, useState, useTransition, type FormEvent } from 'react';
import { ArrowRight, Sparkles } from 'lucide-react';
import { authenticate } from '@/app/actions';
import { PublicHeader, ZilliLogo } from './brand';
import { useLanguage } from './language-provider';

export function LoginPanel({ configured, expired, localPreview }: { configured: boolean; expired: boolean; localPreview: boolean }) {
  const { copy } = useLanguage();
  const [mode, setMode] = useState<'signin'|'signup'>('signin');
  const [feedback, setFeedback] = useState<keyof typeof copy | null>(expired ? 'expired' : null);
  const [interactive, setInteractive] = useState(false);
  const [pending, start] = useTransition();
  useEffect(() => { setInteractive(true); },[]);
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setFeedback(null);
    start(async () => {
      try { const r = await authenticate(mode,form); setFeedback(r.status === 'confirm' ? 'confirmation' : r.status === 'offline' ? 'unavailable' : r.status); }
      catch { setFeedback('failed'); }
    });
  }
  return <div className="frame"><PublicHeader label={copy.brand}/><main className="entry">
    <section className="entry-story">
      <ZilliLogo variant="hero"/>
      <div><span className="eyebrow"><Sparkles size={15}/> {copy.privateSpace}</span><h1>{copy.tagline}</h1><p>{copy.intro}</p></div>
    </section>
    <section className="glass auth-card" aria-labelledby="auth-title"><h2 id="auth-title">{copy[mode]}</h2>
      {localPreview && <p className="hint">{copy.localPreview}</p>}
      <form method="post" onSubmit={submit} className="fields" key={mode}>
        <label>{copy.email}<input autoComplete="email" type="email" name="email" dir="ltr" required maxLength={254}/></label>
        <label>{copy.password}<input type="password" name="password" dir="ltr" autoComplete={mode === 'signin' ? 'current-password' : 'new-password'} required minLength={mode === 'signup' ? 8 : undefined} maxLength={1024}/></label>
        <button className="primary" type="submit" disabled={!interactive || pending || !configured}>{pending ? copy.saving : copy[mode]} <ArrowRight className="forward" size={17}/></button>
      </form>
      <button type="button" className="text-button" disabled={pending} onClick={() => { setMode(mode === 'signin' ? 'signup' : 'signin');setFeedback(null); }}>{mode === 'signin' ? copy.toSignup : copy.toSignin}</button>
      {(!configured || feedback) && <p className="hint" role="status">{!configured ? copy.unavailable : feedback && copy[feedback]}</p>}
    </section>
  </main></div>;
}
