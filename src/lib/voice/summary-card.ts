export type VoiceSummaryCard = {version:1;title:string;durationMs:number;bullets:string[]};
export const MAX_VOICE_DURATION_MS=86_400_000;

const text=(value:unknown,max:number):value is string=>typeof value==='string'&&value.length<=max*2&&
  value===value.trim()&&[...value].length<=max&&!!value&& !/[\p{Cc}\p{Cf}\p{Cs}<>]/u.test(value);
export const validVoiceDuration=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&
  value>=0&&value<=MAX_VOICE_DURATION_MS;
export const voiceSummaryObject=(value:unknown):value is Record<string,unknown>=>typeof value==='object'&&value!==null&&
  [null,Object.prototype].includes(Object.getPrototypeOf(value));

export function projectVoiceSummaryCard(value:unknown):VoiceSummaryCard|null {
  if (!voiceSummaryObject(value)||Object.keys(value).length!==4||value.version!==1||!text(value.title,96)||
    !validVoiceDuration(value.durationMs)||!Array.isArray(value.bullets)||value.bullets.length<2||value.bullets.length>4||
    !value.bullets.every(bullet=>text(bullet,240))) return null;
  return {version:1,title:value.title,durationMs:value.durationMs,bullets:[...value.bullets]};
}

/** Pure validation for saved/legacy timeline data. Render strings as text, not HTML. */
export function parseVoiceSummaryCard(content:unknown):VoiceSummaryCard|null {
  if (typeof content!=='string'||content.length>4000) return null;
  try {return projectVoiceSummaryCard(JSON.parse(content));}catch {return null;}
}
