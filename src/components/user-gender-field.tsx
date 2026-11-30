'use client';
import { genders, type Gender } from '@/lib/preferences';
import { useLanguage } from './language-provider';

export function UserGenderField({value,onChange}:{value:Gender;onChange:(v:Gender)=>void}) {
  const {copy}=useLanguage();
  return <fieldset><legend>{copy.userGender}</legend><div className="segment">
    {genders.map(gender=><button type="button" key={gender} aria-pressed={value===gender} onClick={()=>onChange(gender)}>{copy[gender==='male'?'userMale':'userFemale']}</button>)}
  </div></fieldset>;
}
