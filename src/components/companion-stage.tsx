import { ChevronDown, ChevronUp, Orbit, Phone, Pin } from 'lucide-react';
import { memo, type CSSProperties } from 'react';
import type { Aura, Avatar, Language } from '@/lib/preferences';
import type { Mood } from '@/lib/ai/mood';
import './companion-stage.css';

const forms = {
  mared_classic: { shell:'M54 72Q60 48 100 44Q140 48 146 72L154 111Q150 145 100 159Q50 145 46 111Z', face:'M60 88Q100 66 140 88L138 117Q100 149 62 117Z', eyes:'M75 103h12m26 0h12', crest:'M93 60h14', shoulders:'M27 195Q41 153 75 155L100 170 125 155Q159 153 173 195Z' },
  mared_echo: { shell:'M100 37L145 64 157 115 131 151 100 163 69 151 43 115 55 64Z', face:'M54 99L72 78H128L146 99 132 125 100 141 68 125Z', eyes:'M69 108l17 -6m28 0 17 6', crest:'M89 63l11 -9 11 9', shoulders:'M21 195L48 164 73 159 100 174 127 159 152 164 179 195Z' },
  nour_classic: { shell:'M100 42Q128 30 147 64Q161 85 154 114L155 153Q129 160 100 153Q68 165 44 151L46 114Q37 83 54 61Q71 38 100 42Z', face:'M56 96Q78 93 103 62Q123 91 144 98Q138 140 100 155Q62 140 56 96Z', eyes:'M72 108q8 -7 16 0m24 0q8 -7 16 0', crest:'M67 70q15 -13 30 -16', shoulders:'M29 195Q44 163 76 155L100 177 124 155Q156 163 171 195Z' },
  nour_echo: { shell:'M100 35Q138 39 150 65Q160 88 152 111Q176 139 151 158Q137 165 130 150L100 162 70 150Q53 170 40 155Q26 140 48 111Q40 88 50 65Q62 39 100 35Z', face:'M54 91Q78 76 100 70Q122 76 146 91L137 124 100 151 63 124Z', eyes:'M68 103q9 7 19 0m26 0q10 7 19 0', crest:'M100 48l7 7 -7 7 -7 -7Z', shoulders:'M25 195Q45 161 74 155L100 174 126 155Q155 161 175 195Z' },
} satisfies Record<Avatar,Record<string,string>>;

export function AvatarArt({ preset }: { preset: Avatar }) {
  const f = forms[preset];
  return <svg viewBox="0 0 200 200" aria-hidden="true" className="avatar-art">
    <path d={f.shoulders} className="av-shoulder"/><path d={f.shell} className="av-shell"/><path d={f.face} className="av-face"/>
    <path d={f.crest} className="av-crest"/><path d={f.eyes} className="av-eyes"/>
    <path d="M93 128q7 4 14 0" className="av-mouth"/><path d="M58 172l23 11m61 -11 -23 11" className="av-detail"/>
    <circle cx="100" cy="184" r="3" className="av-core"/>
  </svg>;
}
export const auraStyle = (color: Aura) => ({ '--aura': color } as CSSProperties);
type StageProps = {
  companionName: string;
  avatarPreset: Avatar;
  auraColor: Aura;
  moodTag?: Mood;
  isThinking?: boolean;
  isStreaming?: boolean;
  typing?: boolean;
  reducedMotion?: boolean;
  isCompact?: boolean;
  moment: string;
  present: string;
  toggleLabel?: string;
  onToggle?: () => void;
  language?: Language;
  visualPinCount?: number;
  visualPinJumpKey?: string;
  onVisualPinJump?: (key: string) => void;
  onCall?: () => void;
  callDisabled?: boolean;
};

export const CompanionStage = memo(function CompanionStage({
  companionName, avatarPreset, auraColor, moodTag, isThinking = false, isStreaming = false,
  typing = false, reducedMotion = false, isCompact = false, moment, present, toggleLabel, onToggle,
  language = 'en', visualPinCount = 0, visualPinJumpKey, onVisualPinJump, onCall, callDisabled,
}: StageProps) {
  const phase = isStreaming ? 'speaking' : isThinking ? 'thinking' : typing ? 'listening' : 'idle';
  const ar=language==='ar';
  const pinCount=visualPinCount>0 ? visualPinCount.toLocaleString(ar?'ar-EG':'en') : '';
  const pinLabel=ar?'عناصر مثبّتة':visualPinCount===1?'visual pin':'visual pins';
  const pinText=pinCount && <><Pin size={14} aria-hidden="true"/><span><bdi>{pinCount}</bdi> {pinLabel}</span></>;
  return <section className="stage" data-zilli-stage="" style={auraStyle(auraColor)} aria-label={companionName} data-mood={moodTag} data-phase={phase} data-compact={isCompact} data-reduced-motion={reducedMotion}>
    <div className="stage-eyebrow"><Orbit size={16} aria-hidden="true"/> {moment}</div>
    <div className="orbit" aria-hidden="true">
      <div className="aura-bed"/><div className="halo"/>
      <div className="orbit-ring-glow"><div className="orbit-ring"/></div><div className="orbit-ring inner"/>
      <div className="avatar-frame"><AvatarArt preset={avatarPreset}/></div>
    </div>
    <div className="stage-label"><h1><bdi>{companionName}</bdi></h1>
      <div className="stage-presence-card">
        <span className="stage-presence-title">{ar?'نبض اليوم':'Live presence'}</span>
        <div className="stage-presence-row"><span className="presence"><i aria-hidden="true" data-stage-listening/><span>{phase==='listening'?(ar?'بسمعك':'Listening'):present}</span></span>
        {pinText && (visualPinJumpKey && onVisualPinJump
          ? <button type="button" className="stage-pins" aria-label={`${ar?'افتح الذاكرة البصرية':'Open visual memories'} · ${pinCount} ${pinLabel}`} onClick={()=>onVisualPinJump(visualPinJumpKey)}>{pinText}</button>
          : <span className="stage-pins">{pinText}</span>)}
        {onCall&&<button type="button" className="stage-pins stage-call" disabled={callDisabled} onClick={onCall}><Phone size={14} aria-hidden="true"/>{ar?'مكالمة':'Call'}</button>}
        </div>
      </div>
    </div>
    <div className="stage-wave" aria-hidden="true"><i/><i/><i/><i/><i/></div>
    {toggleLabel && <button type="button" data-stage-toggle className="icon stage-toggle" aria-label={toggleLabel} aria-expanded={!isCompact} onClick={onToggle}>{isCompact?<ChevronDown size={19} aria-hidden="true"/>:<ChevronUp size={19} aria-hidden="true"/>}</button>}
  </section>;
});
