import { normalizeSearchQuery, readSearchJson, searchSerper } from '../../../../lib/search/serper.ts';
import { guardVoicePost, isVoiceLanguage, mediaType, voiceHeaders, voiceIssue, voiceJson, type VoiceEnvironment, type VoiceOwner } from '../../../../lib/voice/request.ts';

type Dependencies = {owner:VoiceOwner;env:VoiceEnvironment;send?:typeof fetch;now?:()=>number};

export function createLiveSearchHandler({owner,env,send,now=Date.now}:Dependencies) {
  // Per-instance fixed window: bounded by the process cap, no query retention.
  // In a scaled deployment this is a best-effort guard, not a distributed quota.
  const owners=new Map<string,number>();
  let resetsAt=0, total=0;
  return guardVoicePost(owner,env,async(request,ownerId)=>{
    if (mediaType(request.headers.get('content-type'))!=='application/json') return voiceIssue('invalid',415);
    let value:unknown;
    try {value=await readSearchJson(request,4096,AbortSignal.any([request.signal,AbortSignal.timeout(3000)]));}
    catch(error) {
      if (error instanceof RangeError && error.message==='search_body_size') return voiceIssue('invalid',413);
      return voiceIssue('invalid',400);
    }
    if (!value || typeof value!=='object' || Array.isArray(value)) return voiceIssue('invalid',400);
    const {query:input,language}=value as Record<string,unknown>;
    const query=normalizeSearchQuery(input), apiKey=env.SERPER_API_KEY?.trim();
    if (!query || !isVoiceLanguage(language)) return voiceIssue('invalid',400);
    if (!apiKey) return voiceIssue('unavailable',503);
    request.signal.throwIfAborted();
    const time=now();
    if (time>=resetsAt) {owners.clear();total=0;resetsAt=time+60_000;}
    const count=owners.get(ownerId)??0;
    if (total>=60 || count>=6) return Response.json({code:'rate_limited'}, {
      status:429,headers:{...voiceHeaders,'Retry-After':String(Math.max(1,Math.ceil((resetsAt-time)/1000)))},
    });
    owners.set(ownerId,count+1);total++;
    const result=await searchSerper(query,language,{apiKey,send,signal:request.signal});
    return voiceJson({answer:result.answerBox?.text??result.knowledgeGraph?.text??null,items:result.organic});
  });
}
