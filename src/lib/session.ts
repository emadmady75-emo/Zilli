import { redirect } from 'next/navigation';
import { createSupabase } from './supabase/server';

export async function workspaceSession() {
  const db = await createSupabase();
  if (!db) redirect('/login');
  const { data } = await db.auth.getClaims();
  if (typeof data?.claims.sub !== 'string') redirect('/login');
  return { db, uid: data.claims.sub, sessionId: typeof data.claims.session_id === 'string' ? data.claims.session_id : '' };
}
export async function loadProfile(db: NonNullable<Awaited<ReturnType<typeof createSupabase>>>, uid: string) {
  return db.from('user_profiles').select('nickname,user_gender,preferred_language,preferred_theme,onboarding_completed,biometrics_enabled').eq('user_id',uid).maybeSingle();
}
