import { createSupabase } from '@/lib/supabase/server';
import { reactionHandler } from './handler';

const react=reactionHandler(createSupabase,process.env);

export async function PATCH(request:Request,{params}:{params:Promise<{id:string}>}) {
  return react(request,(await params).id);
}