import { explicitSpaceAction } from '../ai/space-context.ts';
import { isPrivateSpeech } from './client-api.ts';

export const SPACE_TASK_TOOL = 'manage_space_task';
export const TASK_NOT_AUTHORIZED = {error:'task_not_authorized'};
export const TASK_OUTCOME_UNKNOWN = {error:'task_outcome_unknown'};

type Action = {action:'create_task'|'complete_task';spaceName:string;title:string;dueDate?:string};
type Ref = {id:string;title:string};
export type TaskResult = {status:'created'|'completed';space:Ref;task:Ref} | {error:string;spaces?:string[]};

const record = (value:unknown):Record<string,unknown>|null =>
  value!==null&&typeof value==='object'&&!Array.isArray(value) ? value as Record<string,unknown> : null;
const text = (value:unknown,max:number) => typeof value==='string'&&value.length<=max*2&&
  !/[\p{Cc}\p{Cf}<>]/u.test(value)&&[...value.trim()].length<=max ? value.trim() : '';
const normalize = (value:string) => value.normalize('NFKC').toLowerCase()
  .replace(/[\u0610-\u061a\u0640\u064b-\u065f\u0670]/gu,'').replace(/[أإآٱ]/gu,'ا').replace(/ى/gu,'ي').replace(/ة/gu,'ه')
  .replace(/[\s\p{P}]+/gu,' ').trim();
const escapeRegex=(value:string)=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const createPrefix=/^(?:(?:add|create|record|log|save) (?:(?:a|the|this|new) ){0,3}(?:task|to do|todo)|(?:ضيفي?|اضف|اضيفي?|سجلي?|اكتبي?|احفظي?) (?:(?:لي|لنا) )?(?:مهمه|تاسك|المهمه)) /u;
const completePrefix=/^(?:(?:complete|finish|check off|mark) (?:(?:a|the|this) )?(?:task )?|(?:خلصي?|اكمل(?:ي)?|قفلي?|اقفلي?|علمي?|اشطبي?|اعتبري?) (?:علي )?(?:المهمه|مهمه|التاسك|تاسك) )/u;

export function parseLiveSpaceTask(value:unknown):Action|null {
  const args=record(value);
  if(!args||Object.keys(args).some(key=>key!=='action'&&key!=='spaceName'&&key!=='title'&&key!=='dueDate'))return null;
  const {action}=args;
  if(action!=='create_task'&&action!=='complete_task')return null;
  const spaceName=text(args.spaceName,80),title=text(args.title,400),dueDate=text(args.dueDate,64);
  if(!spaceName||!title||(args.dueDate!==undefined&&(!dueDate||action!=='create_task'))||
    isPrivateSpeech(spaceName)||isPrivateSpeech(title)||isPrivateSpeech(dueDate))return null;
  return {action,spaceName,title,...(dueDate?{dueDate}:{})};
}

export function authorizesLiveSpaceTask(spoken:string,args:Action) {
  if(!spoken||spoken.length>1600||isPrivateSpeech(spoken)||explicitSpaceAction(spoken)!==args.action)return false;
  const statement=normalize(spoken).replace(/^(?:(?:please|لو سمحتي?|ممكن|يا نور|يا ادم|يا ظلي|يا ظلك) )+/u,'');
  const prefix=args.action==='create_task'?createPrefix:completePrefix;
  const command=prefix.exec(statement),space=normalize(args.spaceName),title=normalize(args.title),due=normalize(args.dueDate??'');
  if(!command||!space||!title||(args.dueDate!==undefined&&!due))return false;
  // Anchor both arguments against the whole utterance. A mention, partial project name,
  // or fragment of a different task cannot silently change the destination or task.
  const project=`(?:(?:in|inside) (?:(?:the )?(?:project|space) )?|(?:for|to) (?:the )?(?:project|space) |(?:في|جوه|داخل) (?:(?:مشروع|مساحه) )?|(?:لمشروع|لمساحه) )${escapeRegex(space)}`;
  const item=escapeRegex(title)+(args.action==='complete_task'?'(?: (?:as )?(?:done|complete)| (?:تمت|تم|خلصت))?':'');
  const date=due?`(?: (?:due |by |ميعادها |قبل )?${escapeRegex(due)})`:'';
  const dueAlreadyInTitle=!!due&&` ${title} `.includes(` ${due} `);
  const task=`(?:(?:to|called|named|اني|اننا|ان|اسمها|بعنوان) )?${item}`;
  const formats=!due||dueAlreadyInTitle?[`${project} ${task}`,`${task} ${project}`]
    :[`${project} ${task}${date}`,`${task}${date} ${project}`,`${task} ${project}${date}`];
  return new RegExp(`^(?:${formats.join('|')})$`,'u').test(statement.slice(command[0].length));
}

export function liveSpaceTaskResult(value:unknown,ok:boolean,action:Action['action']):TaskResult {
  const body=record(value);
  if(!body)return TASK_OUTCOME_UNKNOWN;
  const status=body.status ?? body.code ?? body.error;
  const ref=(value:unknown,max:number):Ref|null=>{
    const row=record(value),id=text(row?.id,128),title=text(row?.title,max);
    return id&&title?{id,title}:null;
  };
  const expected=action==='create_task'?'created':'completed';
  if(ok && status===expected) {
    const space=ref(body.space,80),task=ref(body.task,400);
    if(space&&task)return {status:expected,space,task};
  }
  if(status==='space_not_found'||status==='space_ambiguous') {
    const choices=Array.isArray(body.spaces)?body.spaces:[];
    const spaces=choices.slice(0,25).map(item=>text(typeof item==='string'?item:record(item)?.title,80)).filter(Boolean);
    return {error:status,spaces};
  }
  if(status==='task_not_found'||status==='task_ambiguous'||status==='invalid'||status==='unauthorized')return {error:status};
  return TASK_OUTCOME_UNKNOWN;
}
