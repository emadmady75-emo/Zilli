import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, SpaceTask, SpaceTaskInsert, SpaceTaskPatch } from '../supabase/types.ts';
import { parseSpaceId } from './contracts.ts';
import { spaceNameKey,spaceTextKey } from './name.ts';

export type { SpaceTask };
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

export type SpaceActionInput={action:'create_task'|'complete_task';spaceName?:string;title:string;dueDate?:string}
  |{action:'list_tasks';spaceName?:string};
export type SpaceActionOptions={requestId?:string;idempotencyKey?:string;sourceMessageId?:string|null};
type ActionSuccess<S extends 'created'|'completed'>={status:S;space:SpaceRef;task:SpaceTask};
type ActionFailure<S extends string>={status:S;spaces?:SpaceRef[]};
export type SpaceActionResult=ActionSuccess<'created'>|ActionSuccess<'completed'>
  |{status:'listed';space:SpaceRef;tasks:Pick<SpaceTask,'title'|'due_date'>[];todoCount:number}
  |ActionFailure<'space_not_found'>|ActionFailure<'space_ambiguous'>|ActionFailure<'task_not_found'>
  |ActionFailure<'task_ambiguous'>|ActionFailure<'invalid'>|ActionFailure<'unavailable'>;

export function spaceActionOptionsForChat(savedUserMessageId:string):SpaceActionOptions {
  return {sourceMessageId:savedUserMessageId,requestId:savedUserMessageId};
}

export function parseSpaceActionInput(value:unknown):SpaceActionInput|null {
  const input=record(value);
  if(!input||Object.keys(input).some(key=>!['action','spaceName','title','dueDate'].includes(key)))return null;
  const spaceName=text(input.spaceName,80);
  if(input.spaceName!==undefined&&!spaceName)return null;
  if(input.action==='list_tasks')return Object.hasOwn(input,'title')||Object.hasOwn(input,'dueDate')?null:{action:'list_tasks',...(spaceName?{spaceName}:{})};
  if(input.action!=='create_task'&&input.action!=='complete_task')return null;
  const title=text(input.title,400),dueDate=text(input.dueDate,64);
  if(!title||(input.dueDate!==undefined&&(dueDate===null||input.action==='complete_task')))return null;
  return {action:input.action,title,...(spaceName?{spaceName}:{}),...(dueDate?{dueDate}:{})};
}

function titleMatches<T extends {title:string}>(rows:T[],name:string,workspace=false):T[] {
  const needle=spaceTextKey(name);
  if(!needle)return [];
  const normalized=rows.map(row=>({row,title:spaceTextKey(row.title)}));
  const exact=normalized.filter(item=>item.title===needle);
  if(exact.length)return exact.map(item=>item.row);
  if(!workspace)return needle.length>=2?normalized.filter(item=>item.title.includes(needle)).map(item=>item.row):[];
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

async function taskBrief(db:TaskDb,uid:string,space:SpaceRef):Promise<SpaceActionResult> {
  const {data,count,error}=await db.from('space_tasks').select('title,due_date',{count:'exact'}).eq('user_id',uid)
    .eq('space_id',space.id).eq('status','todo').order('created_at',{ascending:false}).order('id',{ascending:false}).limit(10);
  if(error||!data)throw error??new Error('Tasks unavailable');
  return {status:'listed',space,tasks:data,todoCount:count??data.length};
}

function receiptId(uid:string,key:string):string {
  // UUID v8 (application-defined). The task claims the key through its PK,
  // independently of model wording or the selected destination.
  const h=createHash('sha256').update(JSON.stringify(['zilli:space-task:v1',uid,key])).digest('hex');
  const variant=(8+(Number.parseInt(h[16],16)&3)).toString(16);
  return `${h.slice(0,8)}-${h.slice(8,12)}-8${h.slice(13,16)}-${variant}${h.slice(17,20)}-${h.slice(20,32)}`;
}

async function readReceipt(db:TaskDb,uid:string,id:string):Promise<ActionSuccess<'created'>|null> {
  const {data:task,error}=await db.from('space_tasks').select(taskColumns).eq('user_id',uid).eq('id',id).maybeSingle();
  if(error)throw error;
  if(!task)return null;
  const space=await getActiveSpace(db,uid,task.space_id);
  return space?{status:'created',space,task}:null;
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
    if(id){
      const existing=await readReceipt(db,uid,id);
      if(existing)return existing;
    }
    let space=action.spaceName?null:active;
    if(!space){
      const spaces=await activeSpaces(db,uid);
      if(!action.spaceName)return {status:'space_not_found',spaces};
      const matches=titleMatches(spaces,action.spaceName,true);
      if(matches.length>1)return {status:'space_ambiguous',spaces:matches};
      if(!matches.length)return {status:'space_not_found',spaces};
      space=matches[0];
    }
    if(action.action==='list_tasks')return await taskBrief(db,uid,space);
    if(action.action==='create_task'){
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
      return {status:'created',space,task};
    }
    const matches=titleMatches(await openTasks(db,uid,space.id),action.title);
    if(matches.length>1)return {status:'task_ambiguous'};
    if(!matches.length)return {status:'task_not_found'};
    const match=matches[0];
    const {data:task,error}=await db.from('space_tasks').update({status:'done'}).eq('id',match.id).eq('user_id',uid)
      .eq('space_id',space.id).eq('status','todo').eq('title',match.title).select(taskColumns).maybeSingle();
    if(error)return {status:'unavailable'};
    return task?{status:'completed',space,task}:{status:'task_not_found'};
  } catch {return {status:'unavailable'};}
}
