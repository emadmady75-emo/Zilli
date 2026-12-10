import { parseSpaceId } from '../../../lib/spaces/contracts.ts';
import { createSpaceTask,deleteSpaceTask,editSpaceTask,executeSpaceAction,parseSpaceActionInput,readSpaceTasks,taskFields,type TaskDb } from '../../../lib/spaces/tasks.ts';

export type TaskSession={db:TaskDb;uid:string};
export type ResolveTaskSession=(request:Request)=>Promise<TaskSession|null>;
const headers={'Cache-Control':'private, no-store','Cross-Origin-Resource-Policy':'same-origin'};
const issue=(code:string,status:number)=>Response.json({code},{status,headers});
const json=(request:Request)=>request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()==='application/json';

export async function taskSession(db:TaskDb|null):Promise<TaskSession|null> {
  if(!db)return null;
  const {data:claims,error:authError}=await db.auth.getClaims();
  const uid=claims?.claims.sub;
  if(authError||typeof uid!=='string'||!uid)return null;
  const {data:profile,error}=await db.from('user_profiles').select('onboarding_completed').eq('user_id',uid).maybeSingle();
  if(error)throw error;
  return profile?.onboarding_completed?{db,uid}:null;
}

async function payload(request:Request) {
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

function sameOrigin(request:Request,canonicalOrigin?:string) {
  return request.headers.get('origin')===(canonicalOrigin||new URL(request.url).origin)&&request.headers.get('sec-fetch-site')!=='cross-site';
}

export function liveActionHandler(resolve:ResolveTaskSession,canonicalOrigin?:string) {
  const send=(status:'invalid'|'unavailable',httpStatus:number)=>Response.json({status},{status:httpStatus,headers});
  return async(request:Request)=>{
    if(!sameOrigin(request,canonicalOrigin)){
      console.warn('[zilli.live-task]',{stage:'origin',status:403});
      return issue('unauthorized',403);
    }
    try {
      const session=await resolve(request);
      if(!session){console.warn('[zilli.live-task]',{stage:'session',status:401});return issue('unauthorized',401);}
      if(!json(request))return send('invalid',415);
      const input=parseSpaceActionInput(await payload(request));
      if(!input){console.warn('[zilli.live-task]',{stage:'payload',status:400});return send('invalid',400);}
      const result=await executeSpaceAction(session.db,session.uid,null,input,{idempotencyKey:request.headers.get('idempotency-key')??undefined});
      const status=result.status==='invalid'?400:result.status==='unavailable'?503:200;
      if(result.status!=='created'&&result.status!=='completed'&&result.status!=='listed'&&result.status!=='inspected')
        console.warn('[zilli.live-task]',{stage:'action',action:input.action,result:result.status});
      return Response.json(result,{status,headers});
    } catch {console.warn('[zilli.live-task]',{stage:'handler',status:503});return send('unavailable',503);}
  };
}

export function tasksHandlers(resolve:ResolveTaskSession,canonicalOrigin?:string) {
  const run=async(request:Request,id:string,write:boolean,fn:(session:TaskSession,spaceId:string)=>Promise<Response>)=>{
    if(write&&!sameOrigin(request,canonicalOrigin))return issue('unauthorized',403);
    try {
      const session=await resolve(request);
      if(!session)return issue('unauthorized',401);
      const spaceId=parseSpaceId(id);
      return spaceId?await fn(session,spaceId):issue('invalid',400);
    } catch {return issue('storage_failed',503);}
  };
  return {
    list:(request:Request,id:string)=>run(request,id,false,async({db,uid},spaceId)=>{
      const board=await readSpaceTasks(db,uid,spaceId);
      return board?Response.json(board,{headers}):issue('space_not_found',404);
    }),
    create:(request:Request,id:string)=>run(request,id,true,async({db,uid},spaceId)=>{
      if(!json(request))return issue('invalid',415);
      const fields=taskFields(await payload(request),true);
      if(!fields)return issue('invalid',400);
      const result=await createSpaceTask(db,uid,spaceId,fields);
      return result.status==='created'?Response.json({task:result.task},{status:201,headers})
        :issue(result.status,result.status==='invalid'?400:404);
    }),
    edit:(request:Request,id:string,taskId:string)=>run(request,id,true,async({db,uid},spaceId)=>{
      const target=parseSpaceId(taskId);
      if(!target)return issue('invalid',400);
      if(!json(request))return issue('invalid',415);
      const fields=taskFields(await payload(request),false);
      if(!fields)return issue('invalid',400);
      const task=await editSpaceTask(db,uid,spaceId,target,fields);
      return task?Response.json({task},{headers}):issue('task_not_found',404);
    }),
    remove:(request:Request,id:string,taskId:string)=>run(request,id,true,async({db,uid},spaceId)=>{
      const target=parseSpaceId(taskId);
      if(!target)return issue('invalid',400);
      return await deleteSpaceTask(db,uid,spaceId,target)?new Response(null,{status:204,headers}):issue('task_not_found',404);
    }),
  };
}
