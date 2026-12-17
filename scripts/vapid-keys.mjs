// Prints a VAPID key pair for browser push notifications. Put both lines in your environment.
const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
const { d } = await crypto.subtle.exportKey('jwk', pair.privateKey);
console.log(`POSTSET_VAPID_PUBLIC_KEY=${Buffer.from(raw).toString('base64url')}`);
console.log(`POSTSET_VAPID_PRIVATE_KEY=${d}`);
