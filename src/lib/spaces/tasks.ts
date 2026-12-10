import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, SpaceTask, SpaceTaskInsert, SpaceTaskPatch } from '../supabase/types.ts';
import { parseSpaceActionInput,type SpaceActionInput } from './action-input.ts';
import { parseSpaceId } from './contracts.ts';
import { spaceNameKey,spaceTextKey } from './name.ts';
import { readSpaceFileSummaries } from './workspace-snapshot.ts';

export type { SpaceTask };
export { parseSpaceActionInput,type SpaceActionInput } from './action-input.ts';
export type TaskDb=SupabaseClient<Database>;
type TaskCreate=Pick<SpaceTaskInsert,'title'|'due_date'|'source_message_id'>;
type SpaceRef={id:string;title:string};
const taskColumns='id,space_id,title,status,due_date,source_message_id,created_at,updated_at';
const pageSize=100;

function text(input:unknown,max:number) {
  if(typeof input!=='string'||input.length>2*max||/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(input))return null;
  const value=input.trim();
  return [...value].length<=max?value:null;
}
function record(input:unknown):Record<string,unknown>|null {
  return input&&typeof input==='object'&&!Array.isArray(input)?input as Record<string,unknown>:null;
}

export function taskFields(value:unknown,create:true):TaskCreate|null;
export function taskFields(value:unknown,create:false):SpaceTaskPatch|null;
export function taskFields(value:unknown,create:boolean):Partial<TaskCreate>&SpaceTaskPatch|null {
  const input=record(value);
  const allowed=['title','due_date',create?'source_message_id':'status'];
  if(!input||!Object.keys(input).length||Object.keys(input).some(key=>!allowed.includes(key)))return null;
  const result:Partial<TaskCreate>&SpaceTaskPatch={};
  if(create||Object.hasOwn(input,'title')){
    const title=text(input.title,400);
    if(!title)return null;
    result.title=title;
  }
  if(Object.hasOwn(input,'due_date')){
    const due=input.due_date===null?null:text(input.due_date,64);
    if(due===null&&input.due_date!==null)return null;
    result.due_date=due||null;
  }
  if(Object.hasOwn(input,'status')){
    if(input.status!=='todo'&&input.status!=='done')return null;
    result.status=input.status;
  }
  if(Object.hasOwn(input,'source_message_id')){
    const source=input.source_message_id===null?null:parseSpaceId(input.source_message_id);
    if(!source&&input.source_message_id!==null)return null;
    result.source_message_id=source;
  }
  return result;
}

async function getActiveSpace(db:TaskDb,uid:string,id:string):Promise<SpaceRef|null> {
  const {data,error}=await db.from('spaces').select('id,title').eq('user_id',uid).eq('id',id).eq('is_archived',false).maybeSingle();
  if(error)throw error;
  return data;
}

export async function readSpaceTasks(db:TaskDb,uid:string,spaceId:string) {
  if(!await getActiveSpace(db,uid,spaceId))return null;
  const tasks:SpaceTask[]=[];
  for(let offset=0;;offset+=pageSize){
    const {data,error}=await db.from('space_tasks').select(taskColumns).eq('user_id',uid).eq('space_id',spaceId)
      .order('status',{ascending:false}).order('created_at',{ascending:false}).order('id',{ascending:false}).range(offset,offset+pageSize-1);
    if(error)throw error;
    tasks.push(...data);
    if(data.length<pageSize)break;
  }
  const todoCount=tasks.filter(task=>task.status==='todo').length;
  return {tasks,todoCount,doneCount:tasks.length-todoCount};
}

async function messageInRoom(db:TaskDb,uid:string,spaceId:string|null,sourceId:string,userOnly=false) {
  let query=db.from('messages').select('id').eq('id',sourceId).eq('user_id',uid);
  query=spaceId?query.eq('space_id',spaceId):query.is('space_id',null);
  if(userOnly)query=query.eq('role','user');
  const {data,error}=await query.maybeSingle();
  if(error)throw error;
  return !!data;
}

async function touchSpace(db:TaskDb,uid:string,space:SpaceRef) {
  // 019 grants UPDATE on title, not updated_at. A same-title update fires the
  // clock trigger; the compare predicate prevents overwriting a concurrent rename.
  try {
    for(let remaining=3;remaining>0;remaining--){
      const {data,error}=await db.from('spaces').update({title:space.title}).eq('id',space.id).eq('user_id',uid)
        .eq('is_archived',false).eq('title',space.title).select('id').maybeSingle();
      if(error)throw error;
      if(data)return;
      const refreshed=await getActiveSpace(db,uid,space.id);
      if(!refreshed)return;
      space=refreshed;
    }
    throw new Error('Space title changed during task creation');
  } catch {
    // The task has committed already. Do not tell the client to retry an insert
    // or roll back a task a different request may have edited in the meantime.
    console.warn('[zilli.spaces] activity timestamp unavailable after task creation');
  }
}

async function insertTask(db:TaskDb,uid:string,space:SpaceRef,fields:TaskCreate,id?:string) {
  const row:SpaceTaskInsert={user_id:uid,space_id:space.id,title:fields.title,
    due_date:fields.due_date??null,source_message_id:fields.source_message_id??null,status:'todo'};
  return id?db.from('space_tasks').upsert({...row,id},{onConflict:'id',ignoreDuplicates:true}).select(taskColumns).maybeSingle()
    :db.from('space_tasks').insert(row).select(taskColumns).single();
}

export async function createSpaceTask(db:TaskDb,uid:string,spaceId:string,fields:TaskCreate) {
  const space=await getActiveSpace(db,uid,spaceId);
  if(!space)return {status:'space_not_found'} as const;
  if(fields.source_message_id&&!await messageInRoom(db,uid,spaceId,fields.source_message_id))return {status:'invalid'} as const;
  const {data,error}=await insertTask(db,uid,space,fields);
  if(error||!data)throw error??new Error('Task insert returned no row');
  await touchSpace(db,uid,space);
  return {status:'created',task:data} as const;
}

export async function editSpaceTask(db:TaskDb,uid:string,spaceId:string,id:string,fields:SpaceTaskPatch) {
  const {data,error}=await db.from('space_tasks').update(fields).eq('id',id).eq('user_id',uid).eq('space_id',spaceId).select(taskColumns).maybeSingle();
  if(error)throw error;
  return data;
}

export async function deleteSpaceTask(db:TaskDb,uid:string,spaceId:string,id:string) {
  const {data,error}=await db.from('space_tasks').delete().eq('id',id).eq('user_id',uid).eq('space_id',spaceId).select('id').maybeSingle();
  if(error)throw error;
  return !!data;
}

export type SpaceActionOptions={requestId?:string;idempotencyKey?:string;sourceMessageId?:string|null};
type ActionSuccess<S extends 'created'|'completed'>={status:S;space:SpaceRef;task:SpaceTask};
type ActionFailure<S extends string>={status:S;spaces?:SpaceRef[]};
type TaskBrief=Pick<SpaceTask,'id'|'title'|'due_date'>;
type TaskGroup={space:SpaceRef;tasks:TaskBrief[];todoCount:number};
type CreateSuccess=ActionSuccess<'created'>&{ok:true;alreadyExists:boolean};
export type SpaceActionResult=CreateSuccess|ActionSuccess<'completed'>
  |{status:'listed';space:SpaceRef;tasks:Pick<SpaceTask,'title'|'due_date'>[];todoCount:number}
  |{status:'listed';groups:TaskGroup[];todoCount:number}
  |({status:'inspected';files:{title:string;summary:string}[]}&TaskGroup)
  |ActionFailure<'space_not_found'>|ActionFailure<'space_ambiguous'>|ActionFailure<'task_not_found'>
  |ActionFailure<'task_ambiguous'>|ActionFailure<'invalid'>|ActionFailure<'unavailable'>;

export function spaceActionOptionsForChat(savedUserMessageId:string):SpaceActionOptions {
  return {sourceMessageId:savedUserMessageId,requestId:savedUserMessageId};
}

function titleMatches<T extends {title:string}>(rows:T[],name:string,workspace=false):T[] {
  const needle=spaceTextKey(name);
  if(!needle)return [];
  const normalized=rows.map(row=>({row,title:spaceTextKey(row.title)}));
  const exact=normalized.filter(item=>item.title===needle);
  if(exact.length)return exact.map(item=>item.row);
  if(!workspace)return needle.length>=2?normalized.filter(item=>` ${item.title} `.includes(` ${needle} `)).map(item=>item.row):[];
  const key=spaceNameKey(name),options=rows.map(row=>({row,key:spaceNameKey(row.title)}));
  const equivalent=options.filter(item=>item.key===key);
  return (equivalent.length?equivalent:key.length>=2?options.filter(item=>` ${item.key} `.includes(` ${key} `)):[]).map(item=>item.row);
}

async function activeSpaces(db:TaskDb,uid:string):Promise<SpaceRef[]> {
  const {data,error}=await db.rpc('list_spaces');
  if(error||!Array.isArray(data))throw error??new Error('Spaces unavailable');
  return data.filter(space=>space.user_id===uid&&!space.is_archived).map(({id,title})=>({id,title}));
}

async function openTasks(db:TaskDb,uid:string,spaceId:string) {
  const tasks:Pick<SpaceTask,'id'|'title'>[]=[];
  for(let offset=0;;offset+=pageSize){
    const {data,error}=await db.from('space_tasks').select('id,title').eq('user_id',uid).eq('space_id',spaceId)
      .eq('status','todo').order('id').range(offset,offset+pageSize-1);
    if(error)throw error;
    tasks.push(...data);
    if(data.length<pageSize)return tasks;
  }
}

async function taskBrief(db:TaskDb,uid:string,space:SpaceRef):Promise<TaskGroup> {
  const {data,count,error}=await db.from('space_tasks').select('id,title,due_date',{count:'exact'}).eq('user_id',uid)
    .eq('space_id',space.id).eq('status','todo').order('created_at',{ascending:false}).order('id',{ascending:false}).limit(10);
  if(error||!data)throw error??new Error('Tasks unavailable');
  return {space,tasks:data,todoCount:count??data.length};
}

async function listTaskGroups(db:TaskDb,uid:string,spaces:SpaceRef[]):Promise<SpaceActionResult> {
  const groups:TaskGroup[]=[];
  // Fan out in bounded batches; list_spaces has no fixed Space count limit.
  for(let offset=0;offset<spaces.length;offset+=8){
    const batch=await Promise.all(spaces.slice(offset,offset+8).map(space=>taskBrief(db,uid,space)));
    groups.push(...batch.filter(group=>group.todoCount>0));
  }
  return {status:'listed',groups,todoCount:groups.reduce((total,group)=>total+group.todoCount,0)};
}

async function completeTask(db:TaskDb,uid:string,scope:SpaceRef|null,hintId:string|undefined,
  action:Extract<SpaceActionInput,{action:'complete_task'}>):Promise<SpaceActionResult> {
  let space:SpaceRef|null=scope;
  let match:Pick<SpaceTask,'id'|'title'>;
  if(action.taskId){
    let query=db.from('space_tasks').select('id,space_id,title').eq('id',action.taskId).eq('user_id',uid).eq('status','todo');
    if(scope)query=query.eq('space_id',scope.id);
    const {data,error}=await query.maybeSingle();
    if(error)throw error;
    if(!data)return {status:'task_not_found'};
    space=scope??await getActiveSpace(db,uid,data.space_id);
    if(!space)return {status:'task_not_found'};
    // ID plus title must name the same row. A partial title can also refer to
    // a different exact task, so do not use fuzzy corroboration on an ID write.
    if(action.title&&action.title!==data.title&&spaceTextKey(action.title)!==spaceTextKey(data.title))return {status:'invalid'};
    match=data;
  }else{
    if(!action.title)return {status:'invalid'};
    const spaces=scope?[scope]:await activeSpaces(db,uid);
    const tasks:(Pick<SpaceTask,'id'|'title'>&{space:SpaceRef})[]=[];
    for(let offset=0;offset<spaces.length;offset+=8){
      const batch=await Promise.all(spaces.slice(offset,offset+8).map(async space=>
        (await openTasks(db,uid,space.id)).map(task=>({...task,space}))));
      tasks.push(...batch.flat());
    }
    let matches=titleMatches(tasks,action.title);
    // The hint is only a tie-breaker within the strongest match tier, never a
    // reason to favor a fuzzy candidate over a global exact match. All candidate
    // Spaces came from the active owner-only lookup above.
    if(matches.length>1&&!scope&&hintId){
      const hinted=matches.filter(candidate=>candidate.space.id===hintId);
      if(hinted.length===1)matches=hinted;
    }
    if(matches.length>1)return {status:'task_ambiguous',spaces:[...new Map(matches.map(item=>[item.space.id,item.space])).values()]};
    if(!matches.length)return {status:'task_not_found'};
    match=matches[0];
    space=matches[0].space;
  }
  const {data:task,error}=await db.from('space_tasks').update({status:'done'}).eq('id',match.id).eq('user_id',uid)
    .eq('space_id',space.id).eq('status','todo').eq('title',match.title).select(taskColumns).maybeSingle();
  if(error)throw error;
  return task?{status:'completed',space,task}:{status:'task_not_found'};
}

function receiptId(uid:string,key:string):string {
  // UUID v8 (application-defined). The task claims the key through its PK,
  // independently of model wording or the selected destination.
  const h=createHash('sha256').update(JSON.stringify(['zilli:space-task:v1',uid,key])).digest('hex');
  const variant=(8+(Number.parseInt(h[16],16)&3)).toString(16);
  return `${h.slice(0,8)}-${h.slice(8,12)}-8${h.slice(13,16)}-${variant}${h.slice(17,20)}-${h.slice(20,32)}`;
}

function created(space:SpaceRef,task:SpaceTask,alreadyExists:boolean):CreateSuccess {
  return {status:'created',ok:true,alreadyExists,space,task};
}

async function readReceipt(db:TaskDb,uid:string,id:string):Promise<CreateSuccess|null> {
  const {data:task,error}=await db.from('space_tasks').select(taskColumns).eq('user_id',uid).eq('id',id).maybeSingle();
  if(error)throw error;
  if(!task)return null;
  const space=await getActiveSpace(db,uid,task.space_id);
  return space?created(space,task,true):null;
}

async function findExistingOpenTask(db:TaskDb,uid:string,space:SpaceRef,title:string):Promise<SpaceTask|null> {
  const key=spaceTextKey(title);
  const candidates=await openTasks(db,uid,space.id);
  for(const match of candidates){
    if(key?spaceTextKey(match.title)!==key:match.title!==title)continue;
    // Recheck the stored title and status: a concurrent edit may have changed
    // the row since the normalized lookup. Never rewrite an existing task.
    const {data,error}=await db.from('space_tasks').select(taskColumns).eq('user_id',uid).eq('space_id',space.id)
      .eq('id',match.id).eq('status','todo').eq('title',match.title).maybeSingle();
    if(error)throw error;
    if(data)return data;
  }
  return null;
}

export async function executeSpaceAction(db:TaskDb,uid:string,activeSpaceId:string|null,input:SpaceActionInput,options:SpaceActionOptions={}):Promise<SpaceActionResult> {
  const action=parseSpaceActionInput(input);
  const room=activeSpaceId===null?null:parseSpaceId(activeSpaceId);
  const source=options.sourceMessageId==null?null:parseSpaceId(options.sourceMessageId);
  const requestId=parseSpaceId(options.requestId);
  const key=options.idempotencyKey;
  if(!action||(activeSpaceId!==null&&!room)||(options.sourceMessageId!=null&&!source)
    ||(options.requestId!==undefined&&(!requestId||key!==undefined))
    ||(key!==undefined&&(typeof key!=='string'||!/^[A-Za-z0-9._:-]{1,200}$/.test(key))))return {status:'invalid'};
  try {
    const active=room?await getActiveSpace(db,uid,room):null;
    if(room&&!active)return {status:'space_not_found',spaces:await activeSpaces(db,uid)};
    if(source&&!await messageInRoom(db,uid,room??null,source,true))return {status:'unavailable'};
    const namespacedKey=requestId?`chat:${requestId}`:key?`live:${key}`:null;
    const id=action.action==='create_task'&&namespacedKey?receiptId(uid,namespacedKey):undefined;
    const explicit=!!(action.spaceId||action.spaceName);
    let space=explicit?null:active;
    if(action.spaceId){
      space=await getActiveSpace(db,uid,action.spaceId);
      if(!space)return {status:'space_not_found',spaces:await activeSpaces(db,uid)};
    }
    if(action.spaceName){
      const spaces=await activeSpaces(db,uid);
      const matches=titleMatches(spaces,action.spaceName,true);
      if(space){
        const id=space.id;
        if(!matches.some(match=>match.id===id))return {status:'invalid'};
      }else{
        if(matches.length>1)return {status:'space_ambiguous',spaces:matches};
        if(!matches.length)return {status:'space_not_found',spaces};
        space=matches[0];
      }
    }
    if(action.action==='list_tasks'){
      if(!space)return await listTaskGroups(db,uid,await activeSpaces(db,uid));
      const brief=await taskBrief(db,uid,space);
      return {status:'listed',...brief,tasks:brief.tasks.map(({title,due_date})=>({title,due_date}))};
    }
    if(action.action==='complete_task')return await completeTask(db,uid,space,action.contextSpaceId,action);
    if(!space&&action.action==='inspect_space'&&action.contextSpaceId){
      space=await getActiveSpace(db,uid,action.contextSpaceId);
    }
    if(!space)return {status:'space_not_found',spaces:await activeSpaces(db,uid)};
    if(action.action==='inspect_space'){
      const [brief,files]=await Promise.all([taskBrief(db,uid,space),readSpaceFileSummaries(db,space.id)]);
      if(!files)return {status:'unavailable'};
      if(!await getActiveSpace(db,uid,space.id))return {status:'space_not_found',spaces:await activeSpaces(db,uid)};
      return {status:'inspected',...brief,files:files.map(({title,summary})=>({title,summary}))};
    }
    if(action.action==='create_task'){
      const receipt=id?await readReceipt(db,uid,id):null;
      if(receipt)return receipt;
      // The existing PK fence makes the same create request replayable. Open
      // title de-duplication is a read-before-insert, not a uniqueness guarantee
      // across independent requests. A permanent title-derived ID would block
      // creating a new task after completing an older one with that title.
      const existing=await findExistingOpenTask(db,uid,space,action.title);
      if(existing)return created(space,existing,true);
      const {data:task,error}=await insertTask(db,uid,space,{title:action.title,due_date:action.dueDate,
        source_message_id:room===space.id?source:null},id);
      if(error||!task){
        // Concurrent insert or transport failure after commit: only an owned,
        // still-active persisted receipt permits an affirmative result.
        const receipt=id?await readReceipt(db,uid,id):null;
        if(receipt&&error)await touchSpace(db,uid,receipt.space);
        return receipt??{status:'unavailable'};
      }
      await touchSpace(db,uid,space);
      return created(space,task,false);
    }
    return {status:'invalid'};
  } catch {return {status:'unavailable'};}
}
