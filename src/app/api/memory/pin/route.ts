import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { readAttachment } from '@/lib/attachments/store';
import { summarizeVisualMemory } from '@/lib/memory/visual-summary';
import type { VisualMemoryRpcFunctions } from '@/lib/memory/visual';
import { supabaseConfig } from '@/lib/supabase/config';
import { createSupabase } from '@/lib/supabase/server';
import type { Database } from '@/lib/supabase/types';
import { visualPinHandlers, type VisualPinConnection } from './handlers';

export const runtime='nodejs';
type VisualDatabase={public:Omit<Database['public'],'Functions'>&{Functions:VisualMemoryRpcFunctions}};

function visualWriter():ReturnType<VisualPinConnection['writer']> {
  const config=supabaseConfig(),key=process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!config||!key||key===config.key||key===process.env.CRON_SECRET) return null;
  if (!/^sb_secret_[\w-]+$/u.test(key)) {
    if (!/^[\w-]+\.[\w-]+\.[\w-]+$/u.test(key)) return null;
    try {if (JSON.parse(Buffer.from(key.split('.')[1],'base64url').toString()).role!=='service_role') return null;}
    catch {return null;}
  }
  const db=createClient<VisualDatabase>(config.url,key,{
    auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false},
    global:{fetch:(input,init)=>fetch(input,{...init,cache:'no-store',redirect:'error',signal:AbortSignal.any([AbortSignal.timeout(4000),...(init?.signal?[init.signal]:[])])})},
  });
  return (owner,revision,messageId,attachmentId,summary)=>db.rpc('commit_visual_memory',{
    p_user_id:owner,p_revision:revision,p_message_id:messageId,p_attachment_id:attachmentId,p_title:summary.title,p_summary:summary.summary,
  });
}

const api=visualPinHandlers(async()=>{
  const client=await createSupabase();
  if (!client) return null;
  const db=client as unknown as SupabaseClient<VisualDatabase>;
  return {
    owner:async()=>{
      const {data,error}=await client.auth.getClaims();
      return !error&&typeof data?.claims.sub==='string'?data.claims.sub:null;
    },
    prepare:(messageId,attachmentId)=>db.rpc('prepare_visual_memory',{p_message_id:messageId,p_attachment_id:attachmentId}),
    list:()=>db.rpc('list_visual_memories'),
    browse:()=>db.rpc('browse_visual_memories'),
    remove:id=>db.rpc('delete_visual_memory',{p_id:id}),
    writer:visualWriter,
    readAttachment:(owner,attachment)=>readAttachment(client,owner,attachment),
    summarize:(input,signal)=>summarizeVisualMemory(input,process.env,signal),
  };
},request=>process.env.MARED_APP_URL||new URL(request.url).origin);

export const POST=(request:Request)=>api.post(request);
export const GET=(request:Request)=>api.get(request);
export const DELETE=(request:Request)=>api.remove(request);
