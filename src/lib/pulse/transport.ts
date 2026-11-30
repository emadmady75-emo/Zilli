import { createECDH, ECDH, timingSafeEqual } from 'node:crypto';
import { BlockList, isIPv4 } from 'node:net';

export type PushSubscription = { endpoint: string; p256dh: string; auth: string };
export type Vapid = { publicKey: string; privateKey: string; subject: string };

// Keep the raw canonical form in sync with migration 006. Trust only these vendor-controlled routes.
const endpointPattern = /^https:\/\/(?:fcm\.googleapis\.com\/fcm\/send\/[a-zA-Z0-9_:-]+|(?:updates\.)?push\.services\.mozilla\.com\/wpush\/v[12]\/[a-zA-Z0-9_-]+|(?:[a-z0-9-]+\.)?push\.apple\.com\/[a-zA-Z0-9_/-]+|[a-z0-9-]+\.notify\.windows\.com\/\?token=[a-zA-Z0-9_.~%+/-]+={0,2})$/u;
export function allowedPushEndpoint(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > 2000 || value.trim() !== value || !endpointPattern.test(value)) return null;
  try {
    const parsed = new URL(value);
    return parsed.href === value ? parsed : null;
  } catch { return null; }
}

function canonicalKey(value: unknown, length: number) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(value) || value.length !== Math.ceil(length * 8 / 6)) return null;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length === length && bytes.toString('base64url') === value ? bytes : null;
}

export function parsePushSubscription(input: unknown): PushSubscription | null {
  if (!input || typeof input !== 'object' || !('endpoint' in input) || !('keys' in input)) return null;
  const { endpoint, keys } = input;
  if (!allowedPushEndpoint(endpoint) || typeof endpoint !== 'string' || !keys || typeof keys !== 'object' || !('p256dh' in keys) || !('auth' in keys)) return null;
  const { p256dh, auth } = keys;
  if (typeof p256dh !== 'string' || typeof auth !== 'string') return null;
  const key = canonicalKey(p256dh, 65);
  if (!key || key[0] !== 4 || !canonicalKey(auth, 16)) return null;
  try { ECDH.convertKey(key, 'prime256v1'); }
  catch { return null; }
  return { endpoint, p256dh, auth };
}

export function readVapid(env: Readonly<Record<string, string | undefined>>): Vapid | null {
  const publicKey = env.VAPID_PUBLIC_KEY || env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  const { VAPID_PRIVATE_KEY:privateKey, VAPID_SUBJECT:subject } = env;
  if (!publicKey || !privateKey || !subject || subject.length > 300 || /\s/u.test(subject)) return null;
  const publicBytes = canonicalKey(publicKey, 65);
  const privateBytes = canonicalKey(privateKey, 32);
  if (!publicBytes || !privateBytes) return null;
  try {
    const contact = new URL(subject);
    if (contact.protocol === 'mailto:' ? !/^[^@?]+@[^@?]+$/u.test(contact.pathname) : contact.protocol !== 'https:' || !contact.hostname || contact.hostname === 'localhost' || contact.username || contact.password) return null;
    const key = createECDH('prime256v1');
    key.setPrivateKey(privateBytes);
    if (!timingSafeEqual(key.getPublicKey(), publicBytes)) return null;
    return { publicKey, privateKey, subject };
  } catch { return null; }
}

const blocked = new BlockList();
const nonPublic = [
  ['0.0.0.0',8], ['10.0.0.0',8], ['100.64.0.0',10], ['127.0.0.0',8], ['169.254.0.0',16],
  ['172.16.0.0',12], ['192.0.0.0',24], ['192.0.2.0',24], ['192.88.99.0',24], ['192.168.0.0',16],
  ['198.18.0.0',15], ['198.51.100.0',24], ['203.0.113.0',24], ['224.0.0.0',4], ['240.0.0.0',4],
] as const;
for (const [base, prefix] of nonPublic) blocked.addSubnet(base, prefix, 'ipv4');
// The sender resolves A records, rejects non-global results, and pins the chosen address to the TLS request.
export function publicPushAddress(address: string) {
  return isIPv4(address) && !blocked.check(address, 'ipv4');
}
