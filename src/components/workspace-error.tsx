'use client';
import { PublicHeader } from './brand';
import { useLanguage } from './language-provider';
export function WorkspaceError() {
  const { copy } = useLanguage();
  return <div className="frame"><PublicHeader label={copy.brand}/><main className="onboarding"><section className="glass setup-card"><h1>{copy.failed}</h1><a className="primary" href="/">{copy.retry}</a></section></main></div>;
}
