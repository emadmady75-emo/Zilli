/* Never cache auth, messages, or HTML. The OS UI gets only fixed, generic copy. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let english = false;
  try { english = event.data?.json()?.language === 'en'; } catch { /* use the generic Arabic default */ }
  event.waitUntil(self.registration.showNotification(english ? 'Zilli' : 'ظلّي', {
    body: english ? 'Open Zilli for a check-in.' : 'افتح ظلّي علشان نطمن عليك.',
    lang: english ? 'en' : 'ar', dir: english ? 'ltr' : 'rtl',
    icon:'/icons/icon-192.png', tag:'mared-pulse',
  }));
});

self.addEventListener('notificationclick', (event) => {
  if (event.notification.tag !== 'mared-pulse') return;
  event.notification.close();
  event.waitUntil((async () => {
    const target = new URL('/?pulse=1', self.location.origin).href;
    const windows = await self.clients.matchAll({ type:'window', includeUncontrolled:true });
    // Don't reload an open chat and discard its draft just to show the hook.
    const existing = windows.find(client => { const url = new URL(client.url); return url.origin === self.location.origin && url.pathname === '/'; });
    if (existing) {
      await existing.focus();
      existing.postMessage({ type:'mared:pulse' });
    } else await self.clients.openWindow(target);
  })());
});
