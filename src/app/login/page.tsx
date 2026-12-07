import { redirect } from 'next/navigation';
import { createSupabase } from '@/lib/supabase/server';
import { LoginPanel } from '@/components/login-panel';
import { googleOAuthConfig } from '@/lib/auth/oauth';

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ auth?: string }> }) {
  const db = await createSupabase();
  if (db) {
    const { data } = await db.auth.getClaims();
    if (data?.claims.sub) redirect('/');
  }
  const { auth } = await searchParams;
  return <LoginPanel configured={!!db} localPreview={process.env.MARED_LOCAL_MODE === '1'} googleEnabled={!!googleOAuthConfig()} expired={auth === 'expired'} oauthFailed={auth === 'oauth-error'}/>;
}
