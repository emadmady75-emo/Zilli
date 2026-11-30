import type { SupabaseClient } from '@supabase/supabase-js';
import { createSupabase } from '@/lib/supabase/server';
import type { Database } from '@/lib/supabase/types';
import type { MemoryMirrorRpcFunctions } from './contract';
import { memoryHandlers } from './handlers';

type MirrorDatabase = Database & {public:{Functions:MemoryMirrorRpcFunctions}};
export const memory = memoryHandlers(async () => {
  const client=await createSupabase();
  if (!client) return null;
  // Use the same cookie-bound client and extend only its compile-time RPC view.
  const db=client as SupabaseClient<MirrorDatabase>;
  return {
    owner:async()=>{
      const {data,error}=await db.auth.getClaims();
      const owner=data?.claims.sub;
      return !error&&typeof owner==='string'?owner:null;
    },
    read:()=>db.rpc('get_memory_mirror'),
    update:(revision,change)=>db.rpc('update_memory_mirror',{p_revision:revision,p_change:change}),
    titles:pin=>db.rpc('get_memory_vault_titles',{p_pin:pin}),
  };
},request=>process.env.MARED_APP_URL || new URL(request.url).origin);
