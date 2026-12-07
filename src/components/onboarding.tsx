'use client';
import { useState, useTransition } from 'react';
import { ArrowRight, Shield } from 'lucide-react';
import { finishOnboarding } from '@/app/actions';
import { NICKNAME_MAX_LENGTH } from '@/lib/auth/nickname';
import { defaultName, isPin, normalizeDigits, validCompanion, type Companion } from '@/lib/preferences';
import { PublicHeader, ZilliLogo } from './brand';
import { CompanionFields } from './companion-fields';
import { CompanionStage } from './companion-stage';
import { useLanguage } from './language-provider';
import { UserGenderField } from './user-gender-field';

export function Onboarding({ initialNickname = '' }: { initialNickname?: string }) {
  const { copy, language, theme } = useLanguage();
  const [step,setStep] = useState(1);
  const [customName,setCustomName] = useState(false);
  const [companion,setCompanion] = useState<Companion>(() => ({ nickname:initialNickname,userGender:'male',name:defaultName('male',language),gender:'male',avatar:'mared_classic',aura:'#6366F1' }));
  const [pin,setPin] = useState('');
  const [feedback,setFeedback] = useState<keyof typeof copy | null>(null);
  const [pending,start] = useTransition();
  const name = customName ? companion.name : defaultName(companion.gender,language);
  const preview = { ...companion, name };
  function save(skip: boolean) {
    if (!skip && !isPin(normalizeDigits(pin))) { setFeedback('pinRule'); return; }
    start(async () => {
      try { const r = await finishOnboarding(preview,{language,theme},skip ? null : pin); setFeedback(r.status === 'invalid' ? 'invalid' : 'failed'); }
      catch { setFeedback('failed'); }
    });
  }
  return <div className="frame"><PublicHeader label={copy.brand}/><main className="onboarding">
    {step >= 2 && <CompanionStage companionName={name} avatarPreset={preview.avatar} auraColor={preview.aura} present={copy.present} moment={copy.avatarPreview}/>}
    <section className="glass setup-card"><div className="inline"><ZilliLogo variant="onboarding"/><span className="eyebrow">{copy.setup} · {copy.step} <bdi>{step} / 3</bdi></span></div>
      <div className="progress" aria-hidden="true">{[1,2,3].map(i => <i key={i} data-done={i <= step}/>)}</div>
      <h1>{step === 1 ? copy.nicknameQuestion : step === 2 ? copy.pickTitle : copy.optionalLock}</h1>
      <p className="hint">{step === 1 ? copy.nicknameHint : step === 2 ? copy.pickHint : copy.pinHint}</p>
      <form key={step} className="fields" onSubmit={e => { e.preventDefault();setFeedback(null);
        if (step === 1) { if (companion.nickname.trim()) setStep(2); else setFeedback('invalid'); }
        else if (step === 2) { if (validCompanion(preview)) setStep(3); else setFeedback('invalid'); }
        else save(false);
      }}>
        {step === 1 && <><label>{copy.nickname}<input dir="auto" name="nickname" required maxLength={NICKNAME_MAX_LENGTH} value={companion.nickname} onChange={e => setCompanion({...companion,nickname:e.target.value})}/></label>
          <UserGenderField value={companion.userGender} onChange={userGender=>setCompanion({...companion,userGender})}/></>}
        {step === 2 && <CompanionFields value={preview} update={setCompanion} keepName={customName} onNameEdit={() => setCustomName(true)}/>}
        {step === 3 && <label>{copy.pin}<input name="pin" type="password" autoComplete="off" dir="ltr" inputMode="numeric" maxLength={4} value={pin} onChange={e => setPin(normalizeDigits(e.target.value).replace(/\D/g,''))}/></label>}
        <div className="actions"><button className="primary" disabled={pending}>{pending ? copy.saving : step === 3 ? copy.finish : copy.next}{step === 3 ? <Shield size={17}/> : <ArrowRight className="forward" size={17}/>}</button>
          {step === 3 && <button className="secondary" type="button" disabled={pending} onClick={() => save(true)}>{copy.skip}</button>}
          {step > 1 && <button className="text-button" type="button" disabled={pending} onClick={() => {setStep(step-1);setFeedback(null);}}>{copy.back}</button>}</div>
      </form>{feedback && <p role="status" className="hint">{copy[feedback]}</p>}
    </section>
  </main></div>;
}
