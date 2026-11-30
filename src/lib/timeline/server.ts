import type { createSupabase } from '@/lib/supabase/server';
import type { MessageCursor, MessagePage } from './messages';

export async function readMessagePage(db: NonNullable<Awaited<ReturnType<typeof createSupabase>>>, cursor: MessageCursor | null = null, limit=35): Promise<MessagePage> {
  const {data,error}=await db.rpc('list_messages',{p_limit:limit,...(cursor?{p_before_at:cursor.created_at,p_before_id:cursor.id}:{})});
  if (error || !data) throw new Error('Message page unavailable');
  return data;
}
