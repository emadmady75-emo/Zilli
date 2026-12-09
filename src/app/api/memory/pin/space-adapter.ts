import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../../../../lib/supabase/types.ts';
import { visualPinHandlers, type VisualPinConnection } from './handlers.ts';

type Services=Pick<VisualPinConnection,'readAttachment'|'summarize'>;

export function spaceVisualConnection(db:SupabaseClient<Database>,spaceId:string,services:Services):VisualPinConnection {
  const scope={p_space_id:spaceId};
  return {
    ...services,
    owner:async()=>{
      const {data,error}=await db.auth.getClaims();
      return !error&&typeof data?.claims.sub==='string'?data.claims.sub:null;
    },
    // The RPC itself also checks active ownership. This distinguishes a missing
    // board from an empty board; the prompt-facing RPC intentionally returns [].
    activeSpace:async owner=>{
      const {data,error}=await db.from('spaces').select('id').eq('id',spaceId).eq('user_id',owner).eq('is_archived',false).maybeSingle();
      if(error)throw error;
      return !!data;
    },
    prepare:(messageId,attachmentId)=>db.rpc('prepare_space_visual_memory',{
      ...scope,p_message_id:messageId,p_attachment_id:attachmentId,
    }),
    browse:()=>db.rpc('list_space_visual_memories',scope),
    remove:id=>db.rpc('delete_space_visual_memory',{...scope,p_id:id}),
    // Scoped writes are owner-bound by the authenticated RPC, not delegated to
    // the Main Room's service-role writer.
    writer:()=> (_owner,revision,messageId,attachmentId,summary)=>db.rpc('commit_space_visual_memory',{
      ...scope,p_revision:revision,p_message_id:messageId,p_attachment_id:attachmentId,p_title:summary.title,p_summary:summary.summary,
    }),
  };
}

export function spaceVisualPinHandlers(
  connect:(request:Request,spaceId:string)=>Promise<VisualPinConnection|null>,expectedOrigin:(request:Request)=>string,
) {
  const api=visualPinHandlers(connect,expectedOrigin,true);
  return {GET:api.get,POST:api.post,DELETE:api.remove};
}
