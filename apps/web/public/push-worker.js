// Postset sends empty pushes. On each one, ask Postset for the newest notice so its content never passes through the push service.
self.addEventListener('push', event => {
  event.waitUntil((async () => {
    let notice = null;
    try {
      const response = await fetch('/api/v1/notifications/latest-push', { credentials: 'same-origin' });
      if (response.ok) notice = (await response.json()).notification;
    } catch { /* Offline: fall back to a generic notice. */ }
    await self.registration.showNotification(notice?.title ?? 'Postset', {
      body: notice?.body ?? 'Something in Postset needs you.', icon: '/favicon.svg', badge: '/favicon.svg',
      tag: notice?.id ?? 'postset', data: { url: notice?.url ?? '/' },
    });
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = new URL(event.notification.data?.url ?? '/', self.location.origin);
  if (target.origin !== self.location.origin) return;
  event.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const tab = open.find(client => new URL(client.url).origin === target.origin);
    if (tab) { await tab.navigate(target.href); return tab.focus(); }
    return self.clients.openWindow(target.href);
  })());
});
