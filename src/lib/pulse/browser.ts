export class PushSetupError extends Error {
  code: 'denied' | 'failure' | 'in_use';
  constructor(code: PushSetupError['code']) { super(code); this.code = code; }
}

type Consent = {
  permission(): Promise<NotificationPermission>;
  manager(): Promise<PushManager>;
  save(subscription: PushSubscription): Promise<void>;
};

function applicationKey(publicKey: string) {
  return Uint8Array.from(atob(publicKey.replaceAll('-','+').replaceAll('_','/')),char=>char.charCodeAt(0));
}

/** Called only by a user gesture; request permission before the first asynchronous browser operation. */
export async function enableBrowserPush(publicKey: string, consent: Consent) {
  if (await consent.permission() !== 'granted') throw new PushSetupError('denied');
  const key = applicationKey(publicKey);
  const manager = await consent.manager();
  let subscription = await manager.getSubscription();
  if (subscription) {
    const old = new Uint8Array(subscription.options.applicationServerKey ?? new ArrayBuffer(0));
    if (old.length !== key.length || !old.every((byte,index)=>byte === key[index])) {
      if (!(await subscription.unsubscribe())) throw new PushSetupError('failure');
      subscription = null;
    }
  }
  subscription ??= await manager.subscribe({ userVisibleOnly:true, applicationServerKey:key });
  await consent.save(subscription);
}
