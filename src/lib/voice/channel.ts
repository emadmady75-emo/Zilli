const callUuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export type VoiceChatChannel={kind:'chat'}|{kind:'voice';callId:string}|{kind:'invalid'};
export function voiceChatRequest(body:{channel?:unknown;callId?:unknown},mode:string,files:number):VoiceChatChannel {
  if (body.channel===undefined&&body.callId===undefined) return {kind:'chat'};
  if(body.channel!=='voice_call'||mode!=='message'||files||typeof body.callId!=='string'||!callUuid.test(body.callId))return {kind:'invalid'};
  return {kind:'voice',callId:body.callId};
}

export function focusCurrentAttachment<T>(current:T):T[] {return [current];}
