import type { Language } from '@/lib/preferences';
import styles from './google-entry.module.css';

export const googleCopy = {
  ar: { button: 'المتابعة باستخدام Google', divider: 'أو', error: 'تعذّرت المتابعة. حاول مرة أخرى أو استخدم بريدك الإلكتروني.' },
  en: { button: 'Continue with Google', divider: 'or', error: 'Could not continue. Try again or sign in with email.' },
} satisfies Record<Language, { button: string; divider: string; error: string }>;

export function GoogleEntry({ language, disabled }: { language: Language; disabled: boolean }) {
  const copy = googleCopy[language];
  return <>
    <form action="/auth/google" method="post">
      <button type="submit" className={styles.button} disabled={disabled}>
        {/* Google G artwork from Google's FirebaseUI sign-in assets. */}
        <svg className={styles.mark} viewBox="0 0 118 120" width="20" height="20" aria-hidden="true" focusable="false">
          <path fill="#4285F4" d="M117.6 61.3636364C117.6 57.1090909 117.218182 53.0181818 116.509091 49.0909091H60V72.3H92.2909091C90.9 79.8 86.6727273 86.1545455 80.3181818 90.4090909V105.463636H99.7090909C111.054545 95.0181818 117.6 79.6363636 117.6 61.3636364Z"/>
          <path fill="#34A853" d="M60 120C76.2 120 89.7818182 114.627273 99.7090909 105.463636L80.3181818 90.4090909C74.9454545 94.0090909 68.0727273 96.1363636 60 96.1363636C44.3727273 96.1363636 31.1454545 85.5818182 26.4272727 71.4H6.38181818V86.9454545C16.2545455 106.554545 36.5454545 120 60 120Z"/>
          <path fill="#FBBC05" d="M26.4272727 71.4C25.2272727 67.8 24.5454545 63.9545455 24.5454545 60C24.5454545 56.0454545 25.2272727 52.2 26.4272727 48.6V33.0545455H6.38181818C2.31818182 41.1545455 0 50.3181818 0 60C0 69.6818182 2.31818182 78.8454545 6.38181818 86.9454545L26.4272727 71.4Z"/>
          <path fill="#EA4335" d="M60 23.8636364C68.8090909 23.8636364 76.7181818 26.8909091 82.9363636 32.8363636L100.145455 15.6272727C89.7545455 5.94545455 76.1727273 0 60 0C36.5454545 0 16.2545455 13.4454545 6.38181818 33.0545455L26.4272727 48.6C31.1454545 34.4181818 44.3727273 23.8636364 60 23.8636364Z"/>
        </svg>
        <span>{copy.button}</span>
      </button>
    </form>
    <div className={styles.divider}>{copy.divider}</div>
  </>;
}
