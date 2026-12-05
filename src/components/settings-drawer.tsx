'use client';
import { useEffect, useId, useRef, useState, useTransition, type FormEvent } from 'react';
import { Fingerprint, LockKeyhole, X } from 'lucide-react';
import { changePin, saveCompanion, signOut, wipeMemory } from '@/app/actions';
import { beginEnrollment, disableBiometrics, finishEnrollment } from '@/app/biometrics';
import { normalizeDigits } from '@/lib/preferences';
import { normalizePersonalityTuner, personalityAxes, type CompanionWithPersonality } from '@/lib/personality';
import { findVoicePreset } from '@/lib/voice/voices';
import { CompanionFields } from './companion-fields';
import { VoiceCasting } from './voice-casting';
import { PreferencesControls, useLanguage } from './language-provider';
import { UserGenderField } from './user-gender-field';

import { PulseSettings } from './pulse-settings';
import { SoulBackup } from './soul-backup';
import type { Message } from '@/lib/supabase/types';
import './personality-controls.css';

const tunerLabels = {
  en:{title:'Personality tuner',motion:'Reduce companion motion',motionHint:'Pause blinking, floating and other stage animations.',
    mood:['Mood','Calm','Playful'],honesty:['Honesty','Tactful','Direct'],replyLength:['Reply length','Brief','Detailed']},
  ar:{title:'اضبط الشخصية',motion:'قلّل حركة ظلّك',motionHint:'وقّف الرمش والتمايل وباقي المؤثرات المتحركة في واجهة ظلّك.',
    mood:['المزاج','هادي','مرح'],honesty:['الصراحة','بلطف','مباشر'],replyLength:['طول الرد','مختصر','مفصّل']},
} as const;

export function SettingsDrawer({ saved, hasPin, biometrics, onBio, close, preview, onSave, onPin, onWipe, privacyFirst, onLock, lockDisabled, providerLabel, lastModel, onPulse, onMirror }: {
  saved: CompanionWithPersonality; hasPin: boolean; close: () => void; preview: (c: CompanionWithPersonality) => void; onSave: (c: CompanionWithPersonality) => void;
  onPin: (enabled: boolean) => void; biometrics: boolean; onBio: (enabled: boolean) => void; onWipe: () => void; privacyFirst: boolean;
  onLock: () => void; lockDisabled: boolean; providerLabel:string|null; lastModel?:string; onPulse:(message:Message)=>void; onMirror:()=>void;
}) {
  const { copy,language } = useLanguage();
  const tunerCopy = tunerLabels[language];
  const tunerId = useId();
  const drawer = useRef<HTMLDialogElement>(null);
  const confirm = useRef<HTMLDialogElement>(null);
  const privacy = useRef<HTMLElement>(null);
  const [draft,setDraft] = useState(saved);
  const [notice,setNotice] = useState<keyof typeof copy | null>(null);
  const [pending,start] = useTransition();
  const tuned = normalizePersonalityTuner(draft.personalityTuner);
  useEffect(() => {
    if (!drawer.current?.open) drawer.current?.showModal();
    if (privacyFirst) {
      privacy.current?.scrollIntoView({block:'start'});
      privacy.current?.focus({preventScroll:true});
    }
  },[privacyFirst]);
  function openPrivacy() {
    if (hasPin) onLock();
    else {
      privacy.current?.scrollIntoView({block:'start'});
      privacy.current?.focus({preventScroll:true});
    }
  }
  function update(c: CompanionWithPersonality) {
    const next = {...c,voicePreset:findVoicePreset(c.gender,c.voicePreset)?.id ?? null};
    setDraft(next); preview(next);
  }
  function save(e: FormEvent) {
    e.preventDefault();setNotice(null);
    start(async () => {
      try {
        const c = {...draft,nickname:draft.nickname.trim(),name:draft.name.trim(),personalityTuner:tuned,reducedMotion:draft.reducedMotion===true,surpriseVoiceNotes:draft.surpriseVoiceNotes??true};
        const r = await saveCompanion(c);
        if (r.status === 'ok') { setDraft(c);onSave(c);setNotice('saved'); }
        else setNotice(r.status === 'invalid' ? 'invalid' : 'failed');
      } catch { setNotice('failed'); }
    });
  }
  function change(form: HTMLFormElement, disable: boolean) {
    const values = new FormData(form);
    const current = hasPin ? String(values.get('current') ?? '') : null;
    const next = disable ? null : String(values.get('next') ?? '');
    if ((current !== null && !/^\d{4}$/.test(normalizeDigits(current))) || (next !== null && !/^\d{4}$/.test(normalizeDigits(next)))) {setNotice('pinRule');return;}
    start(async () => {
      try {
        const r = await changePin(current,next);
        if (r === 'ok') { form.reset();onPin(!disable);setNotice('pinChanged'); }
        else setNotice(r === 'blocked' ? 'pinBlocked' : r === 'invalid' ? 'pinWrong' : 'failed');
      } catch { setNotice('failed'); }
    });
  }
  function toggleBiometrics(form: HTMLFormElement) {
    const pin = normalizeDigits(String(new FormData(form).get('biometricPin') ?? ''));
    if (!/^\d{4}$/.test(pin)) {setNotice('pinRule');return;}
    start(async () => {
      try {
        let verdict;
        if (biometrics) verdict = await disableBiometrics(pin);
        else {
          const { platformAuthenticatorIsAvailable, startRegistration } = await import('@simplewebauthn/browser');
          if (!(await platformAuthenticatorIsAvailable())) {setNotice('bioFallback');return;}
          const optionsJSON = await beginEnrollment();
          if (!optionsJSON) {setNotice('bioFallback');return;}
          verdict = await finishEnrollment(await startRegistration({optionsJSON}),pin);
        }
        if (verdict === 'ok') {form.reset();onBio(!biometrics);setNotice('bioDone');}
        else setNotice(verdict === 'blocked' ? 'pinBlocked' : verdict === 'invalid' ? 'pinWrong' : 'bioFallback');
      } catch { setNotice('bioFallback'); }
    });
  }
  return <><dialog ref={drawer} className="drawer glass" aria-labelledby="settings-title" onCancel={e => { e.preventDefault();if (!pending) close(); }}>
    <header className="drawer-header"><h2 id="settings-title">{copy.settings}</h2><button className="icon" type="button" disabled={pending} aria-label={copy.close} onClick={close}><X size={19}/></button></header>
    <section><h3>{copy.appearance}</h3><div className="drawer-quick-actions"><PreferencesControls/>
      <button className="secondary drawer-quick-lock" type="button" onClick={openPrivacy} disabled={pending||lockDisabled}><LockKeyhole size={17} aria-hidden="true"/>{copy.lock}</button>
    </div></section>
    <section><h3>{copy.companion}</h3><form className="fields" onSubmit={save}>
      <label>{copy.nickname}<input dir="auto" required maxLength={60} value={draft.nickname} onChange={e => update({...draft,nickname:e.target.value})}/></label>
      <UserGenderField value={draft.userGender} onChange={userGender=>update({...draft,userGender})}/>
      <CompanionFields value={draft} update={update} keepName/>
      <VoiceCasting key={`${draft.gender}:${language}`} language={language} gender={draft.gender} value={draft.voicePreset}
        disabled={pending} change={voicePreset=>update({...draft,voicePreset})}/>
      <fieldset data-personality-controls disabled={pending}>
        <legend>{tunerCopy.title}</legend>
        {personalityAxes.map(axis=>{
          const id=`${tunerId}-${axis}`;
          const [label,low,high]=tunerCopy[axis];
          return <div className="tuner-axis" key={axis}>
            <div className="tuner-label"><label htmlFor={id}>{label}</label><span aria-hidden="true">{tuned[axis].toLocaleString(language==='ar'?'ar-EG':'en')}</span></div>
            <input id={id} name={axis} type="range" min={0} max={100} step={1} value={tuned[axis]}
              aria-describedby={`${id}-ends`} onChange={e=>update({...draft,personalityTuner:{...tuned,[axis]:e.currentTarget.valueAsNumber}})}/>
            <div id={`${id}-ends`} className="tuner-ends"><span>{low}</span><span>{high}</span></div>
          </div>;
        })}
        <label className="tuner-motion"><input type="checkbox" name="reducedMotion" checked={draft.reducedMotion===true}
          aria-describedby={`${tunerId}-motion`} onChange={e=>update({...draft,reducedMotion:e.currentTarget.checked})}/>{tunerCopy.motion}</label>
        <p className="hint" id={`${tunerId}-motion`}>{tunerCopy.motionHint}</p>
        <label className="tuner-motion"><input type="checkbox" name="surpriseVoiceNotes" checked={draft.surpriseVoiceNotes??true}
          onChange={e=>update({...draft,surpriseVoiceNotes:e.currentTarget.checked})}/>
          {language==='ar'?'فويس نوت مفاجئ من ظلّك':'Surprise voice notes from Zilli'}
        </label>
      </fieldset>
      <button className="primary" disabled={pending}>{copy.save}</button>
    </form></section>
    <section ref={privacy} tabIndex={-1} aria-labelledby="settings-privacy-title"><h3 id="settings-privacy-title">{copy.privacy}</h3><p className="hint">{copy.pinHint}</p>
      <form key={String(hasPin)} className="fields" onSubmit={e => {e.preventDefault();change(e.currentTarget,false);}}>
        {hasPin && <label>{copy.currentPin}<input type="password" name="current" dir="ltr" autoComplete="off" inputMode="numeric" maxLength={4}/></label>}
        <label>{copy.newPin}<input type="password" name="next" dir="ltr" autoComplete="off" inputMode="numeric" maxLength={4}/></label>
        <div className="actions"><button className="secondary" disabled={pending}>{hasPin ? copy.pinChange : copy.pinSet}</button>
          {hasPin && <button className="text-button" type="button" disabled={pending} onClick={e => { if (e.currentTarget.form) change(e.currentTarget.form,true); }}>{copy.pinDisable}</button>}</div>
      </form>
      {hasPin && <form className="fields bio-controls" onSubmit={e => {e.preventDefault();toggleBiometrics(e.currentTarget);}}>
        <p className="hint inline"><Fingerprint size={16}/> {copy.bioHint}</p>
        <label>{copy.currentPin}<input type="password" name="biometricPin" dir="ltr" autoComplete="off" inputMode="numeric" maxLength={4}/></label>
        <button className="secondary" type="submit" disabled={pending}>{biometrics ? copy.bioDisable : copy.bioEnable}</button>
      </form>}
    </section>
    <SoulBackup hasPin={hasPin}/>
    <section><h3>{copy.danger}</h3><button className="danger" type="button" disabled={pending} onClick={() => confirm.current?.showModal()}>{copy.wipe}</button></section>
    <section><button className="text-button" type="button" disabled={pending} onClick={() => start(async () => {try {await signOut();setNotice('failed');} catch {setNotice('failed');}})}>{copy.signout}</button></section>
    <section><button className="secondary" type="button" onClick={onMirror}>{copy.memoryMirror}</button></section>
    <PulseSettings onPulse={onPulse}/>
    <section className="provider-info" aria-labelledby="provider-info-title"><h3 id="provider-info-title">{copy.providerTitle}</h3><p className="hint">{providerLabel?<><bdi>{providerLabel}</bdi> · {copy.providerNote}</>:copy.providerNotConfigured}</p>{lastModel&&<p className="hint">{copy.lastModel}: <bdi>{lastModel}</bdi></p>}</section>
    {notice && <p className="drawer-notice" role="status">{copy[notice]}</p>}
  </dialog>
  <dialog ref={confirm} className="glass confirm" aria-labelledby="wipe-title" onCancel={e => {if (pending) e.preventDefault();}}>
    <h2 id="wipe-title">{copy.wipe}</h2><p className="hint">{copy.wipeHint}</p><div className="actions">
      <button type="button" className="secondary" disabled={pending} onClick={() => confirm.current?.close()} autoFocus>{copy.cancel}</button>
      <button type="button" className="danger" disabled={pending} onClick={() => start(async () => {
        try { const result = await wipeMemory(); if (result.status === 'ok') { onWipe();setNotice('wipeDone'); } else setNotice('failed'); }
        catch { setNotice('failed'); } finally { confirm.current?.close(); }
      })}>{copy.wipe}</button>
    </div>
  </dialog></>;
}
