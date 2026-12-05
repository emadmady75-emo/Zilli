export type SearchLanguage = 'ar' | 'en';
export type SearchItem = {title:string;snippet:string;link:string;date:string|null};
export type SearchCard = {title:string;text:string;link:string|null};
export type SearchResult = {answerBox:SearchCard|null;knowledgeGraph:SearchCard|null;organic:SearchItem[]};

type SearchOptions = {apiKey?:string;send?:typeof fetch;signal?:AbortSignal};

export class SearchError extends Error {
  readonly code:'invalid'|'unavailable';
  constructor(code:SearchError['code']) {super(code);this.code=code;}
}

export function normalizeSearchQuery(value:unknown):string|null {
  if (typeof value!=='string' || value.length>1000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) return null;
  const query=value.trim();
  return query && [...query].length<=500?query:null;
}

const object=(value:unknown):Record<string,unknown>|null=>value!==null && typeof value==='object' && !Array.isArray(value)?value as Record<string,unknown>:null;
const text=(value:unknown,limit:number)=>typeof value==='string'
  ?value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,' ').replace(/\s+/g,' ').trim().slice(0,limit).trimEnd():'';

// Result links are display-only. Never fetch them or expose executable schemes,
// embedded credentials, IP literals, local DNS names, or non-default ports.
function safeLink(value:unknown):string|null {
  if (typeof value!=='string' || value.length>1024 || !/^https:\/\//i.test(value) || /[\s\u0000-\u001f\u007f\\]/.test(value)) return null;
  try {
    const url=new URL(value);
    if (url.protocol!=='https:' || url.username || url.password || url.port || url.href.length>1024) return null;
    const host=url.hostname.replace(/\.$/,'');
    if (!/^(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+(?:[a-z]{2,}|xn--[a-z\d-]+)$/.test(host) || /\.(?:localhost|local|internal|lan|home|test|invalid|example|onion)$/.test(host) || host.endsWith('.home.arpa')) return null;
    return url.href;
  } catch {return null;}
}

function card(value:unknown,knowledge=false):SearchCard|null {
  const fields=object(value);
  if (!fields) return null;
  const description=knowledge?text(fields.description,480):text(fields.answer,480)||text(fields.snippet,480)||text(fields.snippetHighlighted,480);
  if (!description) return null;
  return {title:text(fields.title,160),text:description,link:knowledge?safeLink(fields.descriptionLink)??safeLink(fields.website):safeLink(fields.link)};
}

function parseResults(value:unknown):SearchResult {
  const fields=object(value);
  if (!fields) throw new SearchError('unavailable');
  const answerBox=card(fields.answerBox),knowledgeGraph=card(fields.knowledgeGraph,true);
  if (!Array.isArray(fields.organic) && !answerBox && !knowledgeGraph) throw new SearchError('unavailable');
  const organic:SearchItem[]=[];
  const seen=new Set<string>();
  for (const raw of Array.isArray(fields.organic)?fields.organic:[]) {
    const row=object(raw);
    if (!row) continue;
    const link=safeLink(row.link),title=text(row.title,160);
    if (!link || !title || seen.has(link)) continue;
    seen.add(link);
    organic.push({title,snippet:text(row.snippet,480),link,date:text(row.date,64)||null});
    if (organic.length===5) break;
  }
  return {answerBox,knowledgeGraph,organic};
}

export async function readSearchJson(message:Request|Response,limit:number,signal:AbortSignal):Promise<unknown> {
  if (!message.body || Number(message.headers.get('content-length'))>limit) {
    void message.body?.cancel().catch(()=>{});
    throw new RangeError('search_body_size');
  }
  const reader=message.body.getReader();
  const cancel=()=>{void reader.cancel().catch(()=>{});};
  signal.addEventListener('abort',cancel,{once:true});
  try {
    signal.throwIfAborted();
    const decoder=new TextDecoder('utf-8',{fatal:true});
    let size=0,body='';
    while (true) {
      const {done,value}=await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size+=value.byteLength;
      if (size>limit) throw new RangeError('search_body_size');
      body+=decoder.decode(value,{stream:true});
    }
    return JSON.parse(body+decoder.decode());
  } catch(error) {cancel();throw error;}
  finally {signal.removeEventListener('abort',cancel);reader.releaseLock();}
}

export async function searchSerper(query:unknown,language:SearchLanguage,options:SearchOptions={}):Promise<SearchResult> {
  const q=normalizeSearchQuery(query);
  if (!q) throw new SearchError('invalid');
  const apiKey=(options.apiKey??process.env.SERPER_API_KEY)?.trim();
  if (!apiKey) throw new SearchError('unavailable');
  options.signal?.throwIfAborted();
  const localize=language==='ar'||/[\p{Script=Arabic}]/u.test(q);
  const timeout=new AbortController();
  const signal=options.signal?AbortSignal.any([options.signal,timeout.signal]):timeout.signal;
  const timer=setTimeout(()=>timeout.abort(),4500);
  let onAbort:()=>void=()=>{};
  try {
    const interruption=new Promise<never>((_,reject)=>{
      onAbort=()=>reject(signal.reason);
      signal.addEventListener('abort',onAbort,{once:true});
    });
    const retrieve=async()=>{
      const response=await (options.send??fetch)('https://google.serper.dev/search',{
        method:'POST',headers:{'X-API-KEY':apiKey,'Content-Type':'application/json'},
        body:JSON.stringify({q,...(localize?{gl:'eg',hl:'ar'}:{}),num:5}),
        redirect:'error',cache:'no-store',signal,
      });
      if (signal.aborted || !response.ok) {
        void response.body?.cancel().catch(()=>{});
        throw new SearchError('unavailable');
      }
      return parseResults(await readSearchJson(response,128*1024,signal));
    };
    return await Promise.race([interruption,retrieve()]);
  } catch {
    options.signal?.throwIfAborted();
    // Do not read or propagate upstream diagnostics (including 401/403/429).
    throw new SearchError('unavailable');
  } finally {clearTimeout(timer);signal.removeEventListener('abort',onAbort);}
}
