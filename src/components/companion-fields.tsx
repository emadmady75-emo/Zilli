'use client';
import { auras, avatars, defaultName, genders, type Companion } from '@/lib/preferences';
import { AvatarArt, auraStyle } from './companion-stage';
import { useLanguage } from './language-provider';

export function CompanionFields({ value, update, keepName = false, onNameEdit }: { value: Companion; update: (value: Companion) => void; keepName?: boolean; onNameEdit?: () => void }) {
  const { copy, language } = useLanguage();
  const colorLabels = [copy.indigo,copy.emerald,copy.amber,copy.rose];
  return <div className="fields">
    <fieldset><legend>{copy.companion}</legend><div className="segment">{genders.map(gender => <button type="button" key={gender} aria-pressed={gender === value.gender} onClick={() => {
      if (gender !== value.gender) update({ ...value, gender, avatar: avatars[gender][0], name: !keepName && value.name === defaultName(value.gender,language) ? defaultName(gender,language) : value.name });
    }}>{copy[gender]}</button>)}</div></fieldset>
    <label className="companion-name">{language==='ar'?'سمّي ظلّك':'Name your companion'}<input name="companionName" dir="auto" required maxLength={60} placeholder={defaultName(value.gender,language)} value={value.name} onInput={e => {onNameEdit?.();update({ ...value, name: e.currentTarget.value });}} onChange={()=>{}}/></label>
    <fieldset><legend>{copy.avatar}</legend><div className="avatar-options" style={auraStyle(value.aura)}>{avatars[value.gender].map(avatar => <button type="button" key={avatar} aria-pressed={avatar === value.avatar} onClick={() => update({ ...value, avatar })}><AvatarArt preset={avatar}/><span>{copy[avatar]}</span></button>)}</div></fieldset>
    <fieldset><legend>{copy.aura}</legend><div className="colors">{auras.map((aura,i) => <button type="button" key={aura} style={auraStyle(aura)} aria-label={colorLabels[i]} title={colorLabels[i]} aria-pressed={aura === value.aura} onClick={() => update({ ...value, aura })}/>)}</div></fieldset>
  </div>;
}
