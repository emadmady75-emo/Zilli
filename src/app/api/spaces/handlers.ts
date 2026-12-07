import { parseSpaceId,spaceFields,type Space,type SpaceFields,type SpacePatch } from '../../../lib/spaces/contracts.ts';

type SpaceStore={list:()=>Promise<Space[]>;create:(fields:SpaceFields)=>Promise<Space>;edit:(id:string,fields:SpacePatch)=>Promise<Space|null>;delete:(id:string)=>Promise<boolean>};
const headers={'Cache-Control':'private, no-store','Cross-Origin-Resource-Policy':'same-origin'};
const issue=(code:string,status:number)=>Response.json({code},{status,headers});

async function fields(request:Request) {
  const reader=request.body?.getReader();
  if(!reader)return null;
  try {
    const decoder=new TextDecoder('utf-8',{fatal:true});
    let size=0,text='';
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      size+=value.byteLength;
      if(size>8192){void reader.cancel().catch(()=>{});return null;}
      text+=decoder.decode(value,{stream:true});
    }
    return JSON.parse(text+decoder.decode()) as unknown;
  } catch {return null;}
  finally {reader.releaseLock();}
}

export function spacesHandlers(resolve:(request:Request)=>Promise<SpaceStore|null>,canonicalOrigin?:string) {
  const run=async(request:Request,write:boolean,fn:(store:SpaceStore)=>Promise<Response>)=>{
    if(write&&(request.headers.get('origin')!==(canonicalOrigin||new URL(request.url).origin)||request.headers.get('sec-fetch-site')==='cross-site'))return issue('unauthorized',403);
    try {const store=await resolve(request);return store?await fn(store):issue('unauthorized',401);}
    catch {return issue('storage_failed',503);}
  };
  const json=(request:Request)=>request.headers.get('content-type')?.split(';')[0]?.trim()?.toLowerCase()==='application/json';
  return {
    list:(request:Request)=>run(request,false,async store=>Response.json({spaces:await store.list()},{headers})),
    create:(request:Request)=>run(request,true,async store=>{
      if(!json(request))return issue('invalid',415);
      const input=spaceFields(await fields(request),true);
      return input?Response.json({space:await store.create(input)},{status:201,headers}):issue('invalid',400);
    }),
    edit:(request:Request,id:string)=>run(request,true,async store=>{
      const target=parseSpaceId(id);
      if(!target)return issue('invalid',400);
      if(!json(request))return issue('invalid',415);
      const input=spaceFields(await fields(request),false);
      if(!input)return issue('invalid',400);
      const space=await store.edit(target,input);
      return space?Response.json({space},{headers}):issue('space_unavailable',404);
    }),
    remove:(request:Request,id:string)=>run(request,true,async store=>{
      const target=parseSpaceId(id);
      if(!target)return issue('invalid',400);
      return await store.delete(target)?new Response(null,{status:204,headers}):issue('space_unavailable',404);
    }),
  };
}
