export const moods = ['anchor','copilot','nudge','playful'] as const;
export type Mood = (typeof moods)[number];
export const isMood = (v: unknown): v is Mood => moods.some(m=>m===v);
const marker='[[MOOD:';
export async function* moodStream(source: AsyncIterable<string>): AsyncGenerator<{type:'mood';mood:Mood}|{type:'delta';text:string}> {
  let buffer='', first=true, trimLeading=true;
  for await (const chunk of source) {
    buffer+=chunk;
    if (first) {
      buffer=buffer.trimStart();
      if (marker.startsWith(buffer)) continue;
      if (buffer.startsWith(marker)) {
        const end=buffer.indexOf(']]',marker.length);
        if (end<0) { if (buffer.length>128) throw new Error('Invalid mood header'); continue; }
        const tag=buffer.slice(marker.length,end);
        yield {type:'mood',mood:isMood(tag)?tag:'copilot'};
        buffer=buffer.slice(end+2);
      } else yield {type:'mood',mood:'copilot'};
      first=false;
    }
    if (trimLeading) { buffer=buffer.trimStart(); if (!buffer) continue; trimLeading=false; }
    while (buffer) {
      const start=buffer.indexOf(marker);
      if (start>=0) {
        if (start) { yield {type:'delta',text:buffer.slice(0,start)}; buffer=buffer.slice(start); }
        const end=buffer.indexOf(']]',marker.length);
        if (end<0) {if (buffer.length>128) throw new Error('Invalid mood marker');break;}
        buffer=buffer.slice(end+2);
        continue;
      }
      let keep=Math.min(marker.length-1,buffer.length);
      while (keep && !buffer.endsWith(marker.slice(0,keep))) keep--;
      const text=buffer.slice(0,buffer.length-keep);
      buffer=buffer.slice(buffer.length-keep);
      if (text) yield {type:'delta',text};
      break;
    }
  }
  if (first) yield {type:'mood',mood:'copilot'};
  // The only buffered suffix is an unfinished control marker; never render it.
}
