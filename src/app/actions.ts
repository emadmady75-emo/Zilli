'use server';

import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { createSupabase } from '@/lib/supabase/server';
import { loadProfile, workspaceSession } from '@/lib/session';
import { genders, isPin, languages, normalizeDigits, themes, validCompanion, type Companion, type Preferences } from '@/lib/preferences';
import { validPersonalityTuner, type CompanionWithPersonality } from '@/lib/personality';
import { writePreferences } from '@/lib/server-preferences';
import type { PinResult } from '@/lib/supabase/types';
import type { MessagePage } from '@/lib/timeline/messages';
import { readMessagePage } from '@/lib/timeline/server';
import { findVoicePreset } from '@/lib/voice/voices';

type Result = { status: 'ok' | 'invalid' | 'offline' | 'failed' };

export async function authenticate(mode: 'signin' | 'signup', form: FormData) {
  const db = await createSupabase();
  if (!db) return { status: 'offline' as const };
  const email = String(form.get('email') ?? '').trim();
  const password = String(form.get('password') ?? '');
  if (!['signin','signup'].includes(mode) || !/^\S+@\S+\.\S+$/.test(email) || email.length > 254 || !password || password.length > 1024 || (mode === 'signup' && password.length < 8)) return { status: 'invalid' as const };
  if (mode === 'signup') {
    const origin = process.env.MARED_APP_URL || (await headers()).get('origin');
    if (!origin) return { status: 'failed' as const };
    let emailRedirectTo: string;
    try { emailRedirectTo = new URL('/auth/callback', origin).href; } catch { return { status: 'failed' as const }; }
    const { data, error } = await db.auth.signUp({ email, password, options: { emailRedirectTo } });
    if (error) return { status: 'failed' as const };
    if (!data.session) return { status: 'confirm' as const };
    redirect('/onboarding');
  }
  const { data, error } = await db.auth.signInWithPassword({ email, password });
  if (error || !data.user) return { status: 'credentials' as const };
  const { data: profile } = await loadProfile(db, data.user.id);
  if (profile?.onboarding_completed) {
    await writePreferences({ language: profile.preferred_language, theme: profile.preferred_theme });
    redirect('/');
  }
  redirect('/onboarding');
}

export async function signOut() {
  const db = await createSupabase();
  if (db) {
    const { error } = await db.auth.signOut({ scope: 'local' });
    if (error) return { status: 'failed' as const };
  }
  redirect('/login');
}

export async function savePreference(key: keyof Preferences, value: string): Promise<Result> {
  if (key === 'language' ? !languages.includes(value as Preferences['language']) : key === 'theme' ? !themes.includes(value as Preferences['theme']) : true) return { status: 'invalid' };
  const db = await createSupabase();
  if (db) {
    const { data } = await db.auth.getClaims();
    if (typeof data?.claims.sub === 'string') {
      const values = key === 'language' ? { preferred_language: value as Preferences['language'] } : { preferred_theme: value as Preferences['theme'] };
      const { error } = await db.from('user_profiles').update(values).eq('user_id',data.claims.sub).eq('onboarding_completed',true);
      if (error) return { status: 'failed' };
    }
  }
  return { status: 'ok' };
}

function companionArgs(c: Companion) {
  return { p_nickname: c.nickname.trim(), p_name: c.name.trim(), p_gender: c.gender, p_avatar: c.avatar, p_aura: c.aura, p_user_gender:c.userGender };
}

export async function finishOnboarding(c: Companion, prefs: Preferences, pin: string | null): Promise<Result> {
  const normalized = typeof pin === 'string' ? normalizeDigits(pin) : null;
  if (!validCompanion(c) || !genders.includes(c.userGender) || !prefs || !languages.includes(prefs.language) || !themes.includes(prefs.theme) || (pin !== null && (!normalized || !isPin(normalized)))) return { status: 'invalid' };
  const { db } = await workspaceSession();
  const { error } = await db.rpc('complete_onboarding', { ...companionArgs(c), p_language: prefs.language, p_theme: prefs.theme, p_pin: normalized });
  if (error?.code === '23505') redirect('/');
  if (error) return { status: 'failed' };
  await writePreferences(prefs);
  redirect('/');
}

export async function saveCompanion(c: CompanionWithPersonality): Promise<Result> {
  if (!validCompanion(c) || !genders.includes(c.userGender) || !validPersonalityTuner(c.personalityTuner) || typeof c.reducedMotion!=='boolean' || typeof c.surpriseVoiceNotes!=='boolean') return { status: 'invalid' };
  if (c.voicePreset != null && !findVoicePreset(c.gender,c.voicePreset)) return {status:'invalid'};
  const { db } = await workspaceSession();
  const { error } = await db.rpc('save_companion', {...companionArgs(c),p_personality_tuner:c.personalityTuner,p_reduced_motion:c.reducedMotion,p_voice_preset:c.voicePreset??null,p_surprise_voice_notes:c.surpriseVoiceNotes});
  return { status: error ? 'failed' : 'ok' };
}

export async function loadMessages(): Promise<({ status: 'ok' } & MessagePage) | { status: 'failed' }> {
  const { db } = await workspaceSession();
  try { return { status: 'ok', ...await readMessagePage(db) }; }
  catch { return { status: 'failed' }; }
}


export async function verifyPin(pin: string): Promise<PinResult | 'failed'> {
  const normalized = typeof pin === 'string' ? normalizeDigits(pin) : '';
  if (!isPin(normalized)) return 'invalid';
  const { db } = await workspaceSession();
  const { data, error } = await db.rpc('verify_privacy_pin',{ p_pin: normalized });
  return error || !data ? 'failed' : data;
}

export async function changePin(current: string | null, next: string | null): Promise<PinResult | 'failed'> {
  if ((current !== null && (typeof current !== 'string' || !isPin(normalizeDigits(current)))) ||
      (next !== null && (typeof next !== 'string' || !isPin(normalizeDigits(next))))) return 'invalid';
  const { db } = await workspaceSession();
  const { data, error } = await db.rpc('change_privacy_pin',{ p_current: current === null ? null : normalizeDigits(current), p_new: next === null ? null : normalizeDigits(next) });
  return error || !data ? 'failed' : data;
}

export async function wipeMemory(): Promise<Result> {
  const { db } = await workspaceSession();
  const { error } = await db.rpc('wipe_user_memory');
  return { status: error ? 'failed' : 'ok' };
}
