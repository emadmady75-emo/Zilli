import type { MessageCursor, MessagePage } from '../../../lib/timeline/messages.ts';
import { parseSpaceId } from '../../../lib/spaces/contracts.ts';
import { SpaceTimelineUnavailable } from '../../../lib/timeline/server.ts';

const headers={'Cache-Control':'private, no-store','Cross-Origin-Resource-Policy':'same-origin'};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const timestamp=/^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:0\d|1[0-5]):[0-5]\d)$/;

function validTimestamp(stamp: string) {
  const match=timestamp.exec(stamp);
  if (!match || !Number.isFinite(Date.parse(stamp))) return false;
  const [year,month,day]=match.slice(1).map(Number);
  const leap=year%4===0&&(year%100!==0||year%400===0);
  return year>0 && day<=[31,leap?29:28,31,30,31,30,31,31,30,31,30,31][month-1];
}


export function messagesHandler(readPage: (cursor: MessageCursor | null, limit:number,spaceId:string|null) => Promise<MessagePage | null>) {
  return async (request: Request) => {
    const issue=(code: string,status: number)=>Response.json({code},{status,headers});
    const query=new URL(request.url).searchParams;
    const scopes=query.getAll('spaceId');
    const spaceId=parseSpaceId(scopes[0]);
    if(scopes.length>1||spaceId===undefined)return issue('invalid_space',400);
    const at=query.getAll('beforeAt'), ids=query.getAll('beforeId');
    const compact=query.getAll('before'), limits=query.getAll('limit');
    if(limits.length>1||limits.some(limit=>!/^([1-9]\d?|100)$/.test(limit)))return issue('invalid_limit',400);
    const limit=Number(limits[0]??35);
    let cursor: MessageCursor | null=null;
    if(compact.length){
      if(compact.length!==1||at.length||ids.length||!/^[A-Za-z0-9_-]{1,160}$/.test(compact[0]))return issue('invalid_cursor',400);
      try{
        const value=JSON.parse(Buffer.from(compact[0],'base64url').toString('utf8'));
        if(typeof value?.created_at!=='string'||!validTimestamp(value.created_at)||typeof value?.id!=='string'||!uuid.test(value.id))return issue('invalid_cursor',400);
        cursor={created_at:value.created_at,id:value.id};
      }catch{return issue('invalid_cursor',400);}
    }else if (at.length || ids.length) {
      if (at.length!==1 || ids.length!==1 || !validTimestamp(at[0]) || !uuid.test(ids[0])) return issue('invalid_cursor',400);
      cursor={created_at:at[0],id:ids[0]};
    }
    try {
      const page=await readPage(cursor,limit,spaceId);
      return page?Response.json({...page,hasMore:page.nextCursor!==null},{headers}):issue('unauthorized',401);
    } catch(error) {return error instanceof SpaceTimelineUnavailable?issue('space_unavailable',404):issue('unavailable',503);}
  };
}
