export const languages = ['ar', 'en'] as const;
export const themes = ['dark', 'light'] as const;
export const genders = ['male', 'female'] as const;
export const avatars = { male: ['mared_classic', 'mared_echo'], female: ['nour_classic', 'nour_echo'] } as const;
export const auras = ['#6366F1', '#10B981', '#F59E0B', '#F43F5E'] as const;
export type Language = typeof languages[number];
export type Theme = typeof themes[number];
export type Gender = typeof genders[number];
export type Avatar = (typeof avatars)[Gender][number];
export type Aura = typeof auras[number];
export type Preferences = { language: Language; theme: Theme };
export type Companion = { nickname: string; userGender: Gender; name: string; gender: Gender; avatar: Avatar; aura: Aura };
export const cookieNames = { language: 'mared_language', theme: 'mared_theme' } as const;

export function preference<T extends string>(value: unknown, choices: readonly T[], fallback: T): T {
  return choices.includes(value as T) ? value as T : fallback;
}
export const directory = (language: Language) => language === 'ar' ? 'rtl' : 'ltr';
export function normalizeDigits(value: string) {
  return value.replace(/[٠-٩۰-۹]/g, (digit) => String(digit.charCodeAt(0) - (digit >= '۰' ? 0x06F0 : 0x0660)));
}
export const isPin = (value: string) => /^[0-9]{4}$/.test(value);
export function validCompanion(value: Companion) {
  const validName = (s: unknown) => typeof s === 'string' && !!s.trim() && [...s.trim()].length <= 60;
  return !!value && validName(value.nickname) && validName(value.name) && genders.includes(value.gender) &&
    (avatars[value.gender] as readonly string[]).includes(value.avatar) && auras.includes(value.aura);
}
export function defaultName(gender: Gender, language: Language) {
  return gender === 'female' ? (language === 'ar' ? 'نور' : 'Nour') : (language === 'ar' ? 'آدم' : 'Adam');
}
