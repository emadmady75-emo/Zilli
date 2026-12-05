import { searchPlaceholders } from '../ai/quoted-message.ts';
import { vaultPlaceholders } from '../memory/vault.ts';
import type { Message } from '../supabase/types.ts';
import { isPrivateSpeech } from '../voice/client-api.ts';
import { parseVoiceSummaryCard } from '../voice/summary-card.ts';

const privateMarkers = Object.values(vaultPlaceholders).flatMap(Object.values);
const recalledSecret = /I found it in your vault\s*[:：]|لقيتها في الخزنة\s*[:：]/iu;

function cleanText(raw:string) {
  const text = raw
    .replace(/\[\[(?:VOICE_NOTE|(?:MOOD|REACT):[^\]\r\n]*)\]\]/gi, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '')
    .trim();
  if (recalledSecret.test(text) || privateMarkers.some(marker=>text.includes(marker)) ||
      Object.values(searchPlaceholders).some(marker=>text.includes(marker)) || isPrivateSpeech(text)) return '';
  return text;
}

export function messageCopyText(message:Pick<Message,'content'|'mood_tag'>,sessionText?:string):string {
  // Only the public-search placeholder may use session text. Vault recalls never enter the clipboard.
  if (message.mood_tag === 'call_summary') {
    const summary = parseVoiceSummaryCard(message.content);
    if (!summary) return '';
    const parts = [summary.title, ...summary.bullets].map(cleanText);
    return parts.every(Boolean) ? [parts[0], ...parts.slice(1).map(bullet=>`• ${bullet}`)].join('\n') : '';
  }
  // Preserve code, links and line breaks while dropping HTML that isn't rendered.
  const content=Object.values(searchPlaceholders).includes(message.content.trim())?sessionText??'':message.content;
  const text = cleanText(content).split(/(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\r\n]+`|<!--[\s\S]*?(?:-->|$)[\t ]*|<\/?[a-z][\w:-]*(?:[\t ]+[^<>]*)?[\t ]*\/?>)/gi)
    .map((part,index)=>index%2 ? (part.startsWith('<')?'':part) : part.replace(/^[ \t]*#{1,6}[ \t]+/gm, '').replace(/(\*\*|__|~~)([^\r\n]+?)\1/g,'$2'))
    .join('');
  return cleanText(text);
}

export async function writeMessageClipboard(text:string) {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) {await navigator.clipboard.writeText(text);return true;}
  } catch { /* Some browsers deny the modern API but support gesture-initiated copy. */ }
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.tabIndex = -1;
  field.setAttribute('aria-hidden','true');
  field.style.cssText = 'position:fixed;inset-block-start:0;inset-inline-start:0;width:1px;height:1px;opacity:0;pointer-events:none;font-size:16px';
  document.body.append(field);
  try {
    field.focus({preventScroll:true});
    field.select();
    field.setSelectionRange(0,text.length);
    return document.execCommand('copy');
  } catch {return false;}
  finally {field.remove();previous?.focus({preventScroll:true});}
}
