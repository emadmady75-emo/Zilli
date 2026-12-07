import { createSupabase } from '@/lib/supabase/server';
import { loadProfile } from '@/lib/session';
import { removeAttachments } from '@/lib/attachments/store';
import { spacesHandlers } from './handlers';

export const spaces=spacesHandlers(async()=>{
  const db=await createSupabase();
  const claims=await db?.auth.getClaims();
  const uid=claims?.data?.claims.sub;
  if(!db||typeof uid!=='string')return null;
  const profile=await loadProfile(db,uid);
  if(profile.error)throw profile.error;
  if(!profile.data?.onboarding_completed)return null;
  return {
    async list(){
      const {data,error}=await db.rpc('list_spaces');
      if(error||!Array.isArray(data))throw new Error('Spaces unavailable');
      return data;
    },
    async create(fields){
      const {data,error}=await db.from('spaces').insert({...fields,user_id:uid}).select().single();
      if(error||!data)throw new Error('Space not created');
      return {...data,message_count:0};
    },
    async edit(id,fields){
      const {is_archived,...changes}=fields;
      const {data,error}=is_archived===true
        ?await db.rpc('archive_space',{p_space_id:id,p_fields:changes})
        :await db.from('spaces').update(fields).eq('id',id).eq('user_id',uid).select().maybeSingle();
      if(error)throw error;
      return data;
    },
    async delete(id){
      const {data,error}=await db.rpc('delete_space',{p_space_id:id});
      if(error)throw error;
      if(!data)return false;
      // The committed cascade removes authorization for downloads even if Storage is down.
      if(data.attachments.length)await removeAttachments(db,uid,data.attachments).catch(()=>{console.warn('[zilli.spaces] attachment cleanup unavailable');});
      return true;
    },
  };
},process.env.MARED_APP_URL);
