'use client';
import { createContext, useContext, useRef, useState, type ReactNode } from 'react';
import { Languages, Moon, Sun } from 'lucide-react';
import { savePreference } from '@/app/actions';
import { cookieNames, directory, type Preferences } from '@/lib/preferences';
import { translations } from '@/lib/i18n/translations';

type Controls = Preferences & { toggle: (key: keyof Preferences) => void; syncFailed: boolean; copy: typeof translations.ar };
const LanguageContext = createContext<Controls | null>(null);
export function LanguageProvider({ initial, children }: { initial: Preferences; children: ReactNode }) {
  const [values, setValues] = useState(initial);
  const current = useRef(initial);
  const queue = useRef(Promise.resolve());
  const [syncFailed, setSyncFailed] = useState(false);
  function toggle(key: keyof Preferences) {
    const next: Preferences = key === 'language' ? { ...current.current, language: current.current.language === 'ar' ? 'en' : 'ar' } : { ...current.current, theme: current.current.theme === 'dark' ? 'light' : 'dark' };
    current.current = next;
    setValues(next);
    const root = document.documentElement;
    root.lang = next.language; root.dir = directory(next.language);
    root.classList.toggle('dark', next.theme === 'dark');
    root.style.colorScheme = next.theme;
    document.cookie = `${cookieNames[key]}=${next[key]}; Path=/; Max-Age=31536000; SameSite=Lax${location.protocol === 'https:' ? '; Secure' : ''}`;
    try { localStorage.setItem(cookieNames[key], next[key]); } catch { /* cookie remains authoritative */ }
    queue.current = queue.current.then(async () => {
      try { setSyncFailed((await savePreference(key,next[key])).status !== 'ok'); }
      catch { setSyncFailed(true); }
    });
  }
  return <LanguageContext.Provider value={{ ...values, toggle, syncFailed, copy: translations[values.language] }}>{children}</LanguageContext.Provider>;
}
export function useLanguage() {
  const context = useContext(LanguageContext);
  if (!context) throw new Error('LanguageProvider missing');
  return context;
}
export function PreferencesControls() {
  const { copy, language, theme, toggle, syncFailed } = useLanguage();
  return <div className="toggles">
    <button type="button" className="icon language" aria-label={copy.switchLanguage} onClick={() => toggle('language')}><Languages size={16}/><span>{language === 'ar' ? 'EN' : 'عربي'}</span></button>
    <button type="button" className="icon" aria-label={copy.switchTheme} aria-pressed={theme === 'light'} onClick={() => toggle('theme')}>{theme === 'dark' ? <Sun size={18}/> : <Moon size={18}/>}</button>
    {syncFailed && <span className="sync-error" role="status">{copy.failed}</span>}
  </div>;
}
