import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { createSupabase } from '@/lib/supabase/server';
import { supabaseConfig } from '@/lib/supabase/config';
import type { Database, Message } from '@/lib/supabase/types';
import type { PulseOutcome, PulseStore } from './dispatch';
import type { PulseLanguage } from './hook';
import type { PushSubscription } from './transport';

type Rpc<Args, Returns> = { Args: Args; Returns: Returns };
type Scope = { p_user_id: string };
type Claim = Scope & { p_claim_id: string };
type Empty = Record<never, never>;
type Target = PushSubscription & { language: PulseLanguage };
type PulseFunctions = {
  pulse_status: Rpc<Empty, boolean>;
  pulse_test: Rpc<Empty, {kind:'curiosity_gap'|'bold_observation'|'instant_value';message:Message;created:boolean} | null>;
  pulse_subscribe: Rpc<{ p_endpoint: string; p_p256dh: string; p_auth: string }, boolean>;
  pulse_unsubscribe: Rpc<Empty, boolean>;
  pulse_candidates: Rpc<Empty, string[]>;
  pulse_claim: Rpc<Scope, string | null>;
  pulse_target: Rpc<Claim, Target | null>;
  pulse_finish: Rpc<Claim & { p_result: PulseOutcome }, boolean>;
};
type PulseDatabase = { public: Omit<Database['public'], 'Functions'> & { Functions: Database['public']['Functions'] & PulseFunctions } };

function result<T>(response: { data: T | null; error: unknown }): T | null {
  if (response.error) throw new Error('Pulse storage unavailable');
  return response.data;
}

export async function pulseSession() {
  const session = await createSupabase();
  const uid = (await session?.auth.getClaims())?.data?.claims.sub;
  if (!session || typeof uid !== 'string') return null;
  const db = session as unknown as SupabaseClient<PulseDatabase>;
  const {data:profile,error} = await session.from('user_profiles').select('onboarding_completed').eq('user_id',uid).maybeSingle();
  if (error) throw new Error('Pulse profile unavailable');
  if (!profile?.onboarding_completed) return null;
  return {

    async status() { return result(await db.rpc('pulse_status')) === true; },
    async subscribe(sub: PushSubscription) { return result(await db.rpc('pulse_subscribe',{
      p_endpoint:sub.endpoint,p_p256dh:sub.p256dh,p_auth:sub.auth,
    })) === true; },
    async unsubscribe() { return result(await db.rpc('pulse_unsubscribe')) === true; },
    async testHook() { return result(await db.rpc('pulse_test')); },
  };
}

function isServiceRoleKey(key: string) {
  if (/^sb_secret_[\w-]+$/u.test(key)) return true;
  if (!/^[\w-]+\.[\w-]+\.[\w-]+$/u.test(key)) return false;
  try { return JSON.parse(Buffer.from(key.split('.')[1],'base64url').toString()).role === 'service_role'; }
  catch { return false; }
}

export function pulseServiceStore(): PulseStore | null {
  const config = supabaseConfig();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!config || !key || key === config.key || key === process.env.CRON_SECRET || !isServiceRoleKey(key)) return null;
  // Do not attach user cookies or reuse the authenticated user client for batch access.
  const db = createClient<PulseDatabase>(config.url,key,{
    auth:{ autoRefreshToken:false, persistSession:false, detectSessionInUrl:false },
    global:{ fetch:(input,init)=>fetch(input,{...init,redirect:'error',signal:AbortSignal.any([AbortSignal.timeout(4000), ...(init?.signal ? [init.signal] : [])])}) },
  });
  return {
    async candidates() {
      const owners = result(await db.rpc('pulse_candidates'));
      if (!Array.isArray(owners)) throw new Error('Pulse candidates unavailable');
      return owners;
    },
    async claim(owner) { return result(await db.rpc('pulse_claim',{p_user_id:owner})); },
    async target(owner, claim) { return result(await db.rpc('pulse_target',{p_user_id:owner,p_claim_id:claim})); },
    async finish(owner, claim, outcome) { return result(await db.rpc('pulse_finish',{p_user_id:owner,p_claim_id:claim,p_result:outcome})) === true; },
  };
}
