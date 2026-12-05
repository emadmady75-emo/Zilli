import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { LoaderCircle, Square, Volume2 } from 'lucide-react';
import type { Language } from '@/lib/preferences';
import { createMessageListenSession, type MessageListenInput, type MessageListenPhase, type MessageListenState } from '@/lib/voice/listen-session';

export const messageListenCopy = {
  en: {listen:'Listen to message', loading:'Cancel audio loading', stop:'Stop listening', retry:'Tap to play audio', failed:'Couldn’t play this message. Try again.'},
  ar: {listen:'اسمعها', loading:'إلغاء تحميل الصوت', stop:'وقّف الصوت', retry:'اضغط لتشغيل الصوت', failed:'ما قدرناش نشغّل الرسالة دي. جرّب تاني.'},
};

type ListenControl = {phase?: MessageListenPhase; disabled: boolean; reducedMotion?: boolean; canPause?:boolean; onClick: () => void};
export type { ListenControl };

export function MessageListenButton({language, phase, disabled, reducedMotion, onClick}: ListenControl & {language: Language}) {
  const copy = messageListenCopy[language];
  const label = phase === 'playing' ? copy.stop : phase === 'loading' ? copy.loading : phase === 'retry' ? copy.retry : copy.listen;
  return <button className="message-listen-trigger" type="button" data-listen-phase={phase} data-reduced-motion={reducedMotion||undefined}
    aria-label={label} title={label} aria-busy={phase === 'loading'||undefined} disabled={disabled} onClick={onClick}>
    {phase === 'loading' ? <LoaderCircle size={16} aria-hidden="true"/> : phase === 'playing' ? <Square size={14} aria-hidden="true"/> : <Volume2 size={16} aria-hidden="true"/>}
  </button>;
}

export function useMessageListen(scope: string, voicePreset: string, language: Language, blocked: boolean) {
  const audio = useRef<HTMLAudioElement>(null);
  const session = useRef<ReturnType<typeof createMessageListenSession> | null>(null);
  const [state, setState] = useState<MessageListenState>(null);
  useLayoutEffect(() => {
    const player = audio.current;
    if (!player) return;
    player.setAttribute('playsinline', '');
    const current = createMessageListenSession({audio: player, onState: setState,
      speak: ({text, language}, {start, end, fail}) => {
        const synth = window.speechSynthesis;
        if (!synth || typeof SpeechSynthesisUtterance === 'undefined') return null;
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.lang = language === 'ar' ? 'ar-EG' : 'en-US';
        const local = synth.getVoices().filter(voice => voice.localService);
        utterance.voice = local.find(voice => voice.lang.toLowerCase() === utterance.lang.toLowerCase()) ??
          local.find(voice => voice.lang.toLowerCase().split(/[-_]/)[0] === language) ?? null;
        utterance.onstart = start;
        utterance.onend = end;
        utterance.onerror = fail;
        synth.speak(utterance);
        return () => {
          utterance.onstart = utterance.onend = utterance.onerror = null;
          synth.cancel();
        };
      },
    });
    session.current = current;
    const clear = () => current.shutdown();
    window.addEventListener('pagehide', clear);
    return () => {
      session.current = null;
      window.removeEventListener('pagehide', clear);
      current.shutdown(false);
    };
  }, []);
  useLayoutEffect(() => {session.current?.shutdown();}, [scope]);
  useLayoutEffect(() => {session.current?.stop();}, [voicePreset, language, blocked]);
  const stop = useCallback(() => {session.current?.stop();}, []);
  const clear = useCallback(() => {session.current?.shutdown();}, []);
  return {audio, state, stop, clear, toggle: (input: MessageListenInput) => {if (!blocked) session.current?.toggle(input);}};
}
