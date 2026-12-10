import { explicitSpaceAction } from '../ai/space-context.ts';
import { parseSpaceActionInput } from '../spaces/action-input.ts';
import { spaceNameKey, spaceTextKey } from '../spaces/name.ts';
import { isPrivateSpeech } from './client-api.ts';

export const SPACE_TASK_TOOL = 'manage_space_task';
export const INSPECT_SPACE_TOOL = 'inspect_space';
export type SpaceTaskTool = typeof SPACE_TASK_TOOL | typeof INSPECT_SPACE_TOOL;
export const TASK_NOT_AUTHORIZED = {error:'task_not_authorized'} as const;
export const TASK_OUTCOME_UNKNOWN = {error:'task_outcome_unknown'} as const;

const taskErrors=['space_not_found','space_ambiguous','task_not_found','task_ambiguous','invalid','unauthorized','unavailable',
  TASK_NOT_AUTHORIZED.error,TASK_OUTCOME_UNKNOWN.error] as const;
const diagnosticTools=['web_search',SPACE_TASK_TOOL,INSPECT_SPACE_TOOL] as const;
const diagnosticOutcomes=['pending','ok','blocked','timeout','cancelled','search_unavailable','listed','inspected','created','completed',...taskErrors] as const;
const diagnosticActions=['list_tasks','inspect_space','create_task','complete_task'] as const;
export type LiveToolDiagnostic={tool:typeof diagnosticTools[number];outcome:typeof diagnosticOutcomes[number];action?:typeof diagnosticActions[number]};
export function parseLiveToolDiagnostic(tool:unknown,outcome:unknown,action?:unknown):LiveToolDiagnostic|null {
  const safeTool=diagnosticTools.find(value=>value===tool),safeOutcome=diagnosticOutcomes.find(value=>value===outcome);
  const safeAction=safeTool!=='web_search'?diagnosticActions.find(value=>value===action):undefined;
  return safeTool&&safeOutcome?{tool:safeTool,outcome:safeOutcome,...(safeAction?{action:safeAction}:{})}:null;
}

type Action = {action:'list_tasks'|'inspect_space';spaceName?:string}
  | {action:'create_task'|'complete_task';spaceName?:string;title:string;dueDate?:string};
export type AuthorizedLiveSpaceTask = Action & {contextSpaceId?:string};
type Ref = {id:string;title:string};
type ListedTask = {title:string;due_date:string|null};
type TaskGroup = {space:Ref;tasks:ListedTask[];todoCount:number};
export type TaskResult = {status:'created'|'completed';space:Ref;task:Ref;alreadyExists?:boolean}
  | ({status:'listed'} & TaskGroup) | {status:'listed';groups:TaskGroup[];todoCount?:number}
  | ({status:'inspected';files:{title:string;summary:string}[]} & TaskGroup) | {error:typeof taskErrors[number];spaces?:string[]};

const record = (value:unknown):Record<string,unknown>|null =>
  value!==null&&typeof value==='object'&&!Array.isArray(value) ? value as Record<string,unknown> : null;
const text = (value:unknown,max:number) => typeof value==='string'&&value.length<=max*2&&
  !/[\p{Cc}\p{Cf}<>]/u.test(value)&&[...value.trim()].length<=max ? value.trim() : '';
const escapeRegex=(value:string)=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const courtesy=/^(?:(?:please|(?:could|can|would) you|لو سمحتي?|ممكن|يا نور|يا ادم|يا ظلي|يا ظلك) )+/u;
const createPrefix=/^(?:(?:add|create|record|log|save) (?:(?:a|the|this|new) ){0,3}(?:task|to do|todo)|(?:ضيفي?|اضف|اضيفي?|سجلي?|اكتبي?|احفظي?) (?:(?:لي|لنا) )?(?:مهمه|تاسك|المهمه)) /u;
const completePrefix=/^(?:(?:complete|finish|check off|mark) (?:(?:a|the|this) )?task |(?:خلصي?|اكمل(?:ي)?|قفلي?|اقفلي?|علمي?|اشطبي?|اعتبري?) (?:علي )?(?:المهمه|مهمه|التاسك|تاسك) )/u;
const conversationalComplete=/^(?:mark (?:(?:the|this) )?|(?:ت?علمي?|(?:ا|ت)عتبري?|اشطبي?) (?:علي )?)/u;
const doneSuffix=' (?:as done|as complete|as completed|done|complete|completed|(?:انها|انه|بانها|بانه) (?:تمت|تم|خلصت|خلص|اتعملت)|تمت|تم|خلصت)';
const routing='(?:(?:in|inside) (?:the )?|(?:for|to) (?:the )?(?=(?:project|space|board) )|(?:في|جوه|داخل) |ل(?=(?:مساحه|مشروع) ))';
const explicitProjectRoute=/(?:^| )(?:(?:in|inside|for|to) (?:the )?(?:project|space|board|workspace)|(?:في|جوه|داخل) (?:المشروع|مشروع|المشاريع|مشاريع|مساحه|المساحه)|ل(?:مشروع|مساحه)) /u;
const listEn='(?:(?:list|show|read|tell me) (?:me )?(?:all )?(?:(?:the|my) )?(?:open |remaining |pending )?|what (?:are|s) (?:(?:the|my) )?(?:open |remaining |pending )?)(?:tasks|to do items|checklist)';
const listAr='(?:ايه|ما هي|ماهي|ما|قولي|قوللي|قوليلي|وريني|اعرضي?|اقراي?) (?:المهام|مهام|مهامي|التاسكات|تاسكات|قائمه المهام)(?: (?:المفتوحه|المتبقيه|اللي باقيه|اللي عليا|اللي عندي))?';
const listAll=new RegExp(`^(?:${listEn}(?: (?:across|in) (?:all|my|all my) (?:projects|spaces|boards))?|${listAr}(?: (?:في )?(?:كل|جميع) (?:المشاريع|المساحات))?|what (?:open )?tasks (?:do i have|are left))$`,'u');
const readPrefixes=[`${listEn} (?:${routing}|of (?:the )?)`,`${listAr} (?:${routing})?`];
const inspectPrefixes=[
  '(?:inspect|open|show(?: me)?|give me (?:a |the )?(?:brief|overview) (?:of|on)|tell me about|what (?:is|s) in) (?:the )?(?=(?:project|space|board|workspace) )',
  '(?:(?:احكيلي?|احكي لي|قوليلي|قولي لي|قوللي|قولي|كلمني|كلميني) عن|وريني|افتحي?|استعرضي?|راجع(?:ي)?|ايه (?:في|اخبار|ملخص)) (?=(?:المشروع|مشروع|المشاريع|مشاريع|مساحه|المساحه|لوحه|اللوحه) )',
];

export function parseLiveSpaceTask(value:unknown,name:SpaceTaskTool=SPACE_TASK_TOOL):Action|null {
  const raw=record(value);
  if(!raw||(name===INSPECT_SPACE_TOOL&&Object.hasOwn(raw,'action')&&raw.action!=='inspect_space'))return null;
  const args=parseSpaceActionInput(name===INSPECT_SPACE_TOOL?{...raw,action:'inspect_space'}:raw);
  if(!args)return null;
  const {action,spaceName}=args;
  if(spaceName&&(!text(spaceName,80)||isPrivateSpeech(spaceName)))return null;
  if(action==='list_tasks'||action==='inspect_space')return {action,...(spaceName?{spaceName}:{})};
  if(action!=='create_task'&&action!=='complete_task')return null;
  const title=text(args.title,400),dueDate=action==='create_task'?text(args.dueDate,64):'';
  if(!title||(action==='create_task'&&args.dueDate!==undefined&&!dueDate)||isPrivateSpeech(title)||isPrivateSpeech(dueDate))return null;
  // A model-supplied ID is never a write selector. Completion instead goes through the server's
  // owner-scoped title resolver, with the title independently corroborated by current speech.
  return {action,title,...(spaceName?{spaceName}:{}),...(dueDate?{dueDate}:{})};
}

export function authorizeLiveSpaceTask(spoken:string,args:Action,contextSpaceId?:string):AuthorizedLiveSpaceTask|null {
  if(!spoken||spoken.length>1600||/[\p{Cc}\p{Cf}<>]/u.test(spoken)||isPrivateSpeech(spoken))return null;
  const input=spoken.normalize('NFKC');
  const statement=spaceTextKey(input);
  const preamble=statement.match(courtesy)?.[0]??'';
  const spokenWords=[...input.matchAll(/[^\s\p{P}]+/gu)].filter(word=>spaceTextKey(word[0]));
  if(spokenWords.map(word=>spaceTextKey(word[0])).join(' ')!==statement)return null;
  const desiredSpace=args.spaceName?spaceNameKey(args.spaceName):null;
  const findSpace=(before:string,after='')=>{
    // Capture the whole spoken destination. The project key permits generic prefixes and digit
    // variants for corroboration, but the exact candidate that reaches the server is spoken, not model-selected.
    const matched=new RegExp(`^(${escapeRegex(preamble)}${before})(.+?)${after}$`,'u').exec(statement);
    if(!matched)return null;
    // An attached Arabic ل belongs to routing, not to the workspace name.
    const name=matched[2],attached=matched[1].endsWith('ل');
    const start=matched[1].trim().split(' ').filter(Boolean).length-(attached?1:0);
    const last=spokenWords[start+name.split(' ').length-1];
    if(!last||!spokenWords[start])return null;
    const space=text(input.slice(spokenWords[start].index+(attached?1:0),last.index+last[0].length),80);
    if(!space||isPrivateSpeech(space))return null;
    const nameKey=spaceNameKey(space);
    return nameKey&&(!desiredSpace||nameKey===desiredSpace)?space:null;
  };
  if(!('title' in args)) {
    if(args.action==='list_tasks'&&listAll.test(statement.slice(preamble.length)))return {action:'list_tasks'};
    for(const prefix of args.action==='list_tasks'?readPrefixes:inspectPrefixes) {
      const spaceName=findSpace(prefix);
      if(spaceName)return {action:args.action,spaceName};
    }
    return null;
  }
  const completion=args.action==='complete_task';
  const politeRequest=/(?:^| )(?:please|(?:could|can|would) you|لو سمحتي?|ممكن) /u.test(preamble);
  if(!/^\p{L}/u.test(input.trimStart())||(/[?؟]\s*$/u.test(spoken)&&!(completion&&politeRequest))||
      (!completion&&explicitSpaceAction(spoken)!==args.action))return null;
  const direct=(args.action==='create_task'?createPrefix:completePrefix).exec(statement.slice(preamble.length));
  const command=direct??(args.action==='complete_task'?conversationalComplete.exec(statement.slice(preamble.length)):null);
  const title=spaceTextKey(args.title),due=spaceTextKey(args.dueDate??'');
  if(!command||!title||(args.dueDate!==undefined&&!due))return null;
  const commandPrefix=escapeRegex(command[0]);
  const date=due?`(?: (?:due |by |ميعادها |قبل )?${escapeRegex(due)})`:'';
  const dueAlreadyInTitle=!!due&&` ${title} `.includes(` ${due} `);
  const taskTitle=`(?:(?:to|called|named|اني|اننا|ان|اسمها|بعنوان) )?${escapeRegex(title)}`;
  const task=taskTitle+(completion?`(?:${doneSuffix})${direct?'?':''}`:'');
  const formats=!due||dueAlreadyInTitle?[[routing,` ${task}`],[`${task} ${routing}`,'']]
    :[[routing,` ${task}${date}`],[`${task}${date} ${routing}`,''],[`${task} ${routing}`,date]];
  if(completion)formats.unshift([`${taskTitle} ${routing}`,doneSuffix]);
  for(const [before,after] of formats) {
    const spaceName=findSpace(commandPrefix+before,after);
    if(spaceName)return {action:args.action,spaceName,title:args.title,...(args.dueDate?{dueDate:args.dueDate}:{})};
  }
  if(completion&&!explicitProjectRoute.test(statement)&&new RegExp(`^${escapeRegex(preamble)}${commandPrefix}${task}$`,'u').test(statement)) {
    return {action:args.action,title:args.title,...(contextSpaceId?{contextSpaceId}:{})};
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
  const expected=action==='list_tasks'?'listed':action==='inspect_space'?'inspected':action==='create_task'?'created':'completed';
  const group=(value:unknown):TaskGroup|null=>{
    const row=record(value),space=ref(row?.space,80);
    if(space&&Array.isArray(row?.tasks)&&row.tasks.length<=10&&
      typeof row.todoCount==='number'&&Number.isSafeInteger(row.todoCount)&&row.todoCount>=row.tasks.length) {
      const tasks:ListedTask[]=[];
      for(const value of row.tasks) {
        const row=record(value),title=text(row?.title,400),date=row?.due_date===null?null:text(row?.due_date,64);
        if(!title||date==='')return null;
        tasks.push({title,due_date:date});
      }
      return {space,tasks,todoCount:row.todoCount};
    }
    return null;
  };
  if(ok && status===expected) {
    if(expected==='listed') {
      if(Array.isArray(body.groups)&&body.groups.length<=25) {
        const groups=body.groups.map(group);
        if(groups.every(value=>value!==null)) {
          const total=groups.reduce((sum,row)=>sum+row.todoCount,0);
          if(Number.isSafeInteger(total)&&(body.todoCount===undefined||body.todoCount===total)) {
            return {status:expected,groups,...(body.todoCount===undefined?{}:{todoCount:total})};
          }
        }
      }
      const listing=group(body);
      if(listing)return {status:expected,...listing};
    }
    if(expected==='inspected') {
      const listing=group(body);
      if(!listing||!Array.isArray(body.files)||body.files.length>12)return TASK_OUTCOME_UNKNOWN;
      const files=[];
      for(const value of body.files) {
        const row=record(value),title=text(row?.title,80),summary=text(row?.summary,120);
        if(!title||!summary)return TASK_OUTCOME_UNKNOWN;
        files.push({title,summary});
      }
      return {status:expected,...listing,files};
    }
    const space=ref(body.space,80),task=ref(body.task,400);
    if(space&&task&&expected!=='listed')return {status:expected,space,task,
      ...(typeof body.alreadyExists==='boolean'?{alreadyExists:body.alreadyExists}:{})};
  }
  if(status==='space_not_found'||status==='space_ambiguous'||(status==='task_ambiguous'&&Array.isArray(body.spaces))) {
    const choices=Array.isArray(body.spaces)?body.spaces:[];
    const spaces=choices.slice(0,25).map(item=>text(typeof item==='string'?item:record(item)?.title,80)).filter(Boolean);
    return {error:status,spaces};
  }
  if(status==='task_not_found'||status==='task_ambiguous'||status==='invalid'||status==='unauthorized')return {error:status};
  if(status==='unavailable'&&(action==='list_tasks'||action==='inspect_space'))return {error:status};
  return TASK_OUTCOME_UNKNOWN;
}
