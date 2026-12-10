'use client';

import { AudioLines, Captions, Hand, Headphones, Mic, MicOff, Phone, PhoneOff, Play, Square, Volume2, X } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { AvatarArt, auraStyle } from './companion-stage';
import { initialCallState, VoiceCallSession, type CallCaption, type CallState } from '@/lib/voice/client-call';
import { useWakeLock } from '@/lib/voice/useWakeLock';
import type { VoiceIssue, VoiceProvider } from '@/lib/voice/client-api';
import type { Aura, Avatar } from '@/lib/preferences';
import type { Message } from '@/lib/supabase/types';
import styles from './voice-call.module.css';

export type VoiceCallProps = {
  language: 'ar' | 'en';
  name: string;
  gender: 'male' | 'female';
  avatar: Avatar;
  aura: Aura;
  reducedMotion?: boolean;
  onClose: () => void;
  onMessages: (messages: Message[]) => void;
  onSpaceTaskChange?: (spaceId:string) => void;
};

const COPY = {
  en: {
    title: 'Voice call', close: 'Close call', start: 'Start call', hangUp: 'End call',
    ready: 'Talk with your shadow, without typing.', permission: 'Your browser will ask to use your microphone.',
    iosPermissionTip: 'Asked for mic permission every time on iPhone?',
    iosPermissionSite: 'In Safari, open the Page Menu → Website Settings → Microphone → Allow for this site only.',
    iosPermissionGlobal: 'Changing Settings → Safari → Microphone → Allow applies to all sites. On newer iOS versions, Safari is under Apps.',
    starting: 'Connecting your microphone…', listening: 'Listening…', thinking: 'Thinking…', speaking: 'Speaking…', muted: 'Microphone muted',
    manualReady: 'Ready to listen', recording: 'Recording…', talk: 'Tap to talk', send: 'Send recording', interrupt: 'Interrupt & talk', interruptMuted: 'Stop speaking',
    playbackReady: 'Tap to hear the reply', play: 'Play reply', resume: 'Resume audio', resumeHint: 'Tap to restore call audio',
    auto: 'Auto-listen', manual: 'Manual mode', automaticHint: 'Pause when you’re done and your message will send.',
    mute: 'Mute mic', captions: 'Captions', captionsEmpty: 'Captions will appear here as you talk.',
    speaker: 'Speaker', quiet: 'Private',
    iosQuietHint: 'Private lowers the volume. To change the output, use Control Center or Bluetooth.',
    voiceEngine: 'Voice engine',
    liveTools: 'Live tools', noLiveToolCalls: 'No calls yet',
    you: 'You', sources: 'Sources', elapsed: 'Call duration', controls: 'Call controls',
  },
  ar: {
    title: 'وضع المكالمة', close: 'اقفل المكالمة', start: 'بدء المكالمة', hangUp: 'إنهاء المكالمة',
    ready: 'اتكلم مع ظلّك من غير كتابة.', permission: 'المتصفح هيطلب إذن استخدام الميكروفون.',
    iosPermissionTip: 'بيطلب الإذن كل مرة على آيفون؟',
    iosPermissionSite: 'في Safari، افتح قائمة الصفحة ← إعدادات الموقع ← الميكروفون ← السماح للموقع ده بس.',
    iosPermissionGlobal: 'الإعدادات ← Safari ← الميكروفون ← السماح (Allow) بيأثر على كل المواقع. في الإصدارات الأحدث، Safari موجود تحت التطبيقات.',
    starting: 'بنوصّل الميكروفون…', listening: 'بسمعك…', thinking: 'بفكّر…', speaking: 'بتكلّم…', muted: 'الميكروفون مكتوم',
    manualReady: 'جاهز أسمعك', recording: 'بسجّل…', talk: 'اضغط واتكلم', send: 'ابعت التسجيل', interrupt: 'قاطِع واتكلم', interruptMuted: 'وقّف الرد الصوتي',
    playbackReady: 'اضغط عشان تسمع الرد', play: 'شغّل الرد', resume: 'رجّع صوت المكالمة', resumeHint: 'اضغط عشان ترجع صوت المكالمة',
    auto: 'استماع تلقائي', manual: 'وضع يدوي', automaticHint: 'لما تخلص كلام، اسكت شوية عشان رسالتك تتبعت.',
    mute: 'كتم الميكروفون', captions: 'الترجمة', captionsEmpty: 'الكلام هيظهر هنا أثناء المكالمة.',
    speaker: 'سبيكر', quiet: 'وضع خاص',
    iosQuietHint: 'الوضع الخاص بيوطّي الصوت. لتغيير مخرج الصوت استخدم مركز التحكم أو البلوتوث.',
    voiceEngine: 'مصدر الصوت',
    liveTools: 'أدوات المكالمة', noLiveToolCalls: 'لسه مفيش طلبات',
    you: 'أنت', sources: 'المصادر', elapsed: 'مدة المكالمة', controls: 'أدوات المكالمة',
  },
} as const;
const PROVIDER_LABELS: Record<VoiceProvider, { en: string; ar: string }> = {
  gemini_live: { en: 'Voice: gemini_live', ar: 'الصوت: gemini_live' },
  gemini_tts: { en: 'Gemini TTS', ar: 'Gemini TTS' },
  elevenlabs: { en: 'ElevenLabs', ar: 'ElevenLabs' },
  edge_tts: { en: 'Edge TTS', ar: 'Edge TTS' },
  browser_fallback: { en: 'Browser voice', ar: 'صوت المتصفح' },
};
const ISSUES: Record<VoiceIssue, { en: string; ar: string }> = {
  microphone: { en: 'Couldn’t access the microphone. Check your browser permission and try again.', ar: 'مقدرناش نستخدم الميكروفون. راجع إذن المتصفح وجرّب تاني.' },
  unsupported: { en: 'Voice calls need a supported browser and a secure connection.', ar: 'المكالمات محتاجة متصفح بيدعم الصوت واتصال آمن.' },
  recording: { en: 'Couldn’t capture that turn. Try again or switch to manual mode.', ar: 'التسجيل ماكملش. جرّب تاني أو اختار الوضع اليدوي.' },
  clip: { en: 'That recording was too large. Try a shorter message.', ar: 'التسجيل حجمه كبير. جرّب رسالة أقصر.' },
  transcribe: { en: 'Couldn’t transcribe that turn. Try saying it again.', ar: 'معرفناش نحوّل التسجيل لنص. جرّب تقولها تاني.' },
  private: { en: 'Private vault requests are only available in text chat.', ar: 'طلبات الخزنة متاحة بس في الشات المكتوب.' },
  reply: { en: 'Couldn’t get a reply just now. You can keep talking or return to chat.', ar: 'الرد موصلش دلوقتي. ممكن تكمّل كلام أو ترجع للشات.' },
  setup: { en: 'Your message reached the app, but voice calls aren’t set up on the database yet. Use text chat for now.', ar: 'كلامك وصل للتطبيق، لكن قاعدة البيانات لسه مش مهيّأة للمكالمات. استخدم الشات الكتابي مؤقتًا.' },
  playback: { en: 'Audio playback wasn’t available. The reply is in captions.', ar: 'الصوت مشتغلش. تقدر تقرا الرد في الترجمة.' },
};
const BARS = [0, 1, 2, 3, 4, 5, 6];

function CallTimer({ startedAt, label }: { startedAt: number | null; label: string }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (startedAt === null) return;
    const refresh = () => setSeconds(Math.max(0, Math.floor((performance.now() - startedAt) / 1000)));
    refresh();
    const timer = window.setInterval(refresh, 250);
    return () => window.clearInterval(timer);
  }, [startedAt]);
  const elapsed = startedAt === null ? 0 : seconds;
  const digits = `${String(Math.floor(elapsed / 60)).padStart(2, '0')}:${String(elapsed % 60).padStart(2, '0')}`;
  return <span className={styles.timer} role="timer" aria-label={label} aria-live="off" dir="ltr">{digits}</span>;
}

export function VoiceCall({ language, name, gender, avatar, aura, reducedMotion = false, onClose, onMessages, onSpaceTaskChange }: VoiceCallProps) {
  const copy = COPY[language];
  const labelId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const audio = useRef<HTMLAudioElement>(null);
  const pulse = useRef<HTMLDivElement>(null);
  const startButton = useRef<HTMLButtonElement>(null);
  const endButton = useRef<HTMLButtonElement>(null);
  const session = useRef<VoiceCallSession | null>(null);
  const motionAllowed = useRef(false);
  const callbacks = useRef({ onClose, onMessages, onSpaceTaskChange });
  const [state, setState] = useState<CallState>(initialCallState);
  const [audioKey, setAudioKey] = useState(0);
  const [captions, setCaptions] = useState(false);
  const [caption, setCaption] = useState<CallCaption | null>(null);
  const [micGranted, setMicGranted] = useState(false);
  const [ios, setIOS] = useState(false);
  const active = state.startedAt !== null;
  const canInterrupt = state.phase === 'speaking' || state.fillerPlaying;
  const canTalk = active && state.phase === 'listening' && state.mode === 'manual' && !state.muted;
  useWakeLock(state.phase !== 'ready');

  useEffect(() => {
    setIOS(/iPhone|iPad|iPod/i.test(navigator.userAgent) ||
      (/Macintosh/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1));
    let stale = false;
    let status: PermissionStatus | undefined;
    const sync = () => setMicGranted(status?.state === 'granted');
    void (async () => {
      try {
        const permission = await navigator.permissions?.query({ name: 'microphone' });
        if (!permission || stale) return;
        status = permission;
        status.addEventListener('change', sync);
        sync();
      } catch { /* Some browsers expose Permissions but do not support the microphone descriptor. */ }
    })();
    return () => {
      stale = true;
      status?.removeEventListener('change', sync);
    };
  }, []);

  useLayoutEffect(() => { callbacks.current = { onClose, onMessages, onSpaceTaskChange }; }, [onClose, onMessages, onSpaceTaskChange]);
  useLayoutEffect(() => {
    const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
    const updateMotion = () => {
      motionAllowed.current = !reducedMotion && !preference.matches;
      if (!motionAllowed.current) pulse.current?.style.removeProperty('--voice-level');
    };
    updateMotion();
    preference.addEventListener('change', updateMotion);
    return () => preference.removeEventListener('change', updateMotion);
  }, [reducedMotion]);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    startButton.current?.focus();
    const forceClose = () => {
      session.current?.dispose();
      session.current = null;
      callbacks.current.onClose();
    };
    window.addEventListener('pagehide', forceClose);
    return () => {
      window.removeEventListener('pagehide', forceClose);
      session.current?.dispose();
      session.current = null;
      element.close();
    };
  }, []);

  function updateState(next: CallState) {
    if (next.phase === 'ready') {
      session.current = null;
      setAudioKey(key => key + 1); // a media element can only be sourced by one AudioContext
      setCaption(null);
      if (pulse.current) pulse.current.style.removeProperty('--voice-level');
    }
    if (next.issue === 'playback') setCaptions(true);
    setState(next);
  }
  function start() {
    if (!audio.current || session.current) return;
    const next = new VoiceCallSession({ audio: audio.current, language, gender,
      onState: updateState, onCaption: setCaption, onMessage: message => callbacks.current.onMessages([message]),
      onSpaceTaskChange: id => callbacks.current.onSpaceTaskChange?.(id),
      onLevel: level => {
        // Write one compositor-only input without re-rendering the UI at audio frame rate.
        const style = pulse.current?.style;
        if (!motionAllowed.current || !style) return;
        const value = level.toFixed(3);
        if (style.getPropertyValue('--voice-level') !== value) style.setProperty('--voice-level', value);
      },
    });
    session.current = next;
    void next.start();
    endButton.current?.focus();
  }
  function hangUp() {
    const current = session.current;
    session.current = null;
    const { onClose: close, onMessages: append } = callbacks.current;
    if (current) void current.hangUp().then(message => { if (message) append([message]); }).catch(() => {});
    close();
  }

  const status = state.needsAudioResume && active ? copy.resumeHint
    : state.needsPlaybackTap ? copy.playbackReady
    : state.phase === 'listening'
    ? state.muted ? copy.muted : state.mode === 'manual' ? (state.recording ? copy.recording : copy.manualReady) : copy.listening
    : copy[state.phase];
  const interruptLabel = state.muted ? copy.interruptMuted : copy.interrupt;

  return <dialog ref={dialog} className={styles.dialog} style={auraStyle(aura)} dir={language === 'ar' ? 'rtl' : 'ltr'} lang={language}
    aria-labelledby={labelId} data-zilli-voice-call="" data-reduced-motion={reducedMotion} data-phase={state.phase}
    onCancel={event => { event.preventDefault(); hangUp(); }}>
    <audio key={audioKey} ref={audio} preload="none" aria-hidden="true" />
    <div className={styles.frame}>
      <div className={styles.top}>
        <div className={styles.eyebrow} id={labelId}><Phone size={15} aria-hidden="true" />{copy.title}</div>
        <button ref={endButton} type="button" className={styles.close} aria-label={copy.close} onClick={hangUp}>
          {active ? <PhoneOff size={19} aria-hidden="true" /> : <X size={21} aria-hidden="true" />}
        </button>
      </div>

      <div className={styles.stage} ref={pulse}>
        <div className={styles.orbit}>
          <span className={styles.glow} aria-hidden="true" />
          <span className={styles.outerRing} aria-hidden="true" />
          <span className={styles.innerRing} aria-hidden="true" />
          {canInterrupt
            ? <button type="button" className={styles.portrait} onClick={() => session.current?.interrupt()} aria-label={interruptLabel}><AvatarArt preset={avatar} /></button>
            : <div className={styles.portrait} aria-hidden="true"><AvatarArt preset={avatar} /></div>}
        </div>
        <h1 className={styles.name}><bdi>{name}</bdi></h1>
        <div className={styles.presence}>
          <span role="status" className={styles.status}><i aria-hidden="true" />{status}</span>
          <CallTimer label={copy.elapsed} startedAt={state.startedAt} />
        </div>
        <div className={styles.wave} aria-hidden="true">{BARS.map(i => <i key={i} />)}</div>
      </div>

      <div className={styles.bottom}>
        {state.issue && <div className={styles.issue} role="status">{ISSUES[state.issue][language]}</div>}
        {!active && <div className={styles.startArea}>
          {state.phase === 'ready' && <button ref={startButton} type="button" className={styles.primary} onClick={start}><Phone size={19} aria-hidden="true" />{copy.start}</button>}
          {state.phase === 'ready' && !micGranted && <small>{copy.permission}</small>}
          {state.phase === 'ready' && ios && <details className={styles.permissionTip}>
            <summary>{copy.iosPermissionTip}</summary>
            <p>{copy.iosPermissionSite}</p><p>{copy.iosPermissionGlobal}</p>
          </details>}
        </div>}
        {active && <>
          {captions && <div className={styles.captions} aria-label={copy.captions} role="region" tabIndex={0}>
            <div role="status">
              {caption ? <>
                <strong><bdi>{caption.role === 'user' ? copy.you : name}</bdi></strong>
                {caption.role === 'assistant' && state.provider && state.provider !== 'gemini_live' && <small className={styles.provider} title={copy.voiceEngine}>
                  <bdi>{PROVIDER_LABELS[state.provider][language]}</bdi>
                </small>}
                <p dir="auto">{caption.text}</p>
              </> : <p>{copy.captionsEmpty}</p>}
              {state.provider === 'gemini_live' && <small className={styles.provider} title={copy.voiceEngine}><bdi>{PROVIDER_LABELS.gemini_live[language]}</bdi></small>}
              {state.provider === 'gemini_live' && <small className="block truncate" data-live-tool-diagnostic>
                {copy.liveTools}: {state.toolDiagnostic ? <bdi>{state.toolDiagnostic.action ?? state.toolDiagnostic.tool} · {state.toolDiagnostic.outcome}</bdi> : copy.noLiveToolCalls}
              </small>}
            </div>
            {!!caption?.sources?.length && <ul aria-label={copy.sources}>
              {caption.sources.map(source => <li key={source.url}><a href={source.url} target="_blank" rel="noopener noreferrer"><bdi>{source.title}</bdi></a></li>)}
            </ul>}
          </div>}
          <div className={styles.action}>
            {state.needsPlaybackTap || state.needsAudioResume ? <button type="button" className={styles.primary} onClick={() => session.current?.allowPlayback()}><Play size={18} aria-hidden="true" />{state.needsAudioResume ? copy.resume : copy.play}</button>
              : canInterrupt ? <button type="button" className={styles.primary} onClick={() => session.current?.interrupt()}><Hand size={18} aria-hidden="true" />{interruptLabel}</button>
              : canTalk ? <button type="button" data-recording={state.recording} className={styles.primary} onClick={() => session.current?.manualTalk()}>
                {state.recording ? <Square size={16} aria-hidden="true" /> : <Mic size={18} aria-hidden="true" />}{state.recording ? copy.send : copy.talk}
              </button> : state.phase === 'listening' && !state.muted ? <small>{copy.automaticHint}</small> : null}
          </div>
          <div className={styles.controls} role="group" aria-label={copy.controls}>
            <button type="button" className={styles.control} aria-pressed={state.muted} onClick={() => session.current?.setMuted(!state.muted)}>
              {state.muted ? <MicOff size={20} aria-hidden="true" /> : <Mic size={20} aria-hidden="true" />}<span>{copy.mute}</span>
            </button>
            <button type="button" className={styles.control} aria-pressed={captions} onClick={() => setCaptions(show => !show)}>
              <Captions size={20} aria-hidden="true" /><span>{copy.captions}</span>
            </button>
            <button type="button" className={styles.control} aria-label={copy.manual} aria-pressed={state.mode === 'manual'}
              onClick={() => session.current?.setMode(state.mode === 'auto' ? 'manual' : 'auto')}>
              {state.mode === 'auto' ? <AudioLines size={20} aria-hidden="true" /> : <Hand size={20} aria-hidden="true" />}
              <span>{state.mode === 'auto' ? copy.auto : copy.manual}</span>
            </button>
            <button type="button" className={styles.control} aria-pressed={state.privateOutput} onClick={() => session.current?.setPrivateOutput(!state.privateOutput)}>
              {state.privateOutput ? <Headphones size={20} aria-hidden="true" /> : <Volume2 size={20} aria-hidden="true" />}
              <span>{state.privateOutput ? copy.quiet : copy.speaker}</span>
            </button>
            <button type="button" className={styles.hangUp} onClick={hangUp}><PhoneOff size={22} aria-hidden="true" /><span>{copy.hangUp}</span></button>
          </div>
          {ios && state.privateOutput && <small className={styles.quietHint}>{copy.iosQuietHint}</small>}
        </>}
      </div>
    </div>
  </dialog>;
}
