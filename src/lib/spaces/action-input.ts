import { parseSpaceId } from './contracts.ts';

type SpaceSelector={spaceName?:string;spaceId?:string;contextSpaceId?:string};
export type SpaceActionInput=SpaceSelector&(
  |{action:'list_tasks'}
  |{action:'inspect_space'}
  |{action:'create_task';title:string;dueDate?:string}
  |({action:'complete_task'}&({taskId:string;title?:string}|{taskId?:string;title:string}))
);

const aliases={
  spaceName:['spaceName','space_name','projectName','project_name'],
  spaceId:['spaceId','space_id','projectId','project_id'],
  contextSpaceId:['contextSpaceId','context_space_id'],
  taskId:['taskId','task_id'],
  title:['title','taskTitle','task_title'],
  dueDate:['dueDate','due_date'],
} as const;
const allowed=new Set(['action',...Object.values(aliases).flat()]);
const bad=Symbol('invalid action field');

function optional(input:Record<string,unknown>,keys:readonly string[],max:number,id=false) {
  let prior:string|undefined;
  for(const key of keys){
    if(!Object.hasOwn(input,key))continue;
    const raw=input[key];
    if(raw===null||raw===undefined)continue;
    if(typeof raw!=='string'||raw.length>max*2||/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(raw))return bad;
    const trimmed=raw.trim();
    if(!trimmed)continue;
    if([...trimmed].length>max)return bad;
    // UUIDs are literal identifiers: don't trim a malformed token into a valid one.
    const value=id?parseSpaceId(raw):trimmed;
    if(!value||(prior!==undefined&&prior!==value))return bad;
    prior=value;
  }
  return prior;
}

export function parseSpaceActionInput(value:unknown):SpaceActionInput|null {
  if(!value||typeof value!=='object'||Array.isArray(value))return null;
  const input=value as Record<string,unknown>;
  if(!Object.hasOwn(input,'action')||Object.keys(input).some(key=>!allowed.has(key)))return null;
  const {action}=input;
  const spaceName=optional(input,aliases.spaceName,80),spaceId=optional(input,aliases.spaceId,36,true);
  const contextSpaceId=optional(input,aliases.contextSpaceId,36,true),taskId=optional(input,aliases.taskId,36,true);
  const title=optional(input,aliases.title,400),dueDate=optional(input,aliases.dueDate,64);
  if(spaceName===bad||spaceId===bad||contextSpaceId===bad||taskId===bad||title===bad||dueDate===bad)return null;
  const scope={...(spaceName?{spaceName}:{}),...(spaceId?{spaceId}:{}),...(contextSpaceId?{contextSpaceId}:{})};
  if(action==='list_tasks'||action==='inspect_space')return title||taskId||dueDate?null:{action,...scope};
  if(action==='create_task')return !title||taskId?null:{action,...scope,title,...(dueDate?{dueDate}:{})};
  if(action!=='complete_task'||dueDate)return null;
  if(taskId)return {action,...scope,taskId,...(title?{title}:{})};
  return title?{action,...scope,title}:null;
}
