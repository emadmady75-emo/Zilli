import { PreferencesControls } from './language-provider';
import styles from './brand.module.css';

// Keep the app shell, favicon and install icons on the same Z silhouette.
const mark = 'M18 14H48V20L27 41H47L40 48H13V42L35 20H12Z';

export function ZilliLogo({ variant = 'header' }: { variant?: 'header' | 'hero' | 'onboarding' }) {
  return <svg className={`${styles.logo} ${styles[variant]}`} viewBox="0 0 64 64" aria-hidden="true" focusable="false">
    <path d={mark} transform="translate(6 6)" fill="var(--zilli-rear)"/>
    <path d={mark} transform="translate(3 3)" fill="var(--zilli-shadow)"/>
    <path d={mark} fill="var(--zilli-face)"/>
  </svg>;
}

export function Brand({ label }: { label: string }) {
  return <span className="brand"><ZilliLogo/><span lang="en" dir="ltr">{label}</span></span>;
}
export function PublicHeader({ label }: { label: string }) {
  return <header className="header"><Brand label={label}/><PreferencesControls/></header>;
}
