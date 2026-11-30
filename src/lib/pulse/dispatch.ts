import { createHash, timingSafeEqual } from 'node:crypto';
import type { PulseLanguage } from './hook.ts';
import { parsePushSubscription, type PushSubscription } from './transport.ts';

export type PulseOutcome = 'sent' | 'expired' | 'failed' | 'skipped';
export type PulseStore = {
  candidates(): Promise<string[]>;
  claim(owner: string): Promise<string | null>;
  target(owner: string, claim: string): Promise<({ language: PulseLanguage } & PushSubscription) | null>;
  finish(owner: string, claim: string, result: PulseOutcome): Promise<boolean>;
};
export type PulseSender = (sub: PushSubscription, language: PulseLanguage) => Promise<Exclude<PulseOutcome, 'skipped'>>;

export function authorizeCron(authorization: string | null, secret: string | undefined) {
  if (!authorization || !secret || !secret.trim()) return false;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(authorization), digest(`Bearer ${secret}`));
}

export async function dispatchPulse(db: PulseStore, send: PulseSender) {
  const owners = [...new Set(await db.candidates())].slice(0, 20);
  const report = { candidates:owners.length, sent:0, expired:0, skipped:0, failed:0 };
  async function one(owner: string): Promise<PulseOutcome> {
    try {
      const claim = await db.claim(owner);
      if (!claim) return 'skipped';
      let result: PulseOutcome;
      try {
        const target = await db.target(owner, claim);
        const sub = target && parsePushSubscription({endpoint:target.endpoint,keys:target});
        result = !target ? 'skipped' : !sub ? 'expired' : await send(sub, target.language==='en' ? 'en' : 'ar');
      } catch { result = 'failed'; }
      return await db.finish(owner, claim, result) ? result : 'failed';
    } catch { return 'failed'; }
  }
  for (let offset=0; offset<owners.length; offset+=4) {
    for (const result of await Promise.all(owners.slice(offset,offset+4).map(one))) report[result]++;
  }
  return report;
}
