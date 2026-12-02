import { searchPlaceholders } from '../ai/quoted-message.ts';
import { extractMemory, type MemoryModel } from '../memory/extract.ts';
import { isVaultPlaceholder, vaultGate } from '../memory/vault.ts';
import type { HotMemory } from '../memory/types.ts';
import type { Database, Message } from '../supabase/types.ts';
import { mediaType, voiceIssue, voiceJson, type VoiceEnvironment, type VoiceLanguage } from './request.ts';

type Rpc = Database['public']['Functions'];
type Memory = {
  capture: () => Promise<{hotMemory:HotMemory;language:VoiceLanguage}|null>;
  model: MemoryModel;
  apply: (args:Rpc['apply_memory']['Args']) => Promise<void>;
};
type Connection = {
  begin: (args:Rpc['begin_voice_chat']['Args']) => Promise<Rpc['begin_voice_chat']['Returns']|null>;
  finish: (args:Rpc['finish_voice_chat']['Args']) => Promise<Rpc['finish_voice_chat']['Returns']>;
  memory?: Memory;
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isId = (value:unknown):value is string => typeof value==='string' && value.length===36 && uuid.test(value);
const maxBytes = 48 * 1024;
const validText = (value:unknown):value is string => typeof value==='string' && !!value.trim() &&
  [...value].length<=4000 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ud800-\udfff]/u.test(value);
// Live transcriptions have punctuation and spoken paraphrases. Be more conservative
// here than the typed vault command parser: neither side of a vault exchange is saved.
const vaultSpeech = (text:string) => isVaultPlaceholder(text) || !!vaultGate(text) ||
  /\b(?:vault|(?:save|store|keep)\s+(?:this|the|my)\s+secret|remember\s+my\s+secret)\b|(?<!\p{L})(?:(?:[وبفلك]?ال)?خز(?:ان|ن)(?:[ةه]|ت(?:ي|ك|نا|ه[ام]?))|[اأإ]حفظ\s+السر|ده\s+سر\s+بينا|فاكر\s+السر)(?!\p{L})/iu.test(text.normalize('NFKC').replace(/[\u0640\u064b-\u065f\u0670]/gu,''));

async function readTurn(request:Request, signal:AbortSignal):Promise<unknown> {
  if (!request.body) return null;
  if (Number(request.headers.get('content-length'))>maxBytes) return 'too_large';
  const reader=request.body.getReader();
  const cancel=()=>{void reader.cancel().catch(()=>{});};
  const decode=new TextDecoder('utf-8',{fatal:true});
  let size=0, text='';
  signal.addEventListener('abort',cancel,{once:true});
  try {
    signal.throwIfAborted();
    for (;;) {
      const {done,value}=await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size+=value.byteLength;
      if (size>maxBytes) {cancel();return 'too_large';}
      text+=decode.decode(value,{stream:true});
    }
    // Invalid JSON/encoding remains an input rejection, never a database write.
    const data:unknown=JSON.parse(text+decode.decode());
    return typeof data==='object' ? data : null;
  } catch {cancel();return null;}
  finally {signal.removeEventListener('abort',cancel);reader.releaseLock();}
}

function isSaved(message:Message|null|undefined, role:Message['role']):message is Message {
  return !!message && isId(message.id) && message.role===role && typeof message.content==='string' &&
    Number.isFinite(Date.parse(message.created_at)) && (role==='user' ? message.mood_tag==='voice_call' : /^voice_(?:anchor|copilot|nudge|playful)$/.test(message.mood_tag));
}

export function liveTurnHandler({connect,env,after}:{
  connect:()=>Promise<Connection|null>;
  env:VoiceEnvironment;
  after:(job:()=>Promise<void>)=>void;
}) {
  return async function post(request:Request) {
    const site=request.headers.get('sec-fetch-site');
    if (request.headers.get('origin')!==(env.MARED_APP_URL||new URL(request.url).origin) || (site && site!=='same-origin')) {
      return voiceIssue('unauthorized',403);
    }
    if (mediaType(request.headers.get('content-type'))!=='application/json') return voiceIssue('invalid',400);
    const signal=AbortSignal.any([request.signal,AbortSignal.timeout(8_000)]);
    let release:(()=>Promise<unknown>)|undefined;
    try {
      const value=await readTurn(request,signal);
      if (signal.aborted) return voiceIssue('aborted',408);
      if (value==='too_large') return voiceIssue('invalid',413);
      if (!value || typeof value!=='object' || Array.isArray(value) || Object.keys(value).length!==4) return voiceIssue('invalid',400);
      const {callId,turnId,userText:rawUser,assistantText:rawAssistant}=value as Record<string,unknown>;
      if (!isId(callId)||!isId(turnId)||!validText(rawUser)||!validText(rawAssistant)) return voiceIssue('invalid',400);
      const userText=rawUser.trim(), assistantText=rawAssistant.trim();
      if (vaultSpeech(userText)||vaultSpeech(assistantText)) return voiceIssue('voice_vault',400);
      if (Object.values(searchPlaceholders).some(text=>text===userText||text===assistantText)) return voiceIssue('invalid',400);
      const db=await connect();
      if (!db) return voiceIssue('unauthorized',401);
      if (request.signal.aborted) return voiceIssue('aborted',408);
      // The message UUID is stable across retransmits. Each RPC attempt gets its own
      // lease UUID so a failed or late attempt cannot finish or clean up a retry.
      const p_id=crypto.randomUUID();
      release=()=>db.finish({p_id,p_content:null,p_mood:null});
      const grant=await db.begin({p_id,p_content:userText,p_message_id:turnId,p_call_id:callId});
      if (!grant) return voiceIssue('storage_failed',503);
      if (grant.status!=='ok') release=undefined;
      const user=grant.message;
      if (grant.status==='completed') {
        if (!isSaved(user,'user') || user.id!==turnId.toLowerCase() || user.content!==userText || !isSaved(grant.reply,'assistant')) return voiceIssue('storage_failed',503);
        if (grant.reply.content!==assistantText) return voiceIssue('nothing_to_retry',409);
        return voiceJson({user,assistant:grant.reply,replay:true});
      }
      if (grant.status!=='ok') return voiceIssue(grant.status,grant.status==='unauthorized'?403:grant.status==='invalid'?400:409);
      if (!isSaved(user,'user') || user.id!==turnId.toLowerCase() || user.content!==userText) return voiceIssue('storage_failed',503);
      if (request.signal.aborted) return voiceIssue('aborted',408);
      const memory=db.memory;
      // Capture the revision before completing the write. A wipe before finish
      // invalidates this lease; a wipe after finish invalidates this memory patch.
      const context=memory ? await memory.capture().catch(()=>null) : null;
      if (request.signal.aborted) return voiceIssue('aborted',408);
      const assistant=await db.finish({p_id,p_content:assistantText,p_mood:'copilot'});
      if (!isSaved(assistant,'assistant') || assistant.content!==assistantText) return voiceIssue('storage_failed',503);
      release=undefined;
      if (memory && context) after(async()=>{
        const signal=AbortSignal.timeout(14_000);
        const {hotMemory,language}=context;
        const patch=await extractMemory({userText:user.content,assistantText:assistant.content,hotMemory,language,signal},memory.model);
        if (patch && !signal.aborted) await memory.apply({p_revision:hotMemory.revision,p_source_message_id:user.id,p_patch:patch}).catch(()=>{});
      });
      return voiceJson({user,assistant,replay:false});
    } catch {return voiceIssue('storage_failed',503);}
    finally {
      // Use an independent deadline in the adapter: cleanup must work after the
      // HTTP request aborts. SQL also expires leases if storage is unreachable.
      await release?.().catch(()=>{});
    }
  };
}
