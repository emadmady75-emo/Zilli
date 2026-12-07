import { isReaction, type Reaction } from './reactions.ts';

export type ChatSubmission={
  mode:'first_encounter'|'message'|'retry';
  content?:string;
  messageId?:string;
  replyToMessageId?:string;
  files?:File[];
  voiceNote?:boolean;
  spaceId?:string;
};

export function chatRequest({mode,content,messageId,replyToMessageId,files,voiceNote,spaceId}:ChatSubmission):Pick<RequestInit,'headers'|'body'> {
  const fields={
    mode,content,messageId:mode==='message'?messageId:undefined,retryMessageId:mode==='retry'?messageId:undefined,
    replyToMessageId:mode==='message'?replyToMessageId:undefined,spaceId,
    timezone:Intl.DateTimeFormat().resolvedOptions().timeZone||'Africa/Cairo',clientIsoTime:new Date().toISOString(),
  };
  const marked=mode==='message'&&voiceNote===true;
  if (marked&&files?.length) throw new TypeError('Voice notes use JSON without attachments');
  if (!files?.length) return {headers:{'Content-Type':'application/json'},body:JSON.stringify(marked?{...fields,voiceNote:true}:fields)};
  const body=new FormData();
  for (const [key,value] of Object.entries(fields)) if (value!==undefined) body.set(key,value);
  for (const file of files) body.append('files',file);
  return {body};
}

export async function requestUserReaction(id:string, reaction:Reaction|null, signal:AbortSignal, send=fetch):Promise<Reaction|null> {
  const response=await send(`/api/messages/${encodeURIComponent(id)}/reaction`, {
    method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({reaction}),signal,
  });
  const result=response.ok?await response.json().catch(()=>null):null;
  if (result?.id!==id || (result.user_reaction!==null && !isReaction(result.user_reaction))) throw new Error('Reaction update failed');
  return result.user_reaction;
}
