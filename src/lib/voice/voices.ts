import type { Gender } from '../preferences.ts';

export const maxVoicePreviewBytes = 256 * 1024;

export const voicePresets = {
  female: [
    {id:'aoede',voiceName:'Aoede',label:{ar:'دافي وهادي',en:'Warm & Calm'},style:'Keep a warm, calm tone and an easy pace.'},
    {id:'kore',voiceName:'Kore',label:{ar:'حيوي وخفيف',en:'Lively & Bright'},style:'Speak with light, lively energy and a bright tone.'},
    {id:'leda',voiceName:'Leda',label:{ar:'عملي ومركز',en:'Clear & Focused'},style:'Use clear phrasing, focused emphasis and a steady pace.'},
  ],
  male: [
    {id:'puck',voiceName:'Puck',label:{ar:'حيوي وخفيف',en:'Lively & Natural'},style:'Speak with light, lively energy and a natural pace.'},
    {id:'charon',voiceName:'Charon',label:{ar:'دافي وهادي',en:'Warm & Grounded'},style:'Keep a warm, grounded tone and an easy pace.'},
    {id:'fenrir',voiceName:'Fenrir',label:{ar:'عملي ومركز',en:'Clear & Direct'},style:'Use clear phrasing, direct emphasis and a steady pace.'},
  ],
} as const;

export type VoicePreset = (typeof voicePresets)[Gender][number];
export type VoicePresetId = VoicePreset['id'];
export function findVoicePreset(gender: Gender, value: unknown): VoicePreset | undefined {
  return voicePresets[gender].find(preset => preset.id === value);
}
export function resolveVoicePreset(gender: Gender, value: unknown): VoicePreset {
  return findVoicePreset(gender,value) ?? voicePresets[gender][0];
}
