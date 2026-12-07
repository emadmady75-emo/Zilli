import { authResponse, oauthErrorPath } from '@/lib/auth/oauth';
import { createSupabase } from '@/lib/supabase/server';
import { loadProfile } from '@/lib/session';
import { writePreferences } from '@/lib/server-preferences';

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  if (['error', 'error_code', 'error_description'].some(key => params.has(key))) {
    return authResponse(303, oauthErrorPath);
  }
  const code = params.get('code');
  if (!code) return authResponse(303, '/login?auth=expired');
  if (params.getAll('code').length !== 1) return authResponse(303, oauthErrorPath);

  try {
    const db = await createSupabase();
    if (!db) return authResponse(303, oauthErrorPath);
    const { data, error } = await db.auth.exchangeCodeForSession(code);
    if (error || !data.session || !data.user) return authResponse(303, oauthErrorPath);
    const profile = await loadProfile(db, data.user.id);
    if (profile.error) return authResponse(303, '/'); // Home already handles profile lookup errors.
    if (!profile.data?.onboarding_completed) return authResponse(303, '/onboarding');
    await writePreferences({ language: profile.data.preferred_language, theme: profile.data.preferred_theme });
    return authResponse(303, '/');
  } catch {
    return authResponse(303, oauthErrorPath);
  }
}
