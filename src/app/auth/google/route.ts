import { authOrigin, authResponse, googleOAuthConfig, oauthErrorPath } from '@/lib/auth/oauth';
import { createSupabase } from '@/lib/supabase/server';

export async function POST(request: Request) {
  const origin = authOrigin(request);
  const site = request.headers.get('sec-fetch-site');
  if (!origin || request.headers.get('origin') !== origin || (site && site !== 'same-origin')) return authResponse(403);

  const config = googleOAuthConfig();
  if (!config) return authResponse(303, '/login');
  try {
    const db = await createSupabase();
    const result = await db?.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: `${origin}/auth/callback` } });
    if (result?.error || !result?.data.url) return authResponse(303, oauthErrorPath);
    const target = new URL(result.data.url);
    if (target.origin !== new URL(config.url).origin || target.pathname !== '/auth/v1/authorize') return authResponse(303, oauthErrorPath);
    return authResponse(303, target.href);
  } catch {
    return authResponse(303, oauthErrorPath);
  }
}
