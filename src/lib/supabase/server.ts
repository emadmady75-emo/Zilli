import { createServerClient } from '@supabase/ssr';
import { cookies, headers } from 'next/headers';
import { supabaseConfig } from './config';
import type { Database } from './types';

export async function createSupabase() {
  const config = supabaseConfig();
  if (!config) return null;
  const [jar, request] = await Promise.all([cookies(),headers()]);
  const secure = process.env.MARED_APP_URL?.startsWith('https://') || request.get('x-forwarded-proto') === 'https';
  return createServerClient<Database>(config.url, config.key, {
    cookieOptions: { httpOnly: true, sameSite: 'lax', secure },
    cookies: {
      getAll: () => jar.getAll(),
      setAll: (updates) => {
        try { updates.forEach(({ name, value, options }) => jar.set(name, value, options)); }
        catch { /* Server Components cannot write; proxy handles session refresh. */ }
      },
    },
  });
}
