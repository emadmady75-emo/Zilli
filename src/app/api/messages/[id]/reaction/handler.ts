import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../../../../../lib/supabase/types.ts';
import { isReaction } from '../../../../../lib/timeline/reactions.ts';
import { mediaType, readVoiceBody } from '../../../../../lib/voice/request.ts';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const headers={'Cache-Control':'private, no-store','Cross-Origin-Resource-Policy':'same-origin','X-Content-Type-Options':'nosniff'};
const issue=(code:string,status:number)=>Response.json({code},{status,headers});

export function reactionHandler(createClient:()=>Promise<SupabaseClient<Database>|null>,env:Readonly<Record<string,string|undefined>>) {
  return async (request:Request,id:string) => {
    try {
      const expected=new URL(env.MARED_APP_URL||request.url).origin;
      const site=request.headers.get('sec-fetch-site');
      if(request.headers.get('origin')!==expected || (site && site!=='same-origin')) return issue('forbidden',403);
      const db=await createClient();
      const claims=await db?.auth.getClaims();
      if(!db||claims?.error||typeof claims?.data?.claims.sub!=='string') return issue('unauthorized',401);
      if(!uuid.test(id)) return issue('invalid',400);
      if(mediaType(request.headers.get('content-type'))!=='application/json') return issue('invalid',415);
      let body:unknown;
      try {
        const bounded=await readVoiceBody(request,256);
        if(!bounded) return issue('too_large',413);
        body=await bounded.json();
      } catch {return issue('invalid',400);}
      if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==1||!('reaction' in body)) return issue('invalid',400);
      const reaction=body.reaction;
      if(reaction!==null&&!isReaction(reaction)) return issue('invalid',400);
      const {data,error}=await db.rpc('toggle_message_reaction',{p_message_id:id,p_reaction:reaction});
      if(error) return issue('unavailable',503);
      return data?Response.json(data,{headers}):issue('not_found',404);
    } catch {return issue('unavailable',503);}
  };
}