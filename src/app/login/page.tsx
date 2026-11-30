import { redirect } from 'next/navigation';
import { createSupabase } from '@/lib/supabase/server';
import { LoginPanel } from '@/components/login-panel';

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ auth?: string }> }) {
  const db = await createSupabase();
  if (db) {
    const { data } = await db.auth.getClaims();
    if (data?.claims.sub) redirect('/');
  }
  return <LoginPanel configured={!!db} localPreview={process.env.MARED_LOCAL_MODE === '1'} expired={(await searchParams).auth === 'expired'}/>;
}
