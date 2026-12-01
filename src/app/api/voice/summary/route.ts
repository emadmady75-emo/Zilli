import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { supabaseConfig } from '@/lib/supabase/config';
import { createSupabase } from '@/lib/supabase/server';
import type { Database } from '@/lib/supabase/types';
import type { VoiceSummaryCard } from '@/lib/voice/summary-card';
import { voiceSummaryHandler, type VoiceSummaryConnection } from '@/lib/voice/summary-handler';
import { summarizeVoiceCall } from '@/lib/voice/summary-model';

export const runtime='nodejs';
type SummaryDatabase={public:Omit<Database['public'],'Functions'>&{Functions:{
  prepare_voice_summary:{Args:{p_call_id:string};Returns:unknown};
  commit_voice_summary:{Args:{p_user_id:string;p_call_id:string;p_capture:string;p_card:VoiceSummaryCard;p_next_step_ids:string[]};Returns:unknown};
}}};

function writer():SupabaseClient<SummaryDatabase>|null {
  const config=supabaseConfig(),key=process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!config||!key||key===config.key||key===process.env.CRON_SECRET) return null;
  if (!/^sb_secret_[\w-]+$/u.test(key)) {
    if (!/^[\w-]+\.[\w-]+\.[\w-]+$/u.test(key)) return null;
    try {if (JSON.parse(Buffer.from(key.split('.')[1],'base64url').toString()).role!=='service_role') return null;}
    catch {return null;}
  }
  return createClient<SummaryDatabase>(config.url,key,{
    auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false},
    global:{fetch:(input,init)=>fetch(input,{...init,cache:'no-store',redirect:'error',signal:AbortSignal.any([AbortSignal.timeout(5000),...(init?.signal?[init.signal]:[])])})},
  });
}

export const POST=voiceSummaryHandler(async():Promise<VoiceSummaryConnection|null>=>{
  const client=await createSupabase();
  if (!client) return null;
  const {data,error}=await client.auth.getClaims();
  const owner=data?.claims.sub;
  if (error||typeof owner!=='string') return null;
  const db=client as unknown as SupabaseClient<SummaryDatabase>;
  let service:ReturnType<typeof writer>;
  return {
    owner,
    prepare:async callId=>{
      const result=await db.rpc('prepare_voice_summary',{p_call_id:callId});
      return result.error?.code==='28000'?{status:'unauthorized'}:result.data;
    },
    summarize:async(input,signal)=>{
      service=writer();
      return service?summarizeVoiceCall(input,process.env,signal):null;
    },
    commit:async(uid,callId,capture,card,nextStepIds)=>{
      if (!service) return null;
      const result=await service.rpc('commit_voice_summary',{p_user_id:uid,p_call_id:callId,p_capture:capture,p_card:card,p_next_step_ids:nextStepIds});
      return result.error?null:result.data;
    },
  };
},request=>process.env.MARED_APP_URL||new URL(request.url).origin);
