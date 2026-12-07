import { supabaseConfig } from '../supabase/config';

export const oauthErrorPath = '/login?auth=oauth-error';

export function googleOAuthConfig() {
  return process.env.MARED_LOCAL_MODE === '1' ? null : supabaseConfig();
}

export function authOrigin(request: Request) {
  try {
    const origin = new URL(process.env.MARED_APP_URL || request.url);
    if (origin.protocol === 'https:' || (origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname))) return origin.origin;
  } catch { /* Invalid configuration must not fall back to a caller-supplied origin. */ }
  return null;
}

export function authResponse(status: 303 | 403, location?: string) {
  const headers = new Headers({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' });
  if (location) headers.set('Location', location);
  return new Response(null, { status, headers });
}
