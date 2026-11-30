import { authorizeCron, dispatchPulse, type PulseSender, type PulseStore } from './dispatch.ts';
import type { Message } from '../supabase/types.ts';
import { parsePushSubscription, type PushSubscription, type Vapid } from './transport.ts';

const headers = { 'Cache-Control':'private, no-store' };
const reply = (data: object, status = 200) => Response.json(data, { headers, status });
const error = (code: string, status: number) => reply({code}, status);
type User = {

  status(): Promise<boolean>;
  subscribe(sub: PushSubscription): Promise<boolean>;
  unsubscribe(): Promise<boolean>;
  testHook(): Promise<{kind:'curiosity_gap'|'bold_observation'|'instant_value';message:Message;created:boolean} | null>;
};
type UserDeps = { session(): Promise<User | null>; vapid(): Vapid | null; origin(): string | undefined };

async function subscriptionBody(req: Request) {
  if (req.headers.get('content-type')?.split(';',1)[0].trim().toLowerCase() !== 'application/json') return error('invalid',415);
  const reader = req.body?.getReader();
  if (!reader) return error('invalid',400);
  const bytes = new Uint8Array(4096);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset+value.byteLength>bytes.byteLength) {
        void reader.cancel().catch(()=>{});
        return error('invalid',413);
      }
      bytes.set(value,offset);
      offset+=value.byteLength;
    }
    return parsePushSubscription(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,offset)))) ?? error('invalid',400);
  } catch { return error('invalid',400); }
  finally { reader.releaseLock(); }
}

export function pulseHttp(deps: UserDeps) {
  const run = async (req: Request, write: boolean, operation: (user: User) => Promise<Response>) => {
    try {
      const configured = deps.origin();
      const origin = configured ? new URL(configured).origin : new URL(req.url).origin;
      const source = req.headers.get('origin');
      if ((write || source !== null) && source !== origin || req.headers.get('sec-fetch-site') === 'cross-site') return error('unauthorized',403);
      const user = await deps.session();
      return user ? await operation(user) : error('unauthorized',401);
    } catch { return error('storage_failed',503); }
  };
  return {
    status: (req: Request) => run(req,false,async user => {
      const vapid = deps.vapid();
      const active = await user.status();
      return reply({ available:!!vapid, active, ...(vapid && {publicKey:vapid.publicKey}) });
    }),
    subscribe: (req: Request) => run(req,true,async user => {
      if (!deps.vapid()) return error('push_unavailable',503);
      const sub = await subscriptionBody(req);
      if (sub instanceof Response) return sub;
      return await user.subscribe(sub) ? reply({active:true}) : error('subscription_in_use',409);
    }),
    unsubscribe: (req: Request) => run(req,true,async user => {
      return await user.unsubscribe() ? reply({active:false}) : error('storage_failed',503);
    }),
    test: (req: Request) => run(req,true,async user => {
      const hook = await user.testHook();
      return hook ? reply({hook}) : error('chat_busy',409);
    }),
  };
}

export function pulseCron(deps: { secret(): string | undefined; vapid(): Vapid | null; store(): PulseStore | null; sender(vapid: Vapid): PulseSender }) {
  return async (req: Request) => {
    if (!authorizeCron(req.headers.get('authorization'),deps.secret())) return error('unauthorized',401);
    try {
      const vapid = deps.vapid();
      if (!vapid) return error('push_unavailable',503);
      const store = deps.store();
      if (!store) return error('cron_unavailable',503);
      const report = await dispatchPulse(store,deps.sender(vapid));
      return reply(report,report.failed ? 502 : 200);
    } catch { return error('cron_failed',503); }
  };
}
