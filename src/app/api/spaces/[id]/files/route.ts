import { readAttachment } from '@/lib/attachments/store';
import { summarizeVisualMemory } from '@/lib/memory/visual-summary';
import { createSupabase } from '@/lib/supabase/server';
import { spaceVisualConnection,spaceVisualPinHandlers } from '../../../memory/pin/space-adapter';

export const runtime='nodejs';
type Context={params:Promise<{id:string}>};
const api=spaceVisualPinHandlers(async(_request,spaceId)=>{
  const client=await createSupabase();
  return client?spaceVisualConnection(client,spaceId,{
    readAttachment:(owner,attachment)=>readAttachment(client,owner,attachment),
    summarize:(input,signal)=>summarizeVisualMemory(input,process.env,signal),
  }):null;
},request=>process.env.MARED_APP_URL||new URL(request.url).origin);

export async function GET(request:Request,context:Context) {return api.GET(request,(await context.params).id);}
export async function POST(request:Request,context:Context) {return api.POST(request,(await context.params).id);}
export async function DELETE(request:Request,context:Context) {return api.DELETE(request,(await context.params).id);}
