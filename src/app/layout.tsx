import type { Metadata, Viewport } from 'next';
import { IBM_Plex_Sans_Arabic, Plus_Jakarta_Sans } from 'next/font/google';
import { LanguageProvider } from '@/components/language-provider';
import { PwaSetup } from '@/components/pwa-setup';
import { directory } from '@/lib/preferences';
import { readPreferences } from '@/lib/server-preferences';
import './globals.css';

const arabic = IBM_Plex_Sans_Arabic({ subsets: ['arabic','latin'], weight: ['400','500','600','700'], variable: '--font-ar', display:'swap' });
const english = Plus_Jakarta_Sans({ subsets: ['latin'], variable: '--font-en', display:'swap' });
export const metadata: Metadata = { title: 'ظلّي | Zilli', description: 'Your space with Zilli.', manifest:'/manifest.json', appleWebApp: { capable:true, statusBarStyle:'default', title:'ظلّي' }, robots: { index:false, follow:false } };
export const viewport: Viewport = { width:'device-width', initialScale:1, viewportFit:'cover', themeColor:'#09090B' };
export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const preferences = await readPreferences();
  return <html lang={preferences.language} dir={directory(preferences.language)} style={{ colorScheme:preferences.theme }} className={`${arabic.variable} ${english.variable} ${preferences.theme === 'dark' ? 'dark' : ''}`}>
    <body><LanguageProvider key={`${preferences.language}:${preferences.theme}`} initial={preferences}>{children}</LanguageProvider><PwaSetup/></body>
  </html>;
}
