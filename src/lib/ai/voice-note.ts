export const surpriseCooldown = 9;

export function hasSurpriseCooldown(recentAssistant:readonly {voice_note?:boolean}[]) {
  return recentAssistant.length>=surpriseCooldown && !recentAssistant.slice(0,surpriseCooldown).some(message=>message.voice_note===true);
}

export function canOfferSurpriseVoiceNote(reply:string,recentAssistant:readonly {voice_note?:boolean}[]) {
  const text=reply.trim();
  return !!text && [...text].length<=240 && hasSurpriseCooldown(recentAssistant) &&
    !/[\r\n`<>]|https?:|\bwww\.|(?:^|\s)(?:[-*+#>]\s|\p{Nd}+[.)]\s)|[{}]|=>|\b(?:function|import|SELECT\s+.+\s+FROM)\b/iu.test(text);
}
