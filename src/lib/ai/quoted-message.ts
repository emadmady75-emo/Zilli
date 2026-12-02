import {isVaultPlaceholder,vaultGate} from '../memory/vault.ts';

export const searchPlaceholders={en:'[Live search reply — shown in this session]',ar:'[رد بحث مباشر — يظهر في الجلسة الحالية]'};

export function formatQuotedMessage({role,content,mood_tag}:{role:'user'|'assistant';content:string;mood_tag:string}) {
  if (!content.trim() || mood_tag==='call_summary' || isVaultPlaceholder(content)
    || (role==='user' && vaultGate(content)) || Object.values(searchPlaceholders).includes(content.trim())) return null;
  const escaped=content.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  return `<quoted_message sender="${role}">${escaped}</quoted_message>`;
}
