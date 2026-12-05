import { searchPlaceholders } from '../ai/quoted-message.ts';
import { vaultPlaceholders } from '../memory/vault.ts';
import type { Message } from '../supabase/types.ts';
import { isPrivateSpeech } from './client-api.ts';
import { sanitizeSpeechText } from './speech-text.ts';
import type { VoiceSummaryCard } from './summary-card.ts';
import { parseVoiceSummaryCard } from './summary-card.ts';

const searchMarkers: readonly string[] = Object.values(searchPlaceholders);
const speechMarkers = [...searchMarkers, ...Object.values(vaultPlaceholders).flatMap(Object.values)]
  .map(sanitizeSpeechText);
const recalledSecret = /I found it in your vault\s*[:：]|لقيتها في الخزنة\s*[:：]/iu;

function safePart(raw: string) {
  const text = sanitizeSpeechText(raw);
  if (isPrivateSpeech(raw) || isPrivateSpeech(text) || recalledSecret.test(text) ||
    speechMarkers.some(marker => text.includes(marker))) return null;
  return text;
}

export function messageListenText(
  message: Pick<Message, 'role' | 'mood_tag' | 'content'>, sessionText?: string, summary?: VoiceSummaryCard | null,
): string {
  if (message.role !== 'assistant') return '';
  if (message.mood_tag === 'call_summary') {
    const card = summary === undefined ? parseVoiceSummaryCard(message.content) : summary;
    if (!card) return '';
    const parts = [card.title, ...card.bullets].map(safePart);
    if (parts.some(part => part === null)) return '';
    return parts.filter(part => part && /[\p{L}\p{N}]/u.test(part))
      .map(part => /[.!?؟…]$/u.test(part!) ? part : `${part}.`).join(' ');
  }
  // Vault content is persisted as a placeholder, but its live DOM can contain the actual secret.
  // Only the known search placeholder is allowed to substitute its in-session answer.
  const raw = searchMarkers.includes(message.content.trim()) ? sessionText : message.content;
  const text = raw ? safePart(raw) : null;
  return text && /[\p{L}\p{N}]/u.test(text) ? text : '';
}
