import { useEffect, useId, useState, type ReactNode } from 'react';
import { LoaderCircle, Pause, Play, Square } from 'lucide-react';
import type { Language } from '@/lib/preferences';
import type { ListenControl } from './message-listen';
import { formatVoiceNoteTime, VoiceNoteWave } from './voice-note-wave';
import './voice-notes.css';

export const voiceNoteBadge={en:'Voice note',ar:'فويس نوت'};
const labels={
  en:{play:'Play voice note',pause:'Pause voice note',resume:'Resume voice note',stop:'Stop voice note',loading:'Cancel voice note loading',retry:'Tap to play voice note',show:'Show text',hide:'Hide text',unknown:'Duration unavailable'},
  ar:{play:'شغّل الفويس نوت',pause:'وقّف الفويس نوت مؤقتًا',resume:'كمّل الفويس نوت',stop:'وقّف الفويس نوت',loading:'إلغاء تحميل الفويس نوت',retry:'اضغط لتشغيل الفويس نوت',show:'عرض النص',hide:'إخفاء النص',unknown:'المدة مش متاحة'},
};

export function VoiceNotePlayer({language,listen,duration,children}:{language:Language;listen?:ListenControl;duration?:number;children:ReactNode}) {
  const [shown,setShown]=useState(false);
  const [lastDuration,setLastDuration]=useState<number>();
  useEffect(()=>{
    if(duration!==undefined||listen?.phase==='playing')setLastDuration(duration);
  },[duration,listen?.phase]);
  const transcriptId=useId(),copy=labels[language];
  const playing=listen?.phase==='playing',loading=listen?.phase==='loading';
  const label=playing?(listen?.canPause?copy.pause:copy.stop):loading?copy.loading:listen?.phase==='paused'?copy.resume:listen?.phase==='retry'?copy.retry:copy.play;
  const Icon=loading?LoaderCircle:playing?(listen?.canPause?Pause:Square):Play;
  const seconds=listen?.phase?duration:duration??lastDuration;
  return <div className="voice-note-player" data-phase={listen?.phase} data-reduced-motion={listen?.reducedMotion||undefined}>
    <div className="voice-note-playback">
      <button type="button" className="voice-note-play" disabled={!listen||listen.disabled} aria-label={label} title={label} aria-busy={loading||undefined} onClick={listen?.onClick}>
        <Icon size={18} aria-hidden="true"/>
      </button>
      <VoiceNoteWave active={playing} reducedMotion={listen?.reducedMotion}/>
      <bdi className="voice-note-time" title={seconds===undefined?copy.unknown:undefined}>{seconds===undefined?<><span aria-hidden="true">—:—</span><span className="sr-only">{copy.unknown}</span></>:formatVoiceNoteTime(seconds)}</bdi>
    </div>
    <button type="button" className="voice-note-transcript-toggle" aria-controls={transcriptId} aria-expanded={shown} onClick={()=>setShown(current=>!current)}>{shown?copy.hide:copy.show}</button>
    <div id={transcriptId} hidden={!shown}>{shown?children:null}</div>
  </div>;
}
