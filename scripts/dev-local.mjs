import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { fixture, demoAccount } from '../tests/supabase-fixture.mjs';

const root = fileURLToPath(new URL('../',import.meta.url));
const storage = resolve(root,'data/local-db.json');
const legacy = resolve(root,'.mared-local/pgdata');
const port = 3001;
const origin = `http://localhost:${port}`;
// OS-held loopback lock prevents two previews from opening the same PGlite folder.
const lock = createServer(socket => socket.destroy());
let backend, child, stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  if (signal && child && child.exitCode === null) child.kill();
  try { await backend?.close(); } finally { lock.close(); }
}
try {
  await new Promise((done,fail) => { lock.once('error',fail); lock.listen(3011,'127.0.0.1',done); });
  let dataDir;
  try {await access(legacy);dataDir=legacy;} catch(e) {if(e.code!=='ENOENT')throw e;}
  backend = await fixture({dataDir,jsonPath:storage});
  child = spawn(process.execPath,[resolve(root,'node_modules/next/dist/bin/next'),'dev','-H','127.0.0.1','-p',String(port)],{
    cwd:root, stdio:'inherit',
    env:{ ...process.env, MARED_LOCAL_MODE:'1', MARED_APP_URL:origin,
      NEXT_PUBLIC_SUPABASE_URL:backend.url, NEXT_PUBLIC_SUPABASE_ANON_KEY:backend.apiKey, SUPABASE_SERVICE_ROLE_KEY:backend.serviceKey },
  });
  process.once('SIGINT',() => void shutdown(true));
  process.once('SIGTERM',() => void shutdown(true));
  child.once('error',error => { console.error(error.message);process.exitCode=1;void shutdown(true); });
  child.once('exit',code => { process.exitCode=code ?? 0;void shutdown(false); });
  console.log(`Mared local preview: ${origin}/login\nDemo account: ${demoAccount.email}\nDemo password: ${demoAccount.password}\nLocal DB: ${storage}\nUse synthetic data only. No hosted connection.`);
} catch (error) {
  console.error(error.code==='EADDRINUSE' ? 'Another local preview is running or lock port 3011 is in use.' : error.message);
  process.exitCode=1;
  await shutdown(true);
}
