import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/types';
import { AttachmentError, readAttachment } from './store.ts';
import { attachmentPath, sanitizeAttachmentName } from './validation.ts';

type Db=Pick<SupabaseClient<Database>,'auth'|'rpc'|'storage'>;
const headers={'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin','Content-Security-Policy':"sandbox; default-src 'none'"};
const issue=(status:number)=>new Response(null,{status,headers});
export async function serveAttachment(db:Db|null,segments:readonly string[]) {
  try {
    const auth=await db?.auth.getClaims(), uid=auth?.data?.claims.sub;
    if(!db||auth?.error||typeof uid!=='string')return issue(401);
    const target=attachmentPath(uid,segments);
    if(!target)return issue(404);
    const {data,error}=await db.rpc('get_message_upload',{p_storage_path:target.storagePath});
    if(error)return issue(503);
    if(!data||data.storagePath!==target.storagePath)return issue(404);
    const bytes=await readAttachment(db,uid,data);
    const name=sanitizeAttachmentName(data.name,target.ext);
    const filename=encodeURIComponent(name.toWellFormed()).replace(/['()*]/g,c=>`%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    const inline=target.mimeType.startsWith('image/');
    return new Response(bytes,{headers:{...headers,'Content-Type':target.mimeType.startsWith('text/')?`${target.mimeType}; charset=utf-8`:target.mimeType,'Content-Length':String(bytes.length),'Content-Disposition':`${inline?'inline':'attachment'}; filename="attachment.${target.ext}"; filename*=UTF-8''${filename}`}});
  }catch(error){return issue(error instanceof AttachmentError&&error.code==='attachment_not_found'?404:503);}
}
