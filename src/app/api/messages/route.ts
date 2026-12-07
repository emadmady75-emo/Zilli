import { createSupabase } from '@/lib/supabase/server';
import { readMessagePage } from '@/lib/timeline/server';
import { messagesHandler } from './handlers';

export const GET=messagesHandler(async (cursor,limit,spaceId)=>{
  const db=await createSupabase();
  if (!db) return null;
  const {data}=await db.auth.getClaims();
  if(typeof data?.claims.sub!=='string')return null;
  return readMessagePage(db,cursor,limit,spaceId);
});
