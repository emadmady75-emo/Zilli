import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { demoAccount, fixture } from '../supabase-fixture.mjs';

export async function googleOAuthFixture() {
  const backend = await fixture();
  const codes = new Map();
  const events = { authorized: 0, exchanged: 0 };
  const user = { app_metadata: { provider: 'google', providers: ['google'] }, user_metadata: { full_name: '  Google\u202E\tTester  ', given_name: 'Google' } };
  let callback;
  let cancel = false;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const json = (value, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    try {
      const params = url.searchParams;
      if (request.method === 'GET' && url.pathname === '/auth/v1/authorize') {
        const challenge = params.get('code_challenge') ?? '';
        if (params.get('provider') !== 'google' || params.get('redirect_to') !== callback || params.get('code_challenge_method')?.toLowerCase() !== 's256' || !/^[\w-]{43}$/.test(challenge)) {
          return json({ message: 'Invalid synthetic authorization request' }, 400);
        }
        events.authorized++;
        const target = new URL(callback);
        target.searchParams.set('next', 'https://untrusted.example.test/');
        if (cancel) {
          target.searchParams.set('error', 'access_denied');
          target.searchParams.set('error_description', 'Synthetic provider detail never shown');
        } else {
          const code = randomUUID();
          codes.set(code, challenge);
          target.searchParams.set('code', code);
        }
        response.writeHead(303, { location: target.href });
        return response.end();
      }
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      if (request.method === 'POST' && url.pathname === '/auth/v1/token' && params.get('grant_type') === 'pkce') {
        const { auth_code, code_verifier } = JSON.parse(body);
        const challenge = createHash('sha256').update(String(code_verifier)).digest('base64url');
        if (request.headers.apikey !== backend.apiKey || codes.get(auth_code) !== challenge) {
          return json({ code: 'bad_code_verifier', message: 'Synthetic provider detail never shown' }, 400);
        }
        codes.delete(auth_code);
        const session = await fetch(`${backend.url}/auth/v1/token?grant_type=password`, {
          method: 'POST', headers: { apikey: backend.apiKey, 'content-type': 'application/json' }, body: JSON.stringify(demoAccount),
        });
        if (!session.ok) return json({ message: 'Synthetic session unavailable' }, 502);
        const data = await session.json();
        events.exchanged++;
        return json({ ...data, user: { ...data.user, ...user } });
      }
      const headers = { ...request.headers };
      delete headers.host;
      const result = await fetch(`${backend.url}${url.pathname}${url.search}`, { method: request.method, headers, body });
      if (url.pathname === '/auth/v1/user' && result.ok) return json({ ...await result.json(), ...user });
      response.writeHead(result.status, Object.fromEntries(result.headers));
      response.end(Buffer.from(await result.arrayBuffer()));
    } catch (error) {
      console.error('Synthetic OAuth endpoint:', error.message);
      json({ message: 'Synthetic OAuth endpoint failed' }, 500);
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    db: backend.db, apiKey: backend.apiKey, events,
    url: `http://127.0.0.1:${server.address().port}`,
    setCallback: value => { callback = value; },
    setCancel: value => { cancel = value; },
    async close() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await backend.close();
    },
  };
}
