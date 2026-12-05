import type { Companion } from './preferences.ts';
import type { VoicePresetId } from './voice/voices.ts';

export const personalityAxes = ['mood','honesty','replyLength'] as const;
export type PersonalityTuner = Record<typeof personalityAxes[number],number>;
export type CompanionWithPersonality = Companion & { personalityTuner?: PersonalityTuner; reducedMotion?: boolean; voicePreset?: VoicePresetId | null; surpriseVoiceNotes?: boolean };
export const DEFAULT_PERSONALITY_TUNER: Readonly<PersonalityTuner> = Object.freeze({mood:45,honesty:65,replyLength:45});

export function validPersonalityTuner(value: unknown): value is PersonalityTuner {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const sliders=value as Record<string,unknown>;
  return Object.keys(sliders).length===personalityAxes.length && personalityAxes.every(axis=>{
    const n=sliders[axis];
    return Object.hasOwn(sliders,axis) && typeof n==='number' && Number.isInteger(n) && n>=0 && n<=100;
  });
}

export function normalizePersonalityTuner(value: unknown): Readonly<PersonalityTuner> {
  return validPersonalityTuner(value) ? value : DEFAULT_PERSONALITY_TUNER;
}
