import { createSupabase } from '@/lib/supabase/server';

export async function voiceOwner() {
  const client = await createSupabase();
  if (!client) return null;
  const {data, error} = await client.auth.getClaims();
  const owner = data?.claims.sub;
  return !error && typeof owner === 'string' ? owner : null;
}
