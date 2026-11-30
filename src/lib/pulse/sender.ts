import { Resolver } from 'node:dns/promises';
import { request } from 'node:https';
import { checkServerIdentity } from 'node:tls';
import { generateRequestDetails, type RequestDetails } from 'web-push';
import type { PulseSender } from './dispatch.ts';
import { allowedPushEndpoint, publicPushAddress, type Vapid } from './transport.ts';

type Wire = Omit<RequestDetails,'body'> & { body: Buffer };
type Network = {
  resolve(host: string): Promise<string[]>;
  post(endpoint: URL, address: string, details: Wire): Promise<number>;
};

const network: Network = {
  resolve: hostname => new Resolver({timeout:1500,tries:1}).resolve4(hostname),
  async post(endpoint,address,details) {
    return new Promise((resolve,reject) => {
      // No redirects, proxies, or a second DNS lookup. Verify TLS for the vendor domain, not the pinned IP.
      const outgoing = request({
        hostname:address, port:443, family:4, agent:false,
        servername:endpoint.hostname, rejectUnauthorized:true,
        checkServerIdentity:(_,cert)=>checkServerIdentity(endpoint.hostname,cert),
        path:endpoint.pathname+endpoint.search, method:'POST',
        headers:{...details.headers, Host:endpoint.hostname}, signal:AbortSignal.timeout(3500),
      },response=>{
        resolve(response.statusCode ?? 0);
        response.destroy();
      });
      outgoing.on('error',reject);
      outgoing.end(details.body);
    });
  },
};

export function createPushSender(vapid: Vapid, io: Network = network): PulseSender {
  return async (subscription,language) => {
    const endpoint = allowedPushEndpoint(subscription.endpoint);
    if (!endpoint) return 'expired';
    try {
      const addresses = await io.resolve(endpoint.hostname);
      if (!addresses.length || !addresses.every(publicPushAddress)) return 'failed';
      const details = generateRequestDetails({endpoint:endpoint.href,keys:{p256dh:subscription.p256dh,auth:subscription.auth}},
        JSON.stringify({language:language === 'en' ? 'en' : 'ar'}),
        { vapidDetails:vapid, contentEncoding:'aes128gcm', urgency:'low', TTL:300, topic:'mared-pulse' });
      const code = await io.post(endpoint,addresses[0],details);
      if (code===404 || code===410) return 'expired';
      return code>=200 && code<300 ? 'sent' : 'failed';
    } catch { return 'failed'; }
  };
}
