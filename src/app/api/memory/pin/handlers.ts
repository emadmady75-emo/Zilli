import { MAX_ATTACHMENT_BYTES } from '../../../../lib/attachments/accept.ts';
import type { Attachment } from '../../../../lib/attachments/types.ts';
import { ATTACHMENT_URL_PREFIX, attachmentPath } from '../../../../lib/attachments/validation.ts';
import {
  projectVisualPin, projectVisualSummary, safeVisualContext, unsafeVisualText, visualMime, visualObject,
  visualUuid, VISUAL_RECALL_LIMIT, type VisualSummary,
} from '../../../../lib/memory/visual.ts';
import type { VisualSummaryInput } from '../../../../lib/memory/visual-summary.ts';

type Result={data:unknown;error:{code?:string}|null};
type Write=(owner:string,revision:string,messageId:string,attachmentId:string,summary:VisualSummary)=>PromiseLike<Result>;
export type VisualPinConnection={
  owner:()=>Promise<string|null>;
  prepare:(messageId:string,attachmentId:string)=>PromiseLike<Result>;
  list?:()=>PromiseLike<Result>;
  browse?:()=>PromiseLike<Result>;
  activeSpace?:(owner:string)=>Promise<boolean>;
  remove:(id:string)=>PromiseLike<Result>;
  writer:()=>Write|null;
  readAttachment:(owner:string,attachment:Attachment)=>Promise<Uint8Array>;
  summarize:(input:VisualSummaryInput,signal:AbortSignal)=>Promise<VisualSummary|null>;
};

const headers={'Cache-Control':'private, no-store','Cross-Origin-Resource-Policy':'same-origin'};
const json=(data:object,status=200)=>Response.json(data,{status,headers});
const issue=(code:string,status:number)=>json({code},status);
const unavailable=()=>issue('unavailable',503);
const exact=(value:Record<string,unknown>,...keys:string[])=>Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const rpcIssue=(error:NonNullable<Result['error']>)=>error.code==='28000'||error.code==='42501'?issue('unauthorized',403):unavailable();

async function untilAbort<T>(signal:AbortSignal,work:()=>Promise<T>):Promise<T> {
  signal.throwIfAborted();
  let cancel!:()=>void;
  const aborted=new Promise<never>((_resolve,reject)=>{
    cancel=()=>reject(signal.reason);
    signal.addEventListener('abort',cancel,{once:true});
  });
  try {return await Promise.race([aborted,work()]);}
  finally {signal.removeEventListener('abort',cancel);}
}

async function readBody(request:Request):Promise<unknown> {
  if (request.headers.get('content-type')?.split(';',1)[0].trim().toLowerCase()!=='application/json') return issue('invalid',415);
  try {
    const reader=request.body?.getReader();
    if (!reader) return issue('invalid',400);
    try {
      const decoder=new TextDecoder('utf-8',{fatal:true});
      let raw='',size=0;
      for (;;) {
        const {done,value}=await reader.read();
        if (done) break;
        size+=value.byteLength;
        if (size>512) {void reader.cancel().catch(()=>{});return issue('invalid',413);}
        raw+=decoder.decode(value,{stream:true});
      }
      return JSON.parse(raw+decoder.decode());
    } finally {reader.releaseLock();}
  } catch {return issue('invalid',400);}
}

function canonicalAttachment(input:unknown,owner:string,requestedId:string):Attachment|null {
  if (!visualObject(input)) return null;
  const {id,name,mimeType,size,storagePath,url}=input;
  if (id!==requestedId.toLowerCase()||typeof name!=='string'||name.length>360||!visualMime(mimeType)||typeof size!=='number'||
      !Number.isSafeInteger(size)||size<1||size>MAX_ATTACHMENT_BYTES||typeof storagePath!=='string'||storagePath.length>83||
      url!==ATTACHMENT_URL_PREFIX+storagePath) return null;
  const target=attachmentPath(owner,storagePath.split('/'));
  return target&&target.id===id&&target.mimeType===mimeType?{id,name,mimeType,size,storagePath,url}:null;
}

export function visualPinHandlers<Scope extends []|[spaceId:string]=[]>(
  connect:(request:Request,...scope:Scope)=>Promise<VisualPinConnection|null>,expectedOrigin:(request:Request)=>string,
  scoped=false,
) {
  function guarded(handle:(request:Request,db:VisualPinConnection,owner:string,signal:AbortSignal)=>Promise<Response>,read=false,deadlineMs?:number) {
    return async (request:Request,...scope:Scope)=>{
      try {
        const origin=request.headers.get('origin'),site=request.headers.get('sec-fetch-site');
        if ((site&&site!=='same-origin')||!(origin===expectedOrigin(request)||(read&&origin===null&&(scoped||site==='same-origin')))) return issue('unauthorized',403);
        if (scoped&&!visualUuid(scope[0])) return issue('missing',404);
        const signal=deadlineMs?AbortSignal.any([request.signal,AbortSignal.timeout(deadlineMs)]):request.signal;
        const run=async()=>{
          const db=await connect(request,...scope);
          const owner=await db?.owner();
          if (!db||!visualUuid(owner)) return issue('unauthorized',401);
          signal.throwIfAborted();
          return await handle(request,db,owner,signal);
        };
        return await (deadlineMs?untilAbort(signal,run):run());
      } catch {return unavailable();}
    };
  }
  return {
    post:guarded(async (request,db,owner,signal)=>{
      const body=await readBody(request);
      if (body instanceof Response) return body;
      if (!visualObject(body)||!exact(body,'messageId','attachmentId')||!visualUuid(body.messageId)||!visualUuid(body.attachmentId)) return issue('invalid',400);
      const {messageId,attachmentId}=body;
      signal.throwIfAborted();
      const {data,error}=await db.prepare(messageId,attachmentId);
      signal.throwIfAborted();
      if (error) return rpcIssue(error);
      if (!visualObject(data)) return unavailable();
      function saved(payload:unknown) {
        const pin=projectVisualPin(payload);
        return pin&&pin.message_id===messageId.toLowerCase()&&pin.attachment_id===attachmentId.toLowerCase()?json({pin}):unavailable();
      }
      if (data.status==='existing') return saved(data.pin);
      if (data.status==='missing') return issue('missing',404);
      if (data.status==='unsupported') return issue('unsupported',422);
      if (data.status!=='ready'||!visualUuid(data.revision)||(data.language!=='ar'&&data.language!=='en')||
          !Array.isArray(data.context)||data.context.length>4) return unavailable();
      const attachment=canonicalAttachment(data.attachment,owner,attachmentId);
      if (!attachment) return unavailable();
      for (const item of data.context) {
        if (visualObject(item)&&item.source===true&&typeof item.text==='string'&&unsafeVisualText(item.text)) return issue('unsafe_source',422);
      }
      const write=db.writer();
      if (!write||signal.aborted) return unavailable();
      let bytes:Uint8Array;
      try {bytes=await db.readAttachment(owner,attachment);}
      catch (error) {
        return visualObject(error)&&error.code==='attachment_not_found'?issue('missing',404):unavailable();
      }
      if (bytes.byteLength!==attachment.size||signal.aborted) return unavailable();
      const generated=await db.summarize({bytes,mimeType:attachment.mimeType,name:attachment.name,language:data.language,context:safeVisualContext(data.context)},signal);
      const summary=projectVisualSummary(generated);
      if (!summary||signal.aborted) return issue('summary_unavailable',503);
      const result=await write(owner,data.revision,messageId,attachmentId,summary);
      if (result.error) return scoped?rpcIssue(result.error):unavailable();
      if (!visualObject(result.data)) return unavailable();
      if (result.data.status==='stale') return issue('stale',409);
      if (result.data.status==='limit') return issue('limit',409);
      if (scoped&&result.data.status==='missing') return issue('missing',404);
      return result.data.status==='saved'||result.data.status==='existing'?saved(result.data.pin):unavailable();
    },false,24_000),
    get:guarded(async (_request,db,owner)=>{
      if (scoped&&(!db.activeSpace||!await db.activeSpace(owner))) return issue('missing',404);
      if (db.browse) {
        const {data,error}=await db.browse();
        if (error) return rpcIssue(error);
        if (!Array.isArray(data)||data.length>100) return unavailable();
        const cards=data.flatMap(row=>{
          const pin=projectVisualPin(row);
          if (!pin||!visualObject(row)) return [];
          const attachment=canonicalAttachment(row.attachment,owner,pin.attachment_id);
          if (scoped&&(!attachment||(attachment.mimeType==='application/pdf')!==(pin.kind==='pdf'))) return [];
          return [{...pin,...(attachment?{attachment}:{})}];
        });
        return json(scoped?{files:cards}:{pins:cards});
      }
      if (scoped||!db.list) return unavailable();
      const {data,error}=await db.list();
      if (error) return rpcIssue(error);
      if (!Array.isArray(data)||data.length>VISUAL_RECALL_LIMIT) return unavailable();
      const pins=data.map(projectVisualPin);
      if (pins.some(pin=>!pin)) return unavailable();
      return json({pins});
    },true),
    remove:guarded(async (request,db)=>{
      const suffix=new URL(request.url).pathname.split('/').filter(Boolean).at(-1);
      const body=scoped||suffix==='pin'?await readBody(request):{id:suffix};
      if (body instanceof Response) return body;
      if (!visualObject(body)||!exact(body,'id')||!visualUuid(body.id)) return issue('invalid',400);
      const {data,error}=await db.remove(body.id);
      if (error) return rpcIssue(error);
      return data==='deleted'?json({status:data}):data==='missing'?issue('missing',404):unavailable();
    }),
  };
}
