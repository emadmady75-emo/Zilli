import {isReaction,type Reaction} from '../timeline/reactions.ts';

export const moods = ['anchor','copilot','nudge','playful'] as const;
export type Mood = (typeof moods)[number];
export const isMood = (v: unknown): v is Mood => moods.some(m=>m===v);
const marker='[[MOOD:';
const reactMarker='[[REACT:';
const voiceNoteMarker='[[VOICE_NOTE]]';
const markers=[marker,reactMarker,voiceNoteMarker];
export type ReactionEvent={type:'reaction';reaction:Reaction};
export type VoiceNoteEvent={type:'voice_note'};
export async function* moodStream(source: AsyncIterable<string>): AsyncGenerator<{type:'mood';mood:Mood}|{type:'delta';text:string}|ReactionEvent|VoiceNoteEvent> {
  let buffer='', first=true, trimLeading=true, sawReaction=false, sawVoiceNote=false;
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
    while (buffer) {
      if (trimLeading) buffer=buffer.trimStart();
      const start=Math.min(...markers.map(token=>{const index=buffer.indexOf(token);return index<0?Infinity:index;}));
      if (start!==Infinity) {
        if (start) { yield {type:'delta',text:buffer.slice(0,start)}; buffer=buffer.slice(start);trimLeading=false; }
        if (buffer.startsWith(voiceNoteMarker)) {
          if (trimLeading&&!sawVoiceNote) {sawVoiceNote=true;yield {type:'voice_note'};}
          buffer=buffer.slice(voiceNoteMarker.length);
          continue;
        }
        const token=buffer.startsWith(reactMarker)?reactMarker:marker;
        const end=buffer.indexOf(']]',token.length);
        if (end<0) {if (buffer.length>128) throw new Error('Invalid control marker');break;}
        if (token===reactMarker && trimLeading && !sawReaction) {
          const reaction=buffer.slice(token.length,end);
          sawReaction=true;
          if (isReaction(reaction)) yield {type:'reaction',reaction};
        }
        buffer=buffer.slice(end+2);
        continue;
      }
      let keep=Math.min(voiceNoteMarker.length-1,buffer.length);
      while (keep && !markers.some(token=>buffer.endsWith(token.slice(0,keep)))) keep--;
      const text=buffer.slice(0,buffer.length-keep);
      buffer=buffer.slice(buffer.length-keep);
      if (text) {trimLeading=false;yield {type:'delta',text};}
      break;
    }
  }
  if (first) yield {type:'mood',mood:'copilot'};
  // The only buffered suffix is an unfinished control marker; never render it.
}
