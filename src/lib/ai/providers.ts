import { sseData } from './sse.ts';
import { moodStream, type Mood, type ReactionEvent } from './mood.ts';
import { collectWebSources, parseSearchSuggestions, type Source } from './live-search.ts';
import { searchSerper, type SearchLanguage } from '../search/serper.ts';
import { evidenceInstruction, searchEvidence } from '../search/evidence.ts';
export { needsLiveSearch } from './live-search.ts';
export type InlineData = {mimeType:string;data:string};
export type Turn = {role:'user'|'assistant';content:string;inlineData?:InlineData[]};
export type Config = {provider:'gemini'|'openai_compatible';model:string;apiKey:string;base:URL;loopback:boolean;maxOutputTokens?:number};
type Env = Record<string,string|undefined>;
type ConfigFailure = {status:'missing_key'|'invalid_config'};
export type WaterfallConfig = {status:'ok';configs:Config[]}|ConfigFailure;

const flashLite='gemini-3.1-flash-lite';
const geminiBase='https://generativelanguage.googleapis.com/v1beta';
const geminiOrigin=new URL(geminiBase).origin;
const inlineMimeTypes=new Set(['image/png','image/jpeg','image/webp','application/pdf']);
const groqBase='https://api.groq.com/openai/v1', routerBase='https://openrouter.ai/api/v1';
export class ProviderError extends Error {
  readonly code:'rate_limited'|'provider_auth'|'provider_failed'|'vision_unavailable'|'search_quota'|'search_unavailable';
  readonly retryable:boolean;
  readonly upstreamStatus?:number;
  readonly upstreamCode?:string;
  constructor(code:ProviderError['code'], retryable=false, upstreamStatus?:number, upstreamCode?:string) {
    super(code);this.code=code;this.retryable=retryable;this.upstreamStatus=upstreamStatus;this.upstreamCode=upstreamCode;
  }
}

function isBase64(data:unknown):data is string {
  if (typeof data!=='string' || !data.length || data.length%4!==0) return false;
  const padding=data.endsWith('==')?2:data.endsWith('=')?1:0;
  return !/[^A-Za-z0-9+/]/.test(padding?data.slice(0,-padding):data);
}

// Separate and validate native parts before provider selection. Never pull them from history.
function currentInlineData(turns:Turn[]):InlineData[] {
  let parts:InlineData[]=[];
  for (const [index,turn] of turns.entries()) {
    if (turn.inlineData===undefined) continue;
    if (!Array.isArray(turn.inlineData)) throw new ProviderError('vision_unavailable');
    if (!turn.inlineData.length) continue;
    if (index!==turns.length-1 || turn.role!=='user') throw new ProviderError('vision_unavailable');
    parts=Array.from(turn.inlineData,part=>{
      if (!part || !inlineMimeTypes.has(part.mimeType) || !isBase64(part.data)) throw new ProviderError('vision_unavailable');
      return {mimeType:part.mimeType,data:part.data};
    });
  }
  return parts;
}

function acceptsInlineData(config:Config) {
  return config.provider==='gemini' && config.base.origin===geminiOrigin && !!config.apiKey.trim();
}

function statusError(status:number,code?:unknown) {
  const quota=status===429||code==='RESOURCE_EXHAUSTED'||code==='QUOTA_EXCEEDED';
  return new ProviderError(quota?'rate_limited':[401,403].includes(status)?'provider_auth':'provider_failed',
    quota || [408,425].includes(status) || (status>=500 && status<=599),status,
    typeof code==='string'&&/^[A-Z_]{3,45}$/.test(code)?code:status===429?'RESOURCE_EXHAUSTED':undefined);
}
export function providerConfig(env: Env): {status:'ok';config:Config}|ConfigFailure {
  const provider=env.AI_PROVIDER?.trim() || 'gemini';
  if (provider!=='gemini' && provider!=='openai_compatible') return {status:'invalid_config'};
  const apiKey=env.AI_API_KEY?.trim() ?? '';
  const model=env.AI_MODEL?.trim() || (provider==='gemini'?flashLite:'');
  let base:URL;
  try { base=new URL(provider==='gemini'?geminiBase:env.AI_BASE_URL?.trim() || 'https://api.openai.com/v1'); }
  catch {return {status:'invalid_config'};}
  const loopback=['127.0.0.1','localhost','[::1]'].includes(base.hostname);
  if (!apiKey && !loopback) return {status:'missing_key'};
  if (!model || model.length>180 || (provider==='gemini' && !/^[a-z0-9._-]+$/i.test(model)) || base.username || base.password || base.search || base.hash || (base.protocol!=='https:' && !(loopback && base.protocol==='http:'))) return {status:'invalid_config'};
  return {status:'ok',config:{provider,model,apiKey,base,loopback}};
}

function addConfig(configs:Config[], apiKey:string|undefined, model:string, base?:string, maxOutputTokens?:number) {
  if (!apiKey?.trim()) return true;
  if (base && !/^[\w./:-]+$/.test(model)) return false;
  const result=providerConfig({AI_PROVIDER:base?'openai_compatible':'gemini',AI_BASE_URL:base,AI_API_KEY:apiKey,AI_MODEL:model});
  if (result.status!=='ok') return false;
  if (!configs.some(c=>c.base.href===result.config.base.href && c.model===model && c.apiKey===result.config.apiKey)) {
    configs.push(maxOutputTokens===undefined?result.config:{...result.config,maxOutputTokens});
  }
  return true;
}

const configResult=(configs:Config[]):WaterfallConfig=>configs.length?{status:'ok',configs}:{status:'missing_key'};

export function waterfallConfig(env:Env):WaterfallConfig {
  const configs:Config[]=[];
  const legacy=providerConfig(env);
  if (legacy.status==='invalid_config') return legacy;
  const order=(env.AI_FALLBACK_ORDER?.trim() || 'gemini,groq,openrouter').split(',').map(x=>x.trim().toLowerCase());
  if(order.some(x=>!['gemini','groq','openrouter'].includes(x))) return {status:'invalid_config'};
  for (const name of new Set(order)) {
    if (name==='gemini') {
      if (env.GEMINI_API_KEY?.trim()) {
        if (!addConfig(configs,env.GEMINI_API_KEY,env.GEMINI_MODEL?.trim() || 'gemini-2.5-flash') ||
            !addConfig(configs,env.GEMINI_API_KEY,env.GEMINI_FALLBACK_MODEL?.trim() || flashLite)) return {status:'invalid_config'};
      } else if (legacy.status==='ok' && legacy.config.provider==='gemini') configs.push(legacy.config);
    }
    if (name==='groq' && !addConfig(configs,env.GROQ_API_KEY,env.GROQ_MODEL?.trim() || 'openai/gpt-oss-120b',groqBase)) return {status:'invalid_config'};
    if (name==='openrouter' && !addConfig(configs,env.OPENROUTER_API_KEY,env.OPENROUTER_MODEL?.trim() || 'openrouter/free',routerBase)) return {status:'invalid_config'};
  }
  if (legacy.status==='ok' && legacy.config.provider==='openai_compatible' &&
      !configs.some(c=>c.base.href===legacy.config.base.href && c.model===legacy.config.model && c.apiKey===legacy.config.apiKey)) configs.push(legacy.config);
  return configResult(configs);
}

export function memoryConfigs(env:Env):WaterfallConfig {
  const configs:Config[]=[];
  const preference=env.MEMORY_AI_PROVIDER?.trim() || 'groq';
  if (!['groq','gemini_fallback','off','local'].includes(preference)) return {status:'invalid_config'};
  if (preference==='off') return {status:'missing_key'};
  if (preference==='local') {
    const candidate=providerConfig(env);
    return candidate.status==='ok' && candidate.config.loopback?{status:'ok',configs:[{...candidate.config,maxOutputTokens:512}]}:{status:'invalid_config'};
  }
  const geminiKey=env.GEMINI_API_KEY?.trim() || ((!env.AI_PROVIDER?.trim() || env.AI_PROVIDER?.trim()==='gemini')?env.AI_API_KEY:undefined);
  const groqKey=preference==='groq'?env.GROQ_API_KEY:undefined;
  if (!addConfig(configs,groqKey,env.GROQ_MEMORY_MODEL?.trim() || 'openai/gpt-oss-20b',groqBase,512) ||
      !addConfig(configs,groqKey,env.GROQ_MEMORY_FALLBACK_MODEL?.trim() || 'openai/gpt-oss-120b',groqBase,512) ||
      !addConfig(configs,geminiKey,env.GEMINI_MEMORY_MODEL?.trim() || flashLite,undefined,512)) return {status:'invalid_config'};
  return configResult(configs);
}
function fetchUntilAbort(send:typeof fetch, url:URL, init:RequestInit, signal:AbortSignal):Promise<Response> {
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const abort=()=>{signal.removeEventListener('abort',abort);reject(signal.reason);};
    signal.addEventListener('abort',abort,{once:true});
    // The signal also reaches fetch. Race it here for transports that don't honor it.
    Promise.resolve().then(()=>{
      signal.throwIfAborted();
      return send(url,{...init,signal});
    }).then(reply=>{
      if (signal.aborted) void reply.body?.cancel().catch(()=>{});
      else resolve(reply);
    },reject).finally(()=>signal.removeEventListener('abort',abort));
  });
}

export async function* streamReply(config:Config, system:string, turns:Turn[], signal:AbortSignal, send:typeof fetch=fetch) {
  signal.throwIfAborted();
  const inlineData=currentInlineData(turns);
  try {
    yield* streamProvider(config,system,turns,signal,send,undefined,inlineData);
  } catch (error) {
    signal.throwIfAborted();
    if (inlineData.length) throw new ProviderError('vision_unavailable');
    throw error;
  }
}

async function* streamProvider(config:Config, system:string, turns:Turn[], signal:AbortSignal, send:typeof fetch=fetch,
  grounding?:{sources:Map<string,Source>;suggestions:Source[];hasWidget:boolean}, inlineData:readonly InlineData[]=[]) {
  if (inlineData.length && !acceptsInlineData(config)) throw new ProviderError('vision_unavailable');
  const gemini=config.provider==='gemini';
  const url=new URL(config.base);
  url.pathname=url.pathname.replace(/\/$/,'')+(gemini?`/models/${config.model}:streamGenerateContent`:'/chat/completions');
  if (gemini) url.searchParams.set('alt','sse');
  const headers:Record<string,string>={'Content-Type':'application/json','Accept':'text/event-stream'};
  if (config.apiKey) headers[gemini?'x-goog-api-key':'Authorization']=gemini?config.apiKey:`Bearer ${config.apiKey}`;
  const maxOutputTokens=config.maxOutputTokens??768;
  const thinkingConfig=/^gemini-3(?:\.\d+)?-flash(?:-|$)/.test(config.model)?{thinkingLevel:'MINIMAL'}:
    /^gemini-2\.5-flash(?:-|$)/.test(config.model)?{thinkingBudget:0}:undefined;
  const body=gemini?{systemInstruction:{parts:[{text:system}]},contents:turns.map((m,index)=>({
    role:m.role==='assistant'?'model':'user',
    parts:[{text:m.content},...(index===turns.length-1?inlineData.map(part=>({inlineData:part})):[])],
  })),
    generationConfig:{maxOutputTokens,thinkingConfig},...(grounding?{tools:[{google_search:{}}]}:{})}:
    {model:config.model,messages:[{role:'system',content:system},...turns.map(({role,content})=>({role,content}))],stream:true,max_tokens:maxOutputTokens};
  let reply:Response;
  try {reply=await fetchUntilAbort(send,url,{method:'POST',headers,body:JSON.stringify(body),redirect:'error',cache:'no-store'},signal);}
  catch {signal.throwIfAborted();throw new ProviderError('provider_failed',true);}
  if (!reply.ok || !reply.body || !reply.headers.get('content-type')?.includes('text/event-stream')) {
    void reply.body?.cancel().catch(()=>{});
    throw statusError(reply.status);
  }
  let complete=false;
  const input=reply.body.pipeThrough(new TransformStream<Uint8Array,Uint8Array>(),{signal});
  for await (const raw of sseData(input)) {
    signal.throwIfAborted();
    if (raw==='[DONE]') {complete=true;break;}
    const event=JSON.parse(raw);
    if (event.error) throw statusError(event.error.code,event.error.status);
    if (event.promptFeedback?.blockReason) throw new ProviderError('provider_failed');
    if (gemini) {
      const candidate=event.candidates?.[0];
      if (grounding) {
        collectWebSources(candidate?.groundingMetadata,grounding.sources);
        const html=candidate?.groundingMetadata?.searchEntryPoint?.renderedContent;
        if (html) {grounding.hasWidget=true;grounding.suggestions=parseSearchSuggestions(html);}
      }
      for (const part of candidate?.content?.parts ?? []) if (!part.thought && typeof part.text==='string' && part.text) yield part.text as string;
      if (candidate?.finishReason && candidate.finishReason!=='FINISH_REASON_UNSPECIFIED') {
        if (!['STOP','MAX_TOKENS'].includes(candidate.finishReason)) throw new ProviderError('provider_failed');
        complete=true;
      }
    } else {
      const choice=event.choices?.[0];
      if (typeof choice?.delta?.content==='string' && choice.delta.content) yield choice.delta.content as string;
      if (choice?.finish_reason) {
        if (!['stop','length'].includes(choice.finish_reason)) throw new ProviderError('provider_failed');
        complete=true;
      }
    }
  }
  signal.throwIfAborted();
  if (!complete) throw new ProviderError('provider_failed',true);
}

export type WaterfallOptions = {live?:boolean;grounding?:boolean;send?:typeof fetch;recoverAfterOutput?:boolean;reportModel?:boolean;groundedSystem?:string;unverifiedSystem?:string;
  searchQuery?:string;externalSearch?:{language:SearchLanguage;apiKey:string;system:string;preferred?:boolean}};
export type WaterfallEvent = {type:'mood';mood:Mood}|{type:'delta';text:string}|{type:'sources';sources:Source[];suggestions?:Source[]}|{type:'reset'}|{type:'model';model:string;provider:string}|ReactionEvent;

const ungroundedLive='This request asks for live information, but you cannot verify current information here. Say that plainly in the user’s language. Do not guess current facts, imply you searched, or invent sources. You may offer timeless context or ask the user to share a source.';
const defaultGroundedSystem='Answer naturally in the language of the question. Use Google Search to verify current facts. Start with [[MOOD:copilot]] and a newline.';
const isolatedLiveSystem='Answer naturally in the language of the question. Start with [[MOOD:copilot]] and a newline.';


export async function* streamWaterfall(configs:readonly Config[], system:string, turns:Turn[], signal:AbortSignal,
  options:WaterfallOptions={}):AsyncGenerator<WaterfallEvent> {
  signal.throwIfAborted();
  const inlineData=currentInlineData(turns), vision=inlineData.length>0;
  const live=!vision&&options.live===true;
  const current=turns.at(-1);
  const searchQuery=options.searchQuery??(current?.role==='user'?current.content:undefined);
  const searchTurns:Turn[]=searchQuery?[{role:'user',content:searchQuery}]:[];
  const external=live&&options.searchQuery?options.externalSearch:undefined;
  const searchConfigs=live&&options.grounding===true&&searchTurns.length?configs.filter(acceptsInlineData):[];
  const plainConfigs=vision?configs.filter(acceptsInlineData):configs;
  if (vision && !plainConfigs.length) throw new ProviderError('vision_unavailable');
  const deadline=new AbortController();
  const limit=setTimeout(()=>deadline.abort(new ProviderError('provider_failed')),48_000);
  const overall=AbortSignal.any([signal,deadline.signal]);
  let lastError=new ProviderError('provider_failed');
  let searchQuota=false;
  const retried=new Set<string>();
  async function retrieveEvidence() {
    if (!external || !options.searchQuery) return null;
    try {
      return searchEvidence(options.searchQuery,await searchSerper(options.searchQuery,external.language,{
        apiKey:external.apiKey,signal:overall,send:options.send,
      }));
    } catch {overall.throwIfAborted();return null;}
  }
  try {
    let evidence=external?.preferred?await retrieveEvidence():null;
    const candidates=[
      ...(evidence?[]:searchConfigs.map(config=>({config,grounded:true}))),
      ...(external?plainConfigs:searchConfigs.length?configs.filter(config=>!acceptsInlineData(config)):plainConfigs)
        .map(config=>({config,grounded:false})),
    ];
    let searchAttempted=!!external?.preferred;
    for (const [index,{config,grounded}] of candidates.entries()) {
      const upstream=`${config.provider}:${config.base.origin}`;
      if (grounded&&external&&searchQuota) continue; // Immediately cascade to Serper instead of another grounded attempt.
      if (!grounded && external && !searchAttempted) {searchAttempted=true;evidence=await retrieveEvidence();}
      if (!grounded&&searchQuota&&!external) throw new ProviderError('search_quota',true);
      const prompt=grounded?(options.groundedSystem??defaultGroundedSystem):evidence?`${external?.system}\n\n${evidenceInstruction}`:
        live?`${options.unverifiedSystem??(options.searchQuery?isolatedLiveSystem:system)}\n\n${ungroundedLive}`:system;
      const input:Turn[]=grounded?searchTurns:evidence?[{role:'user',content:evidence.content}]:live&&options.searchQuery?searchTurns:turns;
      while (true) {
        overall.throwIfAborted();
        const attempt=new AbortController();
        const attemptSignal=AbortSignal.any([overall,attempt.signal]);
        const timeout=()=>attempt.abort(new ProviderError('provider_failed',true));
        const first=setTimeout(timeout,grounded?12_000:7_000), end=setTimeout(timeout,30_000);
        const grounding=grounded?{sources:new Map<string,Source>(),suggestions:[] as Source[],hasWidget:false}:undefined;
        let visible=false, mood:Mood='copilot', buffered='', reaction:ReactionEvent|undefined;
        try {
          for await (const event of moodStream(streamProvider(config,prompt,input,attemptSignal,options.send,grounding,inlineData))) {
            attemptSignal.throwIfAborted();
            if (event.type==='mood') {mood=event.mood;continue;}
            if (event.type==='reaction') {reaction=event;continue;}
            if (grounding) {
              buffered+=event.text;
              if (buffered.length>4_000) throw new ProviderError('search_unavailable');
              continue;
            }
            if (!visible) {
              if (!event.text.trim()) continue;
              clearTimeout(first);
              yield {type:'mood',mood};
              attemptSignal.throwIfAborted();
              visible=true;
            }
            yield event;
          }
          if (grounding?.sources.size && (!grounding.hasWidget || grounding.suggestions.length) && buffered.trim()) {
            clearTimeout(first);
            yield {type:'mood',mood};
            attemptSignal.throwIfAborted();
            visible=true;
            yield {type:'delta',text:buffered};
            attemptSignal.throwIfAborted();
            yield {type:'sources',sources:[...grounding.sources.values()],...(grounding.suggestions.length?{suggestions:grounding.suggestions}:{})};
          }
          if (!visible) throw new ProviderError(grounded?'search_unavailable':'provider_failed');
          if (evidence && !grounded) yield {type:'sources',sources:evidence.sources};
          if (reaction) yield reaction;
          if (options.reportModel) yield {type:'model',model:config.model,provider:config.provider==='gemini'?'Gemini':config.loopback?'Local':config.base.hostname==='api.groq.com'?'Groq':config.base.hostname==='openrouter.ai'?'OpenRouter':'OpenAI-compatible'};
          return;
        } catch (error) {
          overall.throwIfAborted();
          const cause=attempt.signal.aborted?attempt.signal.reason:error;
          lastError=cause instanceof ProviderError?cause:new ProviderError('provider_failed',cause instanceof TypeError);
          if (grounded) {
            searchQuota ||= lastError.code==='rate_limited';
            console.warn('[zilli.search]',{model:config.model,httpStatus:lastError.upstreamStatus,
              code:lastError.upstreamCode??lastError.code,timeout:attempt.signal.aborted});
            if (lastError.code==='rate_limited') break; // A fresh model, not an instant repeat on the same quota.
          }
          if (visible) {
            if (!options.recoverAfterOutput || !lastError.retryable || index===candidates.length-1) throw lastError;
            // Replacement, not concatenation: the client discards the old paced buffer.
            yield {type:'reset'};
            break;
          }
          if (!lastError.retryable || retried.has(upstream)) break;
          retried.add(upstream);
        } finally {
          clearTimeout(first);
          clearTimeout(end);
          attempt.abort();
        }
      }
    }
    if (searchQuota && !external) throw new ProviderError('search_quota',true);
    if (searchConfigs.length && !external) throw new ProviderError('search_unavailable',true);
    throw lastError;
  } catch (error) {
    signal.throwIfAborted();
    if (vision) throw new ProviderError('vision_unavailable');
    throw error;
  } finally {
    clearTimeout(limit);
  }
}
