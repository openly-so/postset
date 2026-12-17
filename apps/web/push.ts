import { request } from './client.ts';

let publicKey: string | null | undefined;
export const setPushKey = (key: string | null) => { publicKey = key; };
export const pushSupported = () => !!publicKey && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

function bytes(base64: string) {
  const padded = (base64 + '='.repeat((4 - base64.length % 4) % 4)).replaceAll('-', '+').replaceAll('_', '/');
  return Uint8Array.from(atob(padded), char => char.charCodeAt(0));
}

/** Asks for permission, subscribes this browser and registers the subscription with Postset. */
export async function enablePush() {
  if (!pushSupported() || !publicKey) throw new Error('Push notifications are not available.');
  if (await Notification.requestPermission() !== 'granted') throw new Error('Allow notifications in your browser to turn on push.');
  const registration = await navigator.serviceWorker.register('/push-worker.js');
  const subscription = await registration.pushManager.getSubscription()
    ?? await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(publicKey) });
  await request('/api/v1/me/push-subscriptions', subscription.toJSON());
}

/** Unsubscribes this browser and forgets every browser Postset has for this person. */
export async function disablePush() {
  const registration = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration('/push-worker.js') : undefined;
  await (await registration?.pushManager.getSubscription())?.unsubscribe();
  await request('/api/v1/me/push-subscriptions/remove', {});
}
