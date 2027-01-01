import assert from 'node:assert/strict';
import test from 'node:test';
import { blueskyMetrics, xMetrics } from '../packages/publishing/metrics.ts';
import { downloadAvatar } from '../packages/social/avatars.ts';
import { googleBusinessAdapter } from '../packages/social/google-business.ts';
import { linkedinAdapter } from '../packages/social/linkedin.ts';
import { metaAdapter } from '../packages/social/meta.ts';
import { pinterestAdapter } from '../packages/social/pinterest.ts';
import type { Adapter, Credential } from '../packages/social/provider.ts';
import { threadsAdapter } from '../packages/social/threads.ts';
import { tiktokAdapter } from '../packages/social/tiktok.ts';
import { youtubeAdapter } from '../packages/social/youtube.ts';

const credential: Credential = { accessToken: 'provider-token', scopes: [], expiresAt: Date.now() + 3600000 };
const picture = 'https://cdn.fixture.invalid/picture.jpg';
const other = 'https://cdn.fixture.invalid/other.jpg';
const ok = { code: 'ok' };
const channel = (thumbnails?: unknown) => ({ items: [{ snippet: { thumbnails } }] });
const place = (category: string, urls: object) => ({ locationAssociation: { category }, ...urls });

type Case = { name: string; adapter: (send: typeof fetch) => Adapter; id?: string; credential?: Credential; url: string; found: unknown[]; none: unknown[] };
const cases: Case[] = [
  { name: 'linkedin', adapter: linkedinAdapter, url: 'https://api.linkedin.com/v2/userinfo', found: [{ picture }], none: [{}] },
  { name: 'threads', adapter: threadsAdapter, url: 'https://graph.threads.com/v1.0/me?fields=threads_profile_picture_url',
    found: [{ id: '1', threads_profile_picture_url: picture }], none: [{ id: '1' }] },
  { name: 'facebook', adapter: send => metaAdapter('facebook', send), id: '98', url: 'https://graph.facebook.com/v27.0/98/picture?redirect=0&type=large',
    found: [{ data: { url: picture, is_silhouette: false } }], none: [{ data: { url: picture, is_silhouette: true } }, { data: {} }] },
  { name: 'instagram', adapter: send => metaAdapter('instagram', send), id: '77', url: 'https://graph.facebook.com/v27.0/77?fields=profile_picture_url',
    found: [{ id: '77', profile_picture_url: picture }], none: [{ id: '77' }] },
  { name: 'pinterest', adapter: pinterestAdapter, id: '5', url: 'https://api.pinterest.com/v5/user_account', found: [{ profile_image: picture }], none: [{}] },
  { name: 'pinterest sandbox', adapter: pinterestAdapter, id: '5', credential: { ...credential, providerEnvironment: 'sandbox' },
    url: 'https://api-sandbox.pinterest.com/v5/user_account', found: [{ profile_image: picture }], none: [{}] },
  { name: 'youtube', adapter: youtubeAdapter, url: 'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true',
    found: [channel({ medium: { url: picture }, default: { url: other } }), channel({ default: { url: picture } })], none: [channel(), channel({})] },
  { name: 'tiktok', adapter: tiktokAdapter, url: 'https://open.tiktokapis.com/v2/user/info/?fields=avatar_url_100,avatar_url',
    found: [{ data: { user: { avatar_url_100: picture, avatar_url: other } }, error: ok }, { data: { user: { avatar_url: picture } }, error: ok }],
    none: [{ data: { user: {} }, error: ok }] },
  { name: 'google_business', adapter: googleBusinessAdapter, id: 'accounts/1/locations/2', url: 'https://mybusiness.googleapis.com/v4/accounts/1/locations/2/media',
    found: [
      { mediaItems: [place('COVER', { googleUrl: other }), place('LOGO', { googleUrl: other }), place('PROFILE', { thumbnailUrl: picture, googleUrl: other })] },
      { mediaItems: [place('COVER', { googleUrl: other }), place('LOGO', { googleUrl: picture })] },
    ], none: [{}, { mediaItems: [place('COVER', { googleUrl: other }), { googleUrl: other }] }] },
];

for (const item of cases) test(`${item.name} reads its picture from the expected field and host`, async () => {
  for (const [bodies, expected] of [[item.found, picture], [item.none, null]] as const) {
    for (const body of bodies) {
      let calls = 0;
      const adapter = item.adapter(async (input, init) => {
        calls++;
        assert.equal(String(input), item.url);
        assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer provider-token');
        return Response.json(body);
      });
      assert.equal(await adapter.avatar!(item.id ?? 'account', item.credential ?? credential), expected);
      assert.equal(calls, 1);
    }
  }
  const failing = item.adapter(async () => new Response(null, { status: 403 }));
  await assert.rejects(failing.avatar!(item.id ?? 'account', item.credential ?? credential));
});

test('X and Bluesky read the picture in the follower request, and a bad picture never costs the count', async () => {
  const check = async (collector: typeof xMetrics, id: string, url: string, body: (value: unknown) => unknown, expected: [unknown, unknown][]) => {
    for (const [value, avatar] of expected) {
      const calls: string[] = [];
      const profile = await collector(async input => { calls.push(String(input)); return Response.json(body(value)); }).profile(id, credential);
      assert.deepEqual(profile, { followers: 12, avatar });
      assert.deepEqual(calls, [url]);
    }
  };
  await check(xMetrics, '42', 'https://api.x.com/2/users/42?user.fields=public_metrics,profile_image_url',
    value => ({ data: { id: '42', public_metrics: { followers_count: 12 }, profile_image_url: value } }), [
      ['https://pbs.twimg.com/profile_images/1/me_normal.jpg', 'https://pbs.twimg.com/profile_images/1/me_bigger.jpg'],
      ['https://abs.twimg.com/sticky/default_profile_images/default_profile_normal.png', null], [undefined, null], [7, undefined],
    ]);
  await check(blueskyMetrics, 'did:plc:studio', 'https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=did%3Aplc%3Astudio',
    value => ({ followersCount: 12, avatar: value }), [
      ['https://cdn.bsky.app/img/avatar/plain/did:plc:studio/abc@jpeg', 'https://cdn.bsky.app/img/avatar_thumbnail/plain/did:plc:studio/abc@jpeg'],
      [undefined, null], [{ url: picture }, undefined],
    ]);
});

const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
const large = (size: number) => { const bytes = new Uint8Array(size); bytes.set(png); return bytes; };

test('the picture download sends no credentials and labels the image by its bytes', async () => {
  const samples: [Uint8Array<ArrayBuffer>, string][] = [[png, 'image/png'], [new Uint8Array([255, 216, 255, 224]), 'image/jpeg'],
    [new Uint8Array([82, 73, 70, 70, 0, 0, 0, 0, 87, 69, 66, 80]), 'image/webp'], [large(300 * 1024), 'image/png']];
  for (const [bytes, type] of samples) {
    const image = await downloadAvatar(picture, async (input, init) => {
      assert.equal(String(input), picture);
      assert.equal(new Headers(init?.headers).has('authorization'), false);
      assert.equal(init?.redirect, 'error');
      assert.ok(init?.signal);
      return new Response(bytes, { headers: { 'content-type': 'text/html' } });
    });
    assert.equal(image, `data:${type};base64,${Buffer.from(bytes).toString('base64')}`);
    assert.ok(image.length <= 410000);
  }
});

test('the picture download refuses unsafe addresses before any request', async () => {
  for (const address of ['http://cdn.fixture.invalid/a.png', 'https://127.0.0.1/a.png', 'https://2130706433/a.png', 'https://0x7f.1/a.png', 'https://10.0.0.1./a.png',
    'https://[::1]/a.png', 'https://localhost/a.png', 'https://localhost./a.png', 'https://app.localhost/a.png', 'https://user:pass@cdn.fixture.invalid/a.png',
    'https://cdn.fixture.invalid:8443/a.png', 'data:image/png;base64,AAAA', 'nonsense']) {
    await assert.rejects(downloadAvatar(address, async () => { throw new assert.AssertionError({ message: 'requested ' + address }); }),
      error => !(error instanceof assert.AssertionError), address);
  }
});

test('the picture download refuses redirects, errors, oversized bodies and files that are not images', async () => {
  const rejects = (response: () => Response) => assert.rejects(downloadAvatar(picture, async (_, init) => {
    const result = response();
    // What fetch does with this option.
    if (result.status === 302 && init?.redirect === 'error') throw new TypeError('unexpected redirect');
    return result;
  }));
  await rejects(() => new Response(null, { status: 302, headers: { location: other } }));
  await rejects(() => new Response(png, { status: 404 }));
  await rejects(() => new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', { headers: { 'content-type': 'image/png' } }));

  let canceled = 0, pulled = 0;
  const endless = (headers?: HeadersInit) => new Response(new ReadableStream({
    pull(controller) { pulled++; controller.enqueue(large(64 * 1024)); }, cancel() { canceled++; },
  }, { highWaterMark: 0 }), { headers });
  await rejects(() => endless({ 'content-length': String(300 * 1024 + 1) }));
  assert.deepEqual([canceled, pulled], [1, 0]);
  await rejects(() => endless());
  assert.deepEqual([canceled, pulled], [2, 5]);
});
