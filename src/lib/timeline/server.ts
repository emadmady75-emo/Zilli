import type { createSupabase } from '@/lib/supabase/server';
import type { MessageCursor, MessagePage } from './messages';

export class SpaceTimelineUnavailable extends Error {}

export async function readMessagePage(db: NonNullable<Awaited<ReturnType<typeof createSupabase>>>, cursor: MessageCursor | null = null, limit=35,spaceId:string|null=null): Promise<MessagePage> {
  const args={p_limit:limit,...(cursor?{p_before_at:cursor.created_at,p_before_id:cursor.id}:{})};
  const {data,error}=spaceId?await db.rpc('list_scoped_messages',{...args,p_space_id:spaceId}):await db.rpc('list_messages',args);
  if(spaceId&&error?.code==='P0002')throw new SpaceTimelineUnavailable();
  if (error || !data) throw new Error('Message page unavailable');
  return data;
}
