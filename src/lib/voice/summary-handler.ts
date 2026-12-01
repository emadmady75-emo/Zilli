import { isVaultPlaceholder, vaultGate } from '../memory/vault.ts';
import { parseVoiceSummaryCard, projectVoiceSummaryCard, validVoiceDuration, voiceSummaryObject, type VoiceSummaryCard } from './summary-card.ts';

export type VoiceExchange={id:string;user:string;assistant:string};
export type VoiceSummaryInput={language:'en'|'ar';companionName:string;exchanges:VoiceExchange[]};
export type VoiceSummaryConnection={
  owner:string;
  prepare:(callId:string)=>Promise<unknown>;
  summarize:(input:VoiceSummaryInput,signal:AbortSignal)=>Promise<unknown>;
  commit:(owner:string,callId:string,capture:string,card:VoiceSummaryCard,nextStepIds:string[])=>Promise<unknown>;
};
const headers={'Cache-Control':'private, no-store'};
const issue=(code:string,status:number)=>Response.json({code},{status,headers});
const noSummary=()=>new Response(null,{status:204,headers});
const livePlaceholders=new Set(['[Live search reply — shown in this session]','[رد بحث مباشر — يظهر في الجلسة الحالية]']);
const uuid=(id:unknown):id is string=>typeof id==='string'&&id.length===36&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id);
const safeReply=(value:unknown):value is string=>typeof value==='string'&&value.length<=8000&&!!value.trim()&&
  !isVaultPlaceholder(value)&&!livePlaceholders.has(value.trim());
const reply=(row:unknown)=>{
  if (!voiceSummaryObject(row)||!uuid(row.id)||row.role!=='assistant'||row.mood_tag!=='call_summary'||
    typeof row.created_at!=='string'||!Number.isFinite(Date.parse(row.created_at))||!parseVoiceSummaryCard(row.content)) return issue('storage_failed',503);
  return Response.json({message:{id:row.id,role:row.role,mood_tag:row.mood_tag,content:row.content,created_at:row.created_at,attachments:[]}},{headers});
};

async function readSmallJson(request:Request):Promise<unknown> {
  if (!request.body) return null;
  const reader=request.body.getReader();
  const decode=new TextDecoder('utf-8',{fatal:true});
  let size=0, raw='';
  try {
    for (;;) {
      const {done,value}=await reader.read();
      if (done) break;
      size+=value.byteLength;
      if (size>512) {void reader.cancel().catch(()=>{});return null;}
      raw+=decode.decode(value,{stream:true});
    }
    return JSON.parse(raw+decode.decode());
  } catch {return null;} finally {reader.releaseLock();}
}

/** A single injected boundary for tests; the caller never supplies transcript/task data. */
export function voiceSummaryHandler(connect:()=>Promise<VoiceSummaryConnection|null>,expectedOrigin:(request:Request)=>string) {
  return async function post(request:Request) {
    if (request.headers.get('origin')!==expectedOrigin(request)||request.headers.get('sec-fetch-site')==='cross-site') return issue('unauthorized',403);
    const body=await readSmallJson(request);
    if (!voiceSummaryObject(body)||Object.keys(body).length!==2||!uuid(body.callId)||!validVoiceDuration(body.durationMs)) return issue('invalid',400);
    try {
      const db=await connect();
      if (!db) return issue('unauthorized',401);
      const captured=await db.prepare(body.callId);
      if (!voiceSummaryObject(captured)) return issue('storage_failed',503);
      if (captured.status==='unauthorized') return issue('unauthorized',403);
      if (captured.status==='insufficient') return noSummary();
      if (captured.status==='existing') return reply(captured.message);
      if (captured.status!=='ready'||!uuid(captured.capture)||!Array.isArray(captured.exchanges)||
        (captured.language!=='ar'&&captured.language!=='en')) return issue('storage_failed',503);
      const exchanges:VoiceExchange[]=[];
      for (const pair of captured.exchanges.slice(-10)) {
        if (!voiceSummaryObject(pair)||!uuid(pair.id)||!safeReply(pair.user)||!safeReply(pair.assistant)||vaultGate(pair.user)) continue;
        exchanges.push({id:pair.id,user:pair.user,assistant:pair.assistant});
      }
      if (exchanges.length<2) return noSummary();
      const companionName=typeof captured.companionName==='string'?captured.companionName.slice(0,80):'';
      if (request.signal.aborted) return issue('provider_failed',503);
      let model:unknown;
      try {model=await db.summarize({language:captured.language,companionName,exchanges},request.signal);}
      catch {return issue('provider_failed',503);}
      if (!voiceSummaryObject(model)||request.signal.aborted) return issue('provider_failed',503);
      const card=projectVoiceSummaryCard({version:1,title:model.title,bullets:model.bullets,durationMs:body.durationMs});
      if (!card) return issue('provider_failed',503);
      const userIds=new Set(exchanges.map(pair=>pair.id));
      const selected=Array.isArray(model.nextStepSourceIds)?model.nextStepSourceIds.slice(0,20):[];
      const nextStepIds=[...new Set(selected.filter(id=>uuid(id)&&userIds.has(id)))].slice(0,5);
      const result=await db.commit(db.owner,body.callId,captured.capture,card,nextStepIds);
      if (!voiceSummaryObject(result)) return issue('storage_failed',503);
      if (result.status==='stale') return issue('stale',409);
      return result.status==='saved'||result.status==='existing'?reply(result.message):issue('storage_failed',503);
    } catch {return issue('storage_failed',503);}
  };
}
