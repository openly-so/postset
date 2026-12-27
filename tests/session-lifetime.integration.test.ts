import assert from 'node:assert/strict';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { makeApp } from '../apps/api/app.ts';
import { createVault, randomToken, validateVault } from '../packages/auth/secrets.ts';
import { loadConfig } from '../packages/config/index.ts';
import { connect } from '../packages/database/index.ts';
import { organizationMemberships, organizations, sessions } from '../packages/database/schema.ts';
import { subscribe } from '../packages/realtime/access.ts';

const database = process.env.POSTSET_TEST_DATABASE_URL;
const origin = 'http://localhost:3000';
const password = 'Test-only password 218';
const day = 86400000;
const lifetime = 400 * day;
const maxAge = 60 * 60 * 24 * 400;

function parseSetCookie(raw: string) {
  const [pair, ...attributes] = raw.split(';').map(part => part.trim());
  const separator = pair.indexOf('=');
  return { name: pair.slice(0, separator), value: pair.slice(separator + 1), attributes };
}

const isSessionToken = (raw: string) => /^(?:__Secure-)?(?:better-auth\.)?session_token=/.test(raw);

function sessionCookie(response: Response) {
  const raw = response.headers.getSetCookie().find(isSessionToken);
  return raw === undefined ? undefined : parseSetCookie(raw);
}

function cookieOf(response: Response) {
  return response.headers.getSetCookie().map(raw => {
    const cookie = parseSetCookie(raw);
    return `${cookie.name}=${cookie.value}`;
  }).join('; ');
}

function assertSessionCookie(cookie: ReturnType<typeof sessionCookie>, options: { maxAge?: number | null } = {}) {
  assert.ok(cookie, 'session_token cookie is present');
  if (options.maxAge === null) {
    assert.ok(!cookie.attributes.some(attribute => /^max-age=/i.test(attribute)), 'session_token cookie has no Max-Age');
  } else if (options.maxAge !== undefined) {
    assert.ok(cookie.attributes.some(attribute => attribute.toLowerCase() === `max-age=${options.maxAge}`), 'session_token cookie Max-Age');
  }
  assert.ok(cookie.attributes.some(attribute => /^httponly$/i.test(attribute)), 'session_token cookie is HttpOnly');
  assert.ok(cookie.attributes.some(attribute => /^samesite=lax$/i.test(attribute)), 'session_token cookie is SameSite=Lax');
}

function assertExpiresIn(expiresAt: Date, duration: number) {
  assert.ok(Math.abs(expiresAt.getTime() - (Date.now() + duration)) <= 60_000, `session expires in about ${duration / day} days`);
}

test('sessions last 400 days, renew with use, and stay in step with the browser cookie', { skip: !database }, async () => {
  const name = `postset_sessions_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(database!, { max: 1 });
  const url = new URL(database!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const { db, close } = connect(url.href, 5);
  try {
    await migrate(db, { migrationsFolder: 'packages/database/migrations' });
    const vault = await createVault(randomToken());
    await validateVault(db, vault);
    const config = loadConfig({ APP_URL: origin, AUTH_SECRET: randomToken(), DATABASE_URL: url.href }, 'node');
    const app = makeApp(db, config, vault);
    let client = 0;
    async function call(path: string, body?: unknown, cookie?: string, method?: string) {
      const headers = new Headers({ 'x-postset-client-ip': `192.0.2.${++client % 250 + 1}` });
      const requestMethod = method ?? (body === undefined ? 'GET' : 'POST');
      if (requestMethod !== 'GET' && requestMethod !== 'HEAD') headers.set('origin', origin);
      if (body !== undefined) headers.set('content-type', 'application/json');
      if (cookie) headers.set('cookie', cookie);
      return app.request(new Request(origin + path, { method: requestMethod, headers,
        body: body === undefined ? undefined : JSON.stringify(body) }));
    }
    const sessionRows = (userId: string) => db.select().from(sessions).where(eq(sessions.userId, userId));
    async function signUp(email: string) {
      const response = await call('/api/auth/sign-up/email', { email, password, name: 'Fixture Person' });
      assert.equal(response.status, 200);
      const { user } = await response.json() as { user: { id: string; email: string } };
      const [row] = await sessionRows(user.id);
      assert.ok(row, 'sign-up creates a session row');
      return { response, user, row, cookie: cookieOf(response) };
    }

    // a. Sign-up and sign-in both issue a 400-day session cookie and row.
    const a = await signUp('a@session.fixture.invalid');
    assertSessionCookie(sessionCookie(a.response), { maxAge });
    assertExpiresIn(a.row.expiresAt, lifetime);
    const aSignIn = await call('/api/auth/sign-in/email', { email: a.user.email, password });
    assert.equal(aSignIn.status, 200);
    assertSessionCookie(sessionCookie(aSignIn), { maxAge });
    const aSignInRows = (await sessionRows(a.user.id)).filter(row => row.id !== a.row.id);
    assert.equal(aSignInRows.length, 1);
    assertExpiresIn(aSignInRows[0].expiresAt, lifetime);

    // b. A freshly issued session is not renewed or re-sent.
    const aSignInCookie = cookieOf(aSignIn);
    const bBefore = aSignInRows[0].expiresAt.getTime();
    const bMe = await call('/api/v1/me', undefined, aSignInCookie);
    assert.equal(bMe.status, 200);
    assert.ok(bMe.headers.getSetCookie().length === 0, 'no Set-Cookie on a freshly issued session');
    assert.ok((await sessionRows(a.user.id)).find(row => row.id === aSignInRows[0].id)!.expiresAt.getTime() === bBefore,
      'expiresAt unchanged on a freshly issued session');

    // c. An existing short session is extended to 400 days and the browser gets the same cookie again.
    const c = await signUp('c@session.fixture.invalid');
    const cOriginal = sessionCookie(c.response);
    assert.ok(cOriginal, 'sign-up issued a session_token cookie');
    await db.update(sessions).set({ expiresAt: new Date(Date.now() + 3 * day) }).where(eq(sessions.id, c.row.id));
    const cMe = await call('/api/v1/me', undefined, c.cookie);
    assert.equal(cMe.status, 200);
    const cRenewed = sessionCookie(cMe);
    assertSessionCookie(cRenewed, { maxAge });
    assert.ok(cRenewed!.value === cOriginal.value, 'renewed cookie keeps the same value');
    assertExpiresIn((await sessionRows(c.user.id))[0].expiresAt, lifetime);
    assert.equal((await call('/api/v1/me', undefined, c.cookie)).status, 200);

    // d. Use after more than a day renews; use within a day does not.
    const d = await signUp('d@session.fixture.invalid');
    await db.update(sessions).set({ expiresAt: new Date(Date.now() + 398 * day) }).where(eq(sessions.id, d.row.id));
    const dRenew = await call('/api/v1/me', undefined, d.cookie);
    assert.equal(dRenew.status, 200);
    assertSessionCookie(sessionCookie(dRenew), { maxAge });
    assertExpiresIn((await sessionRows(d.user.id))[0].expiresAt, lifetime);
    await db.update(sessions).set({ expiresAt: new Date(Date.now() + 399.5 * day) }).where(eq(sessions.id, d.row.id));
    const dStored = (await sessionRows(d.user.id))[0].expiresAt.getTime();
    const dFresh = await call('/api/v1/me', undefined, d.cookie);
    assert.equal(dFresh.status, 200);
    assert.ok(sessionCookie(dFresh) === undefined, 'no renewed session_token cookie within a day');
    assert.ok((await sessionRows(d.user.id))[0].expiresAt.getTime() === dStored, 'expiresAt unchanged within a day');

    // e. An expired row is rejected without handing back a usable cookie.
    const e = await signUp('e@session.fixture.invalid');
    await db.update(sessions).set({ expiresAt: new Date(Date.now() - 60_000) }).where(eq(sessions.id, e.row.id));
    const eMe = await call('/api/v1/me', undefined, e.cookie);
    assert.equal(eMe.status, 401);
    assert.ok(!eMe.headers.getSetCookie().some(raw => isSessionToken(raw) && parseSetCookie(raw).value !== ''),
      'no non-empty session_token cookie for an expired session');

    // f. Signing out clears the cookie and the old cookie stops working.
    const f = await signUp('f@session.fixture.invalid');
    const fSignOut = await call('/api/auth/sign-out', {}, f.cookie);
    assert.equal(fSignOut.status, 200);
    assert.ok(fSignOut.headers.getSetCookie().some(raw => {
      if (!isSessionToken(raw)) return false;
      const cookie = parseSetCookie(raw);
      return cookie.value === '' && cookie.attributes.some(attribute => /^max-age=0$/i.test(attribute));
    }), 'sign-out clears the session_token cookie');
    assert.equal((await call('/api/v1/me', undefined, f.cookie)).status, 401);

    // g. Revoking the other session cuts off its cookie immediately; the current one keeps working.
    const g = await signUp('g@session.fixture.invalid');
    const gSecond = await call('/api/auth/sign-in/email', { email: g.user.email, password });
    assert.equal(gSecond.status, 200);
    const gSecondCookie = cookieOf(gSecond);
    const gListResponse = await call('/api/v1/sessions', undefined, g.cookie);
    assert.equal(gListResponse.status, 200);
    const { sessions: gList } = await gListResponse.json() as { sessions: { id: string; current: boolean }[] };
    assert.equal(gList.length, 2);
    const gCurrent = gList.find(item => item.current);
    const gOther = gList.find(item => !item.current);
    assert.ok(gCurrent && gOther, 'both sessions are listed');
    const gRevoke = await call(`/api/v1/sessions/${gOther!.id}/revoke`, undefined, g.cookie, 'POST');
    assert.equal(gRevoke.status, 204);
    assert.equal((await call('/api/v1/me', undefined, gSecondCookie)).status, 401);
    assert.equal((await call('/api/v1/me', undefined, g.cookie)).status, 200);

    // h. A session that is not remembered has no cookie Max-Age, lasts a day, and never refreshes.
    const h = await signUp('h@session.fixture.invalid');
    const hIds = new Set((await sessionRows(h.user.id)).map(row => row.id));
    const hSignIn = await call('/api/auth/sign-in/email', { email: h.user.email, password, rememberMe: false });
    assert.equal(hSignIn.status, 200);
    assertSessionCookie(sessionCookie(hSignIn), { maxAge: null });
    const hAdded = (await sessionRows(h.user.id)).filter(row => !hIds.has(row.id));
    assert.equal(hAdded.length, 1);
    assertExpiresIn(hAdded[0].expiresAt, day);
    const hExpires = hAdded[0].expiresAt.getTime();
    const hMe = await call('/api/v1/me', undefined, cookieOf(hSignIn));
    assert.equal(hMe.status, 200);
    assert.ok(!hMe.headers.getSetCookie().some(isSessionToken), 'no session_token Set-Cookie for rememberMe false');
    assert.ok((await sessionRows(h.user.id)).find(row => row.id === hAdded[0].id)!.expiresAt.getTime() === hExpires,
      'expiresAt unchanged for rememberMe false');

    // i. A realtime handshake does not consume the renewal; the next API request does.
    const i = await signUp('i@session.fixture.invalid');
    const [org] = await db.insert(organizations).values({
      name: 'Realtime', slug: `realtime-${crypto.randomUUID().slice(0, 12)}`, createdBy: i.user.id,
    }).returning();
    await db.insert(organizationMemberships).values({ userId: i.user.id, organizationId: org.id, role: 'admin' });
    await db.update(sessions).set({ expiresAt: new Date(Date.now() + 3 * day) }).where(eq(sessions.id, i.row.id));
    const iDue = (await sessionRows(i.user.id))[0].expiresAt.getTime();
    const subscription = await subscribe(db, config, vault, new Headers({
      origin, upgrade: 'websocket', cookie: i.cookie,
    }));
    assert.ok(subscription, 'realtime subscription is created');
    assert.deepEqual([subscription!.userId, subscription!.sessionId, subscription!.organizationId], [i.user.id, i.row.id, org.id]);
    assert.ok((await sessionRows(i.user.id))[0].expiresAt.getTime() === iDue, 'subscribe does not change expiresAt');
    const iMe = await call('/api/v1/me', undefined, i.cookie);
    assert.equal(iMe.status, 200);
    assertSessionCookie(sessionCookie(iMe), { maxAge });
    assertExpiresIn((await sessionRows(i.user.id))[0].expiresAt, lifetime);

    // j. Deleting an account with a session due for renewal ends with the clearing cookie.
    const j = await signUp('j@session.fixture.invalid');
    await db.update(sessions).set({ expiresAt: new Date(Date.now() + 3 * day) }).where(eq(sessions.id, j.row.id));
    const jDelete = await call('/api/v1/me/delete', { email: j.user.email }, j.cookie);
    assert.equal(jDelete.status, 204);
    const jTokenCookies = jDelete.headers.getSetCookie().filter(isSessionToken);
    assert.ok(jTokenCookies.length >= 2, 'renewal and clearing cookies are both present');
    const jLast = parseSetCookie(jTokenCookies[jTokenCookies.length - 1]);
    assert.ok(jLast.value === '' && jLast.attributes.some(attribute => /^max-age=0$/i.test(attribute)),
      'the last session_token cookie clears the session');
  } finally {
    await close();
    await admin.unsafe(`drop database "${name}"`);
    await admin.end();
  }
});
