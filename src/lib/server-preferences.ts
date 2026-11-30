import { cookies } from 'next/headers';
import { cookieNames, languages, preference, themes, type Preferences } from '@/lib/preferences';

export async function readPreferences(): Promise<Preferences> {
  const jar = await cookies();
  return { language: preference(jar.get(cookieNames.language)?.value, languages, 'ar'), theme: preference(jar.get(cookieNames.theme)?.value, themes, 'dark') };
}
export async function writePreferences(values: Preferences) {
  const jar = await cookies();
  for (const key of ['language','theme'] as const) jar.set(cookieNames[key], values[key], { path: '/', sameSite: 'lax', maxAge: 31_536_000 });
}
