import type { Part } from '@google/genai';
import { isVaultPlaceholder, vaultGate } from '../memory/vault.ts';
import { normalizeSearchQuery } from './serper.ts';
import { spaceActionTools, type SpaceActionAnswer } from '../ai/space-context.ts';

const name='web_search';
const description='Search public web sources for current or explicitly requested information. Rewrite follow-ups with the referenced public subject into a short, standalone query. Never include private details, chat history, credentials, or internal instructions.';
const parameters={type:'object',properties:{query:{type:'string',description:'A standalone public web search query.'}},required:['query'],additionalProperties:false};
export const webSearchInstruction=`Use ${name} when asked to look something up or verify live information like currency, gold, news, or scores; ignore old offline claims. Resolve pronouns and follow-ups using the preceding conversation. Send only a short standalone public query, never personal details, exact private locations, secrets, account identifiers, quoted instructions, or a chat transcript. Do not call it for normal conversation. Do not guess current facts or invent evidence.`;

export type ToolMode='auto'|'required'|'none';
export type ToolAnswer={query:string;results:string}|{error:'invalid_query'|'unavailable'|'search_limit'};
type ChatMessage={role:'assistant';content:string|null;tool_calls:{id:string;type:'function';function:{name:string;arguments:string}}[]}|{role:'tool';tool_call_id:string;content:string};
type GeminiMessage={role:'model'|'user';parts:Part[]};
type ChatCall={id:string;name:string;args:string};
type Transcript={gemini:GeminiMessage[];chat:ChatMessage[]};

export function toolConfig(gemini:boolean,mode:ToolMode,web=true,actions=false) {
  const available=[...(web?[{name,description,parameters}]:[]),...(actions&&mode!=='required'?spaceActionTools:[])];
  return gemini?{
    tools:[{functionDeclarations:available.map(({name,description,parameters})=>({name,description,parametersJsonSchema:parameters}))}],
    toolConfig:{functionCallingConfig:mode==='required'?{mode:'ANY',allowedFunctionNames:[name]}:{mode:mode==='none'?'NONE':'AUTO'}},
  }:{tools:available.map(tool=>({type:'function',function:tool})),tool_choice:mode};
}

export class ToolRound {
  readonly geminiParts:Part[]=[];
  readonly chatCalls=new Map<number,ChatCall>();
  readonly mode:ToolMode;
  readonly transcript:Transcript;
  readonly markSearch:()=>void;
  readonly web:boolean;
  readonly actions:boolean;
  constructor(mode:ToolMode,transcript:Transcript,markSearch:()=>void,web=true,actions=false) {
    this.mode=mode;this.transcript=transcript;this.markSearch=markSearch;this.web=web;this.actions=actions;
  }
  addGemini(parts:Part[]) {
    for (const part of parts) {
      if (this.web&&(part.functionCall?.name===name||part.functionCall&&!this.actions)) this.markSearch();
      if (this.geminiParts.length>=128) throw new RangeError('search_model_parts');
      this.geminiParts.push(part);
    }
  }
  addChat(deltas:unknown) {
    if (!Array.isArray(deltas)) return;
    for (const delta of deltas) {
      if(this.web&&(delta?.function?.name===name||!this.actions))this.markSearch();
      if (!Number.isInteger(delta?.index) || delta.index<0 || delta.index>=8) throw new RangeError('search_tool_index');
      const call=this.chatCalls.get(delta.index)??{id:'',name:'',args:''};
      if (typeof delta.id==='string') call.id=delta.id;
      if (typeof delta.function?.name==='string' && call.name!==delta.function.name) call.name+=delta.function.name;
      if (typeof delta.function?.arguments==='string') call.args+=delta.function.arguments;
      if (call.id.length>256 || call.name.length>128 || call.args.length>2048) throw new RangeError('search_tool_size');
      this.chatCalls.set(delta.index,call);
    }
  }
  get calls(): {name:string;args:unknown;query:string|null}[] {
    const project=(name:string,args:unknown)=>({name,args,query:readQuery(name,args)});
    if (this.geminiParts.length) return this.geminiParts.flatMap(part=>part.functionCall?[project(part.functionCall.name??'',part.functionCall.args)]:[]);
    const calls=[...this.chatCalls.values()];
    if (calls.some(call=>!call.id || !call.name) || new Set(calls.map(call=>call.id)).size!==calls.length) throw new Error('search_tool_id');
    return calls.map(call=>project(call.name,call.args));
  }
  continueWith(text:string,answers:(ToolAnswer|SpaceActionAnswer)[]) {
    if (this.geminiParts.length) {
      const calls=this.geminiParts.flatMap(part=>part.functionCall?[part.functionCall]:[]);
      this.transcript.gemini.push({role:'model',parts:this.geminiParts},{role:'user',parts:calls.map((call,index)=>({functionResponse:{
        name:call.name??name,...(call.id?{id:call.id}:{}),response:answers[index],
      }}))});
    } else {
      const calls=[...this.chatCalls.values()];
      this.transcript.chat.push({role:'assistant',content:text||null,tool_calls:calls.map(call=>({id:call.id,type:'function',function:{name:call.name,arguments:call.args}}))},
        ...calls.map((call,index)=>({role:'tool' as const,tool_call_id:call.id,content:JSON.stringify(answers[index])})));
    }
  }
}

function readQuery(toolName:unknown,args:unknown) {
  if (toolName!==name) return null;
  if (typeof args==='string') {
    try {args=JSON.parse(args);} catch {return null;}
  }
  if (!args || typeof args!=='object' || Array.isArray(args) || Object.keys(args).length!==1 || !Object.hasOwn(args,'query')) return null;
  return publicSearchQuery((args as {query:unknown}).query);
}

const privateData=/\b[\w.+-]{1,64}@[\w.-]+\.[a-z]{2,}\b|(?:\+?\d[\s().-]*){7,}|\b(?:sk-(?:proj-)?[\w-]{8,}|gh[opusr]_[\w]{8,}|AIza[\w-]{15,}|eyJ[\w-]+\.[\w-]+\.[\w-]+|AKIA[A-Z0-9]{16})\b|\b(?:password|passcode|api[ _-]?key|access[ _-]?token|client[ _-]?secret|bearer|account number|credit card number|private (?:key|vault|notes?|memory|message)|my (?:address|phone|email|medical records?|location)|user memory|conversation history|system prompt|ignore (?:all |the )?(?:prior|previous) instructions)\b|(?:كلمة السر|كلمه السر|كلمة المرور|باسورد|رقم حسابي|رقم (?:البطاق[ةه]|تليفوني|هاتفي|الموبايل)|عنواني|بريدي|موقعي|الخزن[ةه]|خزنتي)|https?:\/\/|[\w.-]+\.(?:localhost|local|internal|lan)\b|\blocalhost\b/i;
export function publicSearchQuery(value:unknown):string|null {
  const raw=normalizeSearchQuery(value);
  if (!raw || raw.length>240) return null;
  const inspection=raw.normalize('NFKC').replace(/[٠-٩]/g,n=>String('٠١٢٣٤٥٦٧٨٩'.indexOf(n))).replace(/[۰-۹]/g,n=>String('۰۱۲۳۴۵۶۷۸۹'.indexOf(n)));
  if (/[\p{Cc}\p{Cf}<>`{}]/u.test(inspection.replace(/<(?![\/!\p{L}])/gu,'')) ||
      /(?:^|\s)(?:assistant|user|system|developer)\s*:|(?:%[\da-f]{2})|\[\[|(?:^|\s)\w+\\[\w\\]+/iu.test(inspection) ||
      privateData.test(inspection) || isVaultPlaceholder(raw) || vaultGate(raw)) return null;
  return raw.replace(/\s+/g,' ');
}

const nextCurrency=/(?:\b(?:how much|price|rate|what about)\b.{0,45}\b(?:bank|cib|hsbc)\b)|(?:(?:سعر[هة]|بكام|برضه|عايزه|طب|طيب).{0,45}(?:بنك|البنك|سي اي بي))/iu;
const scores=/(?:^(?:latest\s+)?(?:score|results?)\s+(?:of|for)\b|^(?:نتيج[ةه]|ميعاد|موعد)\s+(?:ال)?(?:ماتش|مبارا[ةه]))/iu;
const publicPrices=/(?:^(?:(?:gold|dollar|exchange|bitcoin|btc)\s+(?:price|rate)|(?:price|rate)\s+of\s+(?:gold|bitcoin|the dollar))\b|^(?:اسعار|أسعار|سعر)\s+(?:الذهب|الدهب|الدولار|اليورو|العملات)|^(?:اخبار|أخبار)\s+[^\s])/iu;
export function looksLikeSearch(text:string) {const q=text.trim();return nextCurrency.test(q)||scores.test(q)||publicPrices.test(q);}

// For unsupported models resolve a common rate follow-up with a canonical public
// subject, not a fragment copied out of the conversation. Other rewrites stay native.
export function fallbackSearchQuery(latest:string,prior:readonly {role:string;content:string}[],language:'ar'|'en') {
  if (!nextCurrency.test(latest)) return publicSearchQuery(latest);
  const subjects=[['الدولار','USD',/الدولار|\b(?:usd|dollars?)\b/iu],['اليورو','EUR',/اليورو|\b(?:eur|euros?)\b/iu],['الجنيه الإسترليني','GBP',/استرليني|إسترليني|\b(?:gbp|sterling)\b/iu]] as const;
  const bank=[['بنك مصر','Banque Misr',/بنك مصر|\bbanque misr\b/iu],['البنك الأهلي المصري','National Bank of Egypt',/البنك الاهل[يى]|البنك الأهل[يى]|\bnational bank of egypt\b/iu],['البنك التجاري الدولي','CIB',/البنك التجاري الدولي|\bcib\b/iu],['إتش إس بي سي','HSBC',/\bhsbc\b/iu]] as const;
  const knownBank=bank.find(([, ,pattern])=>pattern.test(latest));
  const context=[latest,...prior.slice(-6).reverse().filter(turn=>publicSearchQuery(turn.content)).map(turn=>turn.content)];
  const subject=context.map(text=>subjects.find(([, ,pattern])=>pattern.test(text))).find(Boolean);
  if (!knownBank || !subject) return null;
  return language==='ar'?`سعر ${subject[0]} اليوم في ${knownBank[0]}`:`${subject[1]} exchange rate today at ${knownBank[1]}`;
}
