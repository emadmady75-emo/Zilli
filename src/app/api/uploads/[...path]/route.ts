import { createSupabase } from '@/lib/supabase/server';
import { serveAttachment } from '@/lib/attachments/serve';

export const runtime='nodejs';
export async function GET(_request:Request,{params}:{params:Promise<{path:string[]}>}) {
  return serveAttachment(await createSupabase(),(await params).path);
}
