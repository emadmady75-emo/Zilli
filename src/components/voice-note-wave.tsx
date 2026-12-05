import type { CSSProperties } from 'react';

const bars=[6,11,17,10,22,15,8,18,12,21,13,7,14,9,17,11,6];
export function VoiceNoteWave({active,reducedMotion}:{active:boolean;reducedMotion?:boolean}) {
  return <span className="voice-note-wave" aria-hidden="true" data-active={active||undefined} data-reduced-motion={reducedMotion||undefined}>
    {bars.map((height,index)=><i key={index} style={{'--bar-height':`${height}px`,'--bar-delay':`${(index%7)*-85}ms`} as CSSProperties}/>)}
  </span>;
}

export function formatVoiceNoteTime(seconds:number) {
  const whole=Math.floor(seconds);
  return `${Math.floor(whole/60).toString().padStart(2,'0')}:${(whole%60).toString().padStart(2,'0')}`;
}
