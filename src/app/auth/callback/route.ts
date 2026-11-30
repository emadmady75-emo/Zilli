import { NextResponse, type NextRequest } from 'next/server';
import { createSupabase } from '@/lib/supabase/server';
import { loadProfile } from '@/lib/session';
import { writePreferences } from '@/lib/server-preferences';

export async function GET(request: NextRequest) {
  const code = request.nextUrl.searchParams.get('code');
  const db = await createSupabase();
  if (db && code) {
    const { data, error } = await db.auth.exchangeCodeForSession(code);
    if (!error && data.user) {
      const { data: profile } = await loadProfile(db, data.user.id);
      if (profile?.onboarding_completed) {
        await writePreferences({ language: profile.preferred_language, theme: profile.preferred_theme });
        return NextResponse.redirect(new URL('/',request.url));
      }
      return NextResponse.redirect(new URL('/onboarding',request.url));
    }
  }
  return NextResponse.redirect(new URL('/login?auth=expired',request.url));
}
