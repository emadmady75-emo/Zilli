import { explicitSpaceAction } from '../ai/space-context.ts';
import { spaceNameKey, spaceTextKey } from '../spaces/name.ts';
import { isPrivateSpeech } from './client-api.ts';

export const SPACE_TASK_TOOL = 'manage_space_task';
export const TASK_NOT_AUTHORIZED = {error:'task_not_authorized'};
export const TASK_OUTCOME_UNKNOWN = {error:'task_outcome_unknown'};

type Action = {action:'list_tasks';spaceName:string} | {action:'create_task'|'complete_task';spaceName:string;title:string;dueDate?:string};
type Ref = {id:string;title:string};
type ListedTask = {title:string;due_date:string|null};
export type TaskResult = {status:'created'|'completed';space:Ref;task:Ref}
  | {status:'listed';space:Ref;tasks:ListedTask[];todoCount:number} | {error:string;spaces?:string[]};

const record = (value:unknown):Record<string,unknown>|null =>
  value!==null&&typeof value==='object'&&!Array.isArray(value) ? value as Record<string,unknown> : null;
const text = (value:unknown,max:number) => typeof value==='string'&&value.length<=max*2&&
  !/[\p{Cc}\p{Cf}<>]/u.test(value)&&[...value.trim()].length<=max ? value.trim() : '';
const escapeRegex=(value:string)=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const courtesy=/^(?:(?:please|لو سمحتي?|ممكن|يا نور|يا ادم|يا ظلي|يا ظلك) )+/u;
const createPrefix=/^(?:(?:add|create|record|log|save) (?:(?:a|the|this|new) ){0,3}(?:task|to do|todo)|(?:ضيفي?|اضف|اضيفي?|سجلي?|اكتبي?|احفظي?) (?:(?:لي|لنا) )?(?:مهمه|تاسك|المهمه)) /u;
const completePrefix=/^(?:(?:complete|finish|check off|mark) (?:(?:a|the|this) )?(?:task )?|(?:خلصي?|اكمل(?:ي)?|قفلي?|اقفلي?|علمي?|اشطبي?|اعتبري?) (?:علي )?(?:المهمه|مهمه|التاسك|تاسك) )/u;
const routing='(?:(?:in|inside) (?:the )?|(?:for|to) (?:the )?(?=(?:project|space|board) )|(?:في|جوه|داخل) |ل(?=(?:مساحه|مشروع) ))';
const readPrefixes=[
  `(?:(?:list|show|read|tell me) (?:me )?(?:all )?(?:the )?(?:open |remaining |pending )?|what (?:are|s) (?:the )?(?:open |remaining |pending )?)(?:tasks|to do items|checklist) (?:${routing}|of (?:the )?)`,
  `(?:ايه|ما هي|ماهي|ما|قولي|قوللي|قوليلي|وريني|اعرضي?|اقراي?) (?:المهام|مهام|التاسكات|تاسكات|قائمه المهام)(?: (?:المفتوحه|المتبقيه|اللي باقيه|اللي عليا))? (?:${routing})?`,
];

export function parseLiveSpaceTask(value:unknown):Action|null {
  const args=record(value);
  if(!args||Object.keys(args).some(key=>key!=='action'&&key!=='spaceName'&&key!=='title'&&key!=='dueDate'))return null;
  const {action}=args;
  const spaceName=text(args.spaceName,80);
  if(!spaceName||isPrivateSpeech(spaceName))return null;
  if(action==='list_tasks')return Object.hasOwn(args,'title')||Object.hasOwn(args,'dueDate')?null:{action,spaceName};
  if(action!=='create_task'&&action!=='complete_task')return null;
  const title=text(args.title,400),dueDate=text(args.dueDate,64);
  if(!title||(args.dueDate!==undefined&&(!dueDate||action!=='create_task'))||isPrivateSpeech(title)||isPrivateSpeech(dueDate))return null;
  return {action,spaceName,title,...(dueDate?{dueDate}:{})};
}

export function authorizeLiveSpaceTask(spoken:string,args:Action):Action|null {
  if(!spoken||spoken.length>1600||/[\p{Cc}\p{Cf}<>]/u.test(spoken)||isPrivateSpeech(spoken))return null;
  const input=spoken.normalize('NFKC');
  const statement=spaceTextKey(input);
  const preamble=statement.match(courtesy)?.[0]??'';
  const spokenWords=[...input.matchAll(/[^\s\p{P}]+/gu)].filter(word=>spaceTextKey(word[0]));
  if(spokenWords.map(word=>spaceTextKey(word[0])).join(' ')!==statement)return null;
  const desiredSpace=spaceNameKey(args.spaceName);
  const findSpace=(before:string,after='')=>{
    // Capture the whole spoken destination. The project key permits generic prefixes and digit
    // variants for corroboration, but the exact candidate that reaches the server is spoken, not model-selected.
    const matched=new RegExp(`^(${escapeRegex(preamble)}${before})(.+?)${after}$`,'u').exec(statement);
    if(!matched)return null;
    // An attached Arabic ل belongs to routing, not to the workspace name.
    const name=matched[2],attached=matched[1].endsWith('ل');
    const start=matched[1].trim().split(' ').filter(Boolean).length-(attached?1:0);
    const last=spokenWords[start+name.split(' ').length-1];
    if(!last||!spokenWords[start]||!desiredSpace)return null;
    const space=text(input.slice(spokenWords[start].index+(attached?1:0),last.index+last[0].length),80);
    if(!space||isPrivateSpeech(space))return null;
    const nameKey=spaceNameKey(space);
    return nameKey===desiredSpace?space:null;
  };
  if(args.action==='list_tasks') {
    for(const prefix of readPrefixes) {
      const spaceName=findSpace(prefix);
      if(spaceName)return {action:'list_tasks',spaceName};
    }
    return null;
  }
  if(explicitSpaceAction(spoken)!==args.action)return null;
  const prefix=args.action==='create_task'?createPrefix:completePrefix;
  const command=prefix.exec(statement.slice(preamble.length)),title=spaceTextKey(args.title),due=spaceTextKey(args.dueDate??'');
  if(!command||!title||(args.dueDate!==undefined&&!due))return null;
  const commandPrefix=escapeRegex(command[0]);
  const item=escapeRegex(title)+(args.action==='complete_task'?'(?: (?:as )?(?:done|complete)| (?:تمت|تم|خلصت))?':'');
  const date=due?`(?: (?:due |by |ميعادها |قبل )?${escapeRegex(due)})`:'';
  const dueAlreadyInTitle=!!due&&` ${title} `.includes(` ${due} `);
  const task=`(?:(?:to|called|named|اني|اننا|ان|اسمها|بعنوان) )?${item}`;
  const formats=!due||dueAlreadyInTitle?[[routing,` ${task}`],[`${task} ${routing}`,'']]
    :[[routing,` ${task}${date}`],[`${task}${date} ${routing}`,''],[`${task} ${routing}`,date]];
  for(const [before,after] of formats) {
    const spaceName=findSpace(commandPrefix+before,after);
    if(spaceName)return {...args,spaceName};
  }
  return null;
}

export function liveSpaceTaskResult(value:unknown,ok:boolean,action:Action['action']):TaskResult {
  const body=record(value);
  if(!body)return TASK_OUTCOME_UNKNOWN;
  const status=body.status ?? body.code ?? body.error;
  const ref=(value:unknown,max:number):Ref|null=>{
    const row=record(value),id=text(row?.id,128),title=text(row?.title,max);
    return id&&title?{id,title}:null;
  };
  const expected=action==='list_tasks'?'listed':action==='create_task'?'created':'completed';
  if(ok && status===expected) {
    const space=ref(body.space,80);
    if(space&&expected==='listed'&&Array.isArray(body.tasks)&&body.tasks.length<=10&&
      typeof body.todoCount==='number'&&Number.isSafeInteger(body.todoCount)&&body.todoCount>=body.tasks.length) {
      const tasks:ListedTask[]=[];
      for(const value of body.tasks) {
        const row=record(value),title=text(row?.title,400),date=row?.due_date;
        if(!title||(date!==null&&(typeof date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(date))))return TASK_OUTCOME_UNKNOWN;
        tasks.push({title,due_date:date});
      }
      return {status:expected,space,tasks,todoCount:body.todoCount};
    }
    const task=ref(body.task,400);
    if(space&&task&&expected!=='listed')return {status:expected,space,task};
  }
  if(status==='space_not_found'||status==='space_ambiguous') {
    const choices=Array.isArray(body.spaces)?body.spaces:[];
    const spaces=choices.slice(0,25).map(item=>text(typeof item==='string'?item:record(item)?.title,80)).filter(Boolean);
    return {error:status,spaces};
  }
  if(status==='task_not_found'||status==='task_ambiguous'||status==='invalid'||status==='unauthorized')return {error:status};
  return TASK_OUTCOME_UNKNOWN;
}
