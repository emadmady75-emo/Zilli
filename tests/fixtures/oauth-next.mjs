import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const scratch = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'hermes', 'cache', 'scratch') : process.env.TMPDIR;

// A fresh working directory and an allowlisted child env ensure Next cannot load repository credentials.
export async function oauthNext(t) {
  assert.ok(scratch, 'Set TMPDIR to a writable scratch directory');
  await mkdir(scratch, { recursive: true });
  const sandbox = await mkdtemp(join(scratch, 'mared-sprint10a-oauth-'));
  let child;
  let output = '';
  const stop = async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      if (process.platform === 'win32') {
        const killTree = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
        await once(killTree, 'exit');
      } else {
        process.kill(-child.pid, 'SIGTERM');
      }
      await exited;
    }
    child = undefined;
  };
  t.after(async () => {
    await stop();
    await rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  for (const entry of ['src', 'public', 'package.json', 'next.config.mjs', 'postcss.config.mjs', 'tsconfig.json']) {
    await cp(join(root, entry), join(sandbox, entry), { recursive: true });
  }
  const dependencies = join(root, 'node_modules');
  if (process.platform === 'win32') {
    const copy = spawn('robocopy.exe', [dependencies, join(sandbox, 'node_modules'), '/E', '/MT:16', '/R:1', '/W:1', '/XD', '.cache'], { windowsHide: true, stdio: 'ignore' });
    const [status] = await once(copy, 'exit');
    assert.ok(status !== null && status < 8, `Isolated dependency copy failed (robocopy ${status})`);
  } else {
    await cp(dependencies, join(sandbox, 'node_modules'), { recursive: true });
  }
  const fonts = join(sandbox, 'fonts.cjs');
  await writeFile(fonts, 'module.exports = new Proxy({}, { get: (_, url) => `@font-face { font-family: "${new URL(url).searchParams.get("family").split(":")[0].replaceAll("+", " ")}"; src: local("Arial"); }` });');
  return async ({ backend, localPreview = false } = {}) => {
    await stop();
    output = '';
    const socket = createServer();
    socket.listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const { port } = socket.address();
    await new Promise(resolve => socket.close(resolve));
    const origin = `http://127.0.0.1:${port}`;
    backend?.setCallback?.(`${origin}/auth/callback`);
    child = spawn(process.execPath, [join(sandbox, 'node_modules/next/dist/bin/next'), 'dev', '--webpack', '-H', '127.0.0.1', '-p', String(port)], {
      cwd: sandbox, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|systemroot|windir|localappdata|userprofile|home|tmp|temp|tmpdir)$/i.test(key))),
        NEXT_TELEMETRY_DISABLED: '1', NEXT_FONT_GOOGLE_MOCKED_RESPONSES: fonts, MARED_APP_URL: origin, MARED_LOCAL_MODE: localPreview ? '1' : '0',
        ...(backend ? { NEXT_PUBLIC_SUPABASE_URL: backend.url, NEXT_PUBLIC_SUPABASE_ANON_KEY: backend.apiKey } : {}),
        MEMORY_AI_PROVIDER: 'off', AI_GOOGLE_SEARCH: 'off',
      },
    });
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    for (let attempt = 0; attempt < 50 && child.exitCode === null; attempt++) {
      const res = await fetch(`${origin}/login`, { signal: AbortSignal.timeout(60_000) }).catch(() => null);
      if (res?.ok) return origin;
      await sleep(300);
    }
    assert.fail(`Scratch Next dev did not serve login\n${output}`);
  };
}
