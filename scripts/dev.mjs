import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import nextEnv from '@next/env';
import { supabaseConfig } from '../src/lib/supabase/config.ts';

const root=fileURLToPath(new URL('../',import.meta.url));
nextEnv.loadEnvConfig(root,true);
const url=process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
const key=process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
const partial=(url && !url.includes('YOUR_PROJECT_REF')) || (key && !key.startsWith('YOUR_'));
if (supabaseConfig()) {
  const app=spawn(process.execPath,[fileURLToPath(new URL('../node_modules/next/dist/bin/next',import.meta.url)),'dev',...process.argv.slice(2)],{cwd:root,stdio:'inherit'});
  app.once('exit',code=>{process.exitCode=code??0;});
  app.once('error',()=>{console.error('Could not start Next.js.');process.exitCode=1;});
} else if (partial) {
  console.error('Supabase configuration is incomplete or invalid. Fix both settings, or run npm run dev:local for the isolated preview.');
  process.exitCode=1;
} else await import('./dev-local.mjs');
