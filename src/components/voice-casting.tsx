import { useId, useLayoutEffect, useRef, useState } from 'react';
import { LoaderCircle, Play, Square } from 'lucide-react';
import type { Gender, Language } from '@/lib/preferences';
import { resolveVoicePreset, voicePresets, type VoicePresetId } from '@/lib/voice/voices';
import { createVoicePreview, type VoicePreviewState } from '@/lib/voice/voice-preview';
import './voice-casting.css';

const labels = {
  ar:{title:'صوت ظلّك',preview:'اسمع عيّنة',stop:'وقّف العيّنة',cancel:'إلغاء التحميل',retry:'اضغط تاني لتشغيل العيّنة',failed:'ما قدرناش نشغّل العيّنة. جرّب تاني.'},
  en:{title:'Your shadow’s voice',preview:'Preview',stop:'Stop preview',cancel:'Cancel loading',retry:'Tap again to play the preview',failed:'Couldn’t play the preview. Try again.'},
} as const;

type Props = {language: Language; gender: Gender; value?: VoicePresetId | null; disabled: boolean; change: (voicePreset: VoicePresetId) => void};

export function VoiceCasting({language,gender,value,disabled,change}: Props) {
  const name = useId();
  const audio = useRef<HTMLAudioElement>(null);
  const player = useRef<ReturnType<typeof createVoicePreview> | null>(null);
  const [state,setState] = useState<VoicePreviewState>(null);
  const copy = labels[language];
  const selected = resolveVoicePreset(gender,value).id;
  useLayoutEffect(() => {
    if (!audio.current) return;
    const current = createVoicePreview({audio:audio.current,onState:setState});
    player.current = current;
    const stop = () => current.clear();
    window.addEventListener('pagehide',stop);
    return () => {
      player.current = null;
      window.removeEventListener('pagehide',stop);
      current.clear(false);
    };
  },[]);
  useLayoutEffect(() => {if (disabled) player.current?.clear();},[disabled]);

  return <fieldset className="voice-casting" disabled={disabled}>
    <legend>{copy.title}</legend>
    <audio hidden ref={audio} playsInline preload="none"/>
    {voicePresets[gender].map(preset => {
      const phase = state?.voicePreset === preset.id ? state.phase : undefined;
      const action = phase === 'playing' ? copy.stop : phase === 'loading' ? copy.cancel : phase === 'retry' ? copy.retry : copy.preview;
      const label = `${action}: ${preset.label[language]}`;
      return <div className="voice-casting-option" key={preset.id}>
        <label><input type="radio" name={name} value={preset.id} checked={preset.id === selected} onChange={()=>change(preset.id)}/>{preset.label[language]}</label>
        <button type="button" className="icon" aria-label={label} title={label} aria-busy={phase === 'loading' || undefined}
          onClick={()=>player.current?.toggle({companionGender:gender,language,voicePreset:preset.id})}>
          {phase === 'loading' ? <LoaderCircle size={16} aria-hidden="true"/>
            : phase === 'playing' ? <Square size={15} aria-hidden="true"/> : <Play size={16} aria-hidden="true"/>}
        </button>
      </div>;
    })}
    <p className="hint voice-casting-status" role="status">{state?.phase === 'failed' || state?.phase === 'retry' ? copy[state.phase] : null}</p>
  </fieldset>;
}
