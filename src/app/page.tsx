import { redirect } from 'next/navigation';
import { Workspace } from '@/components/workspace';
import { WorkspaceError } from '@/components/workspace-error';
import { loadProfile, workspaceSession } from '@/lib/session';
import { waterfallConfig } from '@/lib/ai/providers';

export default async function Home() {
  const { db, uid } = await workspaceSession();
  const { data: profile, error } = await loadProfile(db,uid);
  if (error) return <WorkspaceError/>;
  if (!profile?.onboarding_completed) redirect('/onboarding');
  const [settings, pin] = await Promise.all([
    db.from('companion_settings').select('companion_name,companion_gender,avatar_preset,aura_color,personality_tuner,reduced_motion,voice_preset,surprise_voice_notes').eq('user_id',uid).single(),
    db.rpc('has_privacy_pin'),
  ]);
  if (settings.error || pin.error || typeof pin.data !== 'boolean') return <WorkspaceError/>;
  const c = settings.data;
  const provider=waterfallConfig(process.env);
  const providerLabel=provider.status!=='ok'?null:[...new Set(provider.configs.map(c=>c.provider==='gemini'?'Gemini':c.loopback?'Local · OpenAI-compatible':c.base.hostname==='api.groq.com'?'Groq':c.base.hostname==='openrouter.ai'?'OpenRouter':'OpenAI-compatible'))].join(' → ');
  return <Workspace key={uid} providerLabel={providerLabel} hasPinInitially={pin.data} hasBiometricsInitially={profile.biometrics_enabled} initialCompanion={{ nickname:profile.nickname,userGender:profile.user_gender,name:c.companion_name,gender:c.companion_gender,avatar:c.avatar_preset,aura:c.aura_color,personalityTuner:c.personality_tuner,reducedMotion:c.reduced_motion,voicePreset:c.voice_preset,surpriseVoiceNotes:c.surprise_voice_notes }}/>;
}
