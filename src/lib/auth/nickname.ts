import type { User } from '@supabase/supabase-js';

export const NICKNAME_MAX_LENGTH = 60;

function cleanName(value: unknown) {
  if (typeof value !== 'string') return '';
  const clean = value.normalize('NFC').replace(/\s+/gu, ' ').replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, '').replace(/ +/g, ' ').trim();
  let name = '';
  for (const character of clean) {
    if (name.length + character.length > NICKNAME_MAX_LENGTH) break;
    name += character;
  }
  return name.trimEnd();
}

export function googleNickname(user: Pick<User, 'app_metadata' | 'user_metadata'> | null | undefined) {
  if (user?.app_metadata.provider !== 'google') return '';
  const { full_name, given_name, first_name } = user.user_metadata;
  return cleanName(full_name) || cleanName(given_name) || cleanName(first_name);
}
