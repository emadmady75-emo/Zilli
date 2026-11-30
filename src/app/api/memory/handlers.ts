import type { LifePace, MemoryMirrorChange, MemoryMirrorView } from './contract.ts';

type Reply = { data:unknown; error:{code:string}|null };
export type MemoryConnection = {
  owner:()=>Promise<string|null>;
  read:()=>PromiseLike<Reply>;
  update:(revision:string|null,change:MemoryMirrorChange)=>PromiseLike<Reply>;
  titles:(pin:string|null)=>PromiseLike<Reply>;
};
const headers={'Cache-Control':'private, no-store','Cross-Origin-Resource-Policy':'same-origin'};
const json=(value:object,status=200)=>Response.json(value,{status,headers});
const issue=(code:string,status:number)=>json({code},status);
const unauthorized=(status:number)=>issue('unauthorized',status);
const unavailable=()=>issue('unavailable',503);
const uuid=(v:unknown):v is string=>typeof v==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const pace=(v:unknown):v is LifePace=>v==='calm'||v==='balanced'||v==='fast';
const traitKey=(v:unknown):v is string=>typeof v==='string'&&/^[a-z][a-z0-9_]{0,23}$/.test(v)&&v!=='constructor'&&v!=='prototype';
const text=(v:unknown,max:number):v is string=>typeof v==='string'&&[...v].length<=max&&!v.includes('\0');
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const exact=(v:Record<string,unknown>,...keys:string[])=>Object.keys(v).length===keys.length&&keys.every(key=>Object.hasOwn(v,key));
const position=(v:unknown):v is number=>typeof v==='number'&&Number.isInteger(v)&&v>=1&&v<=8;
const sessionError=(code:string)=>code==='28000'||code==='42501';

function projectView(data:unknown):MemoryMirrorView|null {
  if (!object(data)) return null;
  const {revision,bio_summary,life_pace,core_traits,preferences,open_loops,vault_count}=data;
  if (!(revision===null||uuid(revision)) || !text(bio_summary,600) || !pace(life_pace) ||
    typeof vault_count!=='number' || !Number.isSafeInteger(vault_count) || vault_count<0 ||
    !object(core_traits) || Object.keys(core_traits).length>8 || !Array.isArray(preferences) || preferences.length>8 ||
    !Array.isArray(open_loops) || open_loops.length>20) return null;
  const projected:MemoryMirrorView={revision,bio_summary,life_pace,vault_count,core_traits:{},preferences:[],open_loops:[]};
  for(const [key,value] of Object.entries(core_traits)) {
    if (!traitKey(key)||!text(value,120)) return null;
    projected.core_traits[key]=value;
  }
  for(const item of preferences) {
    if (!object(item)||!position(item.position)||!text(item.value,120)) return null;
    projected.preferences.push({position:item.position,value:item.value});
  }
  for(const item of open_loops) {
    if (!object(item)||!uuid(item.id)||!text(item.topic,120)||!(item.context===null||text(item.context,280))) return null;
    projected.open_loops.push({id:item.id,topic:item.topic,context:item.context});
  }
  return projected;
}

function parseChange(data:unknown):MemoryMirrorChange|null {
  if (!object(data)) return null;
  const {kind,expected,value,key,position:pos,id,action}=data;
  if (kind==='loop' && exact(data,'kind','id','action') && uuid(id) && (action==='resolve'||action==='delete')) return {kind,id,action};
  if (kind==='pace' && exact(data,'kind','expected','value') && pace(expected) && pace(value)) return {kind,expected,value};
  if (kind==='bio' && exact(data,'kind','expected','value') && text(expected,600) && (value===null||text(value,600))) return {kind,expected,value};
  if (text(expected,120) && (value===null||text(value,120))) {
    if (kind==='trait' && exact(data,'kind','key','expected','value') && traitKey(key)) return {kind,key,expected,value};
    if (kind==='preference' && exact(data,'kind','position','expected','value') && position(pos)) return {kind,position:pos,expected,value};
  }
  return null;
}

async function payload(request:Request,limit:number):Promise<unknown> {
  if (request.headers.get('content-type')?.split(';',1)[0].trim().toLowerCase()!=='application/json') return issue('invalid',415);
  try {
    const reader=request.body?.getReader();
    if (!reader) return issue('invalid',400);
    const decoder=new TextDecoder('utf-8',{fatal:true});
    let body='',size=0;
    try {
      for (;;) {
        const {done,value}=await reader.read();
        if (done) break;
        size+=value.byteLength;
        if (size>limit) {void reader.cancel().catch(()=>{});return issue('invalid',413);}
        body+=decoder.decode(value,{stream:true});
      }
      return JSON.parse(body+decoder.decode());
    } finally {reader.releaseLock();}
  } catch {return issue('invalid',400);}
}

export function memoryHandlers(connect:()=>Promise<MemoryConnection|null>,expectedOrigin:(request:Request)=>string) {
  function guarded(body:(request:Request,db:MemoryConnection)=>Promise<Response>,read=false) {
    return async (request:Request)=>{
      try {
        const origin=request.headers.get('origin');
        const site=request.headers.get('sec-fetch-site');
        // Same-origin browser GET fetches normally omit Origin; mutations must supply it.
        if ((site && site!=='same-origin') || !(origin===expectedOrigin(request) || (read && origin===null && site==='same-origin'))) return unauthorized(403);
        const db=await connect();
        if (!db||!uuid(await db.owner())) return unauthorized(401);
        return await body(request,db);
      } catch {return unavailable();}
    };
  }
  return {
    get:guarded(async (_request,db)=>{
      const {data,error}=await db.read();
      if (error) return sessionError(error.code)?unauthorized(403):unavailable();
      const view=projectView(data);
      return view?json(view):unavailable();
    },true),
    update:guarded(async (request,db)=>{
      const body=await payload(request,8192);
      if (body instanceof Response) return body;
      if (!object(body)||!exact(body,'revision','change')||!(body.revision===null||uuid(body.revision))) return issue('invalid',400);
      const change=parseChange(body.change);
      if (!change) return issue('invalid',400);
      const {data,error}=await db.update(body.revision,change);
      if (error) return sessionError(error.code)?unauthorized(403):error.code==='22023'?issue('invalid',400):unavailable();
      if (data==='stale'||data==='duplicate') return issue(data,409);
      if (data==='missing') return issue(data,404);
      return data==='applied'||data==='unchanged'?json({status:data}):unavailable();
    }),
    titles:guarded(async (request,db)=>{
      const body=await payload(request,128);
      if (body instanceof Response) return body;
      if (!object(body)||!exact(body,'pin')||!(body.pin===null || (typeof body.pin==='string'&&/^[0-9]{4}$/.test(body.pin)))) return issue('invalid',400);
      const {data,error}=await db.titles(body.pin);
      if (error) return sessionError(error.code)?unauthorized(403):unavailable();
      if (!object(data)) return unavailable();
      if (data.status==='pin_required') return issue('pin_required',403);
      if (data.status==='invalid') return issue('pin_invalid',403);
      if (data.status==='blocked') return issue('pin_blocked',429);
      if (data.status!=='ok'||!Array.isArray(data.titles)||data.titles.length>20||!data.titles.every(title=>text(title,120))) return unavailable();
      return json({titles:data.titles});
    }),
  };
}
