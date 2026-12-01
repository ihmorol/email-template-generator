import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import test, { after } from 'node:test';
import { createAuth } from '../backend/auth.mjs';
import { createStore } from '../backend/store.mjs';

// Every test database is closed at the end: the native SQLite driver can crash at exit with open ones.
const opened = [];
const openStore = async () => { const s = await createStore(':memory:'); opened.push(s); return s; };
after(() => opened.forEach(s => s.close()));

const origin = 'https://app.example';
const ownerEmail = 'owner@example.com';
const clientId = 'test-client';
const clientSecret = 'test-private-client-secret';
const accessToken = 'test-private-access-token';
const refreshToken = 'test-private-refresh-token';
const tokenKey = Buffer.alloc(32, 7).toString('base64');
const callbackPath = '/v2/auth/callback';
const draftScope = 'https://www.googleapis.com/auth/gmail.compose';
const tokenUrl = 'https://oauth2.googleapis.com/token';
const userinfoUrl = 'https://openidconnect.googleapis.com/v1/userinfo';

// Exercise Node's HTTP objects on an in-memory stream, without opening a socket.
function request(method, url, headers = {}) {
  const req = new IncomingMessage(new PassThrough());
  Object.assign(req, { method, url, headers: { host: 'app.example', ...headers } });
  return req;
}

async function handle(handler, req) {
  const res = new ServerResponse(req);
  res.assignSocket(req.socket);
  const chunks = [];
  req.socket.on('data', chunk => chunks.push(chunk));
  await handler(req, res);
  assert.equal(res.writableEnded, true);
  return { status: res.statusCode, location: res.getHeader('location'),
    cookies: [res.getHeader('set-cookie') ?? []].flat(), wire: Buffer.concat(chunks).toString() };
}

const pair = cookie => cookie.split(';')[0];
const cookieValue = cookie => pair(cookie).split('=')[1];

async function fixture({ token, identity, fetchImpl, store, ...overrides } = {}) {
  store ??= await openStore();
  const calls = [];
  const auth = createAuth({ origin, clientId, clientSecret, ownerEmail, tokenKey, store, ...overrides,
    fetchImpl: fetchImpl ?? (async (url, options) => {
      calls.push({ url, options });
      if (url === tokenUrl) return Response.json(token ?? { access_token: accessToken, refresh_token: refreshToken,
        token_type: 'Bearer', expires_in: 3600, scope: `openid https://www.googleapis.com/auth/userinfo.email ${draftScope}` });
      if (url === userinfoUrl) return Response.json(identity ?? { email: ownerEmail, email_verified: true });
      throw new Error('Unexpected Google endpoint');
    }) });
  return { auth, calls, store };
}

async function start(auth, cookie = '') {
  const res = await handle(auth.login, request('POST', '/v2/auth/login', { origin, cookie }));
  assert.equal(res.status, 303);
  const url = new URL(res.location);
  return { res, url, state: url.searchParams.get('state'), cookie: pair(res.cookies[0]) };
}

test('login sends the browser to Google with only the requested scopes and a browser-bound S256 challenge', async () => {
  const { auth, calls } = await fixture();
  const { res, url, state, cookie } = await start(auth);
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  const q = url.searchParams;
  assert.equal(q.get('client_id'), clientId);
  assert.equal(q.get('redirect_uri'), origin + callbackPath);
  assert.equal(q.get('response_type'), 'code');
  assert.deepEqual(q.get('scope').split(' ').sort(), ['openid', 'email', draftScope].sort());
  assert.equal(q.get('access_type'), 'offline'); // a refresh token, so sign-in lasts months
  assert.equal(q.get('prompt'), 'consent'); // Google sends a refresh token only on consent
  assert.equal(q.get('code_challenge_method'), 'S256');
  assert.match(q.get('code_challenge'), /^[\w-]{43}$/);
  assert.match(state, /^[\w-]{43,}$/);
  for (const secret of [clientSecret, cookieValue(cookie), ownerEmail]) assert.ok(!res.location.includes(secret));
  assert.match(res.cookies[0], /^__Host-/);
  for (const attr of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/']) assert.ok(res.cookies[0].split('; ').includes(attr));
  assert.match(res.wire, /cache-control: no-store/i);
  assert.match(res.wire, /referrer-policy: no-referrer/i);
  assert.deepEqual(calls, []);
});

const finish = (auth, flow, cookie = flow.cookie, query = new URLSearchParams({ state: flow.state, code: 'test-private-code' })) =>
  handle(auth.callback, request('GET', `${callbackPath}?${query}`, { cookie }));

async function signIn(auth, prior = '') {
  const flow = await start(auth, prior);
  const res = await finish(auth, flow, [flow.cookie, prior].filter(Boolean).join('; '));
  assert.equal(res.status, 303);
  const live = res.cookies.filter(c => cookieValue(c));
  assert.equal(live.length, 1);
  return { flow, res, cookie: pair(live[0]) };
}

test('verified exact owner gets an opaque expiring session after server-side PKCE exchange', async () => {
  const { auth, calls } = await fixture();
  const { res, flow, cookie } = await signIn(auth);
  assert.equal(new URL(res.location, origin).href, origin + '/v2/');
  assert.equal(calls.length, 2);
  const [exchange, userinfo] = calls;
  assert.equal(exchange.url, tokenUrl);
  assert.equal(exchange.options.method, 'POST');
  assert.equal(exchange.options.redirect, 'error');
  const body = new URLSearchParams(exchange.options.body);
  assert.equal(body.get('grant_type'), 'authorization_code');
  assert.equal(body.get('code'), 'test-private-code');
  assert.equal(body.get('client_id'), clientId);
  assert.equal(body.get('client_secret'), clientSecret);
  assert.equal(body.get('redirect_uri'), origin + callbackPath);
  const verifier = body.get('code_verifier');
  assert.match(verifier, /^[A-Za-z0-9._~-]{43,128}$/);
  assert.equal(createHash('sha256').update(verifier).digest('base64url'), flow.url.searchParams.get('code_challenge'));
  assert.equal(userinfo.url, userinfoUrl);
  assert.equal(new Headers(userinfo.options.headers).get('authorization'), `Bearer ${accessToken}`);
  assert.equal(userinfo.options.redirect, 'error');
  for (const secret of [ownerEmail, accessToken, refreshToken, clientSecret, verifier, 'test-private-code']) {
    assert.ok(!res.wire.includes(secret) && !flow.res.wire.includes(secret));
  }
  const sessionCookie = res.cookies.find(c => pair(c) === cookie);
  assert.match(sessionCookie, /^__Host-/);
  for (const attr of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/']) assert.ok(sessionCookie.split('; ').includes(attr));
  assert.ok(res.cookies.some(c => c.startsWith(flow.cookie.split('=')[0] + '=;') && c.includes('Max-Age=0')));
  assert.deepEqual(await auth.session(request('GET', '/v2/', { cookie })), { email: ownerEmail });
  assert.equal(await auth.accessToken(ownerEmail), accessToken);
  assert.equal(calls.length, 2); // the sign-in token is reused, not refreshed
  assert.equal(await auth.session(request('GET', '/v2/')), null);
});

const signOut = (auth, cookie, headers = {}) => handle(auth.logout,
  request('POST', '/v2/auth/logout', { origin, cookie, ...headers }));

test('logout requires a same-origin POST, invalidates the session, and cancels pending login', async () => {
  const { auth, calls } = await fixture();
  const { cookie } = await signIn(auth);
  const pending = await start(auth, cookie);
  const both = cookie + '; ' + pending.cookie;
  const lookup = () => auth.session(request('GET', '/v2/', { cookie }));
  assert.equal((await signOut(auth, both, { origin: 'https://other.example' })).status, 403);
  assert.equal((await handle(auth.logout, request('GET', '/v2/auth/logout', { origin, cookie: both }))).status, 405);
  assert.deepEqual(await lookup(), { email: ownerEmail });
  const res = await signOut(auth, both);
  assert.equal(res.status, 204);
  assert.equal(res.cookies.length, 2);
  assert.ok(res.cookies.every(c => c.includes('Max-Age=0')));
  assert.equal(await lookup(), null);
  assert.equal((await finish(auth, pending)).status, 403);
  assert.equal(calls.length, 2);
});

test('login rejects GET, missing or foreign POST Origin, and a noncanonical Host', async () => {
  const { auth } = await fixture();
  for (const [method, headers, status] of [
    ['GET', { origin }, 405], ['POST', {}, 403], ['POST', { origin: 'null' }, 403],
    ['POST', { origin: 'https://sibling.example', 'x-forwarded-host': 'app.example' }, 403],
    ['POST', { origin, host: 'other.example', 'x-forwarded-host': 'app.example' }, 403],
  ]) {
    const res = await handle(auth.login, request(method, '/v2/auth/login', headers));
    assert.equal(res.status, status);
    assert.equal(res.location, undefined);
    assert.deepEqual(res.cookies, []);
  }
});

test('callback needs the matching browser cookie and one-time state before contacting Google', async () => {
  const { auth, calls } = await fixture();
  const first = await start(auth);
  const second = await start(auth);
  for (const [cookie, query] of [
    ['', `state=${first.state}&code=c`], [second.cookie, `state=${first.state}&code=c`],
    [first.cookie, 'code=c'], [first.cookie, `state=${first.state}&state=other&code=c`],
    [first.cookie + '; ' + second.cookie, `state=${first.state}&code=c`],
  ]) {
    const res = await finish(auth, first, cookie, query);
    assert.equal(res.status, 403);
    assert.deepEqual(res.cookies, []); // A spurious callback cannot clear a real flow.
  }
  assert.deepEqual(calls, []);
  const parallel = await Promise.all([finish(auth, first), finish(auth, first)]);
  assert.deepEqual(parallel.map(r => r.status).sort(), [303, 403]);
  assert.equal((await finish(auth, first)).status, 403);
  assert.equal(calls.length, 2);
});

test('a new flow supersedes the old flow; Google cancellation and ambiguous codes consume the state', async () => {
  const { auth, calls } = await fixture();
  const first = await start(auth);
  const next = await start(auth, first.cookie);
  assert.equal((await finish(auth, first)).status, 403);
  for (const query of ['error=private_provider_message', 'code=c&code=d', 'code=']) {
    const flow = query.startsWith('error') ? next : await start(auth);
    const res = await finish(auth, flow, flow.cookie, `state=${flow.state}&${query}`);
    assert.equal(res.status, 403);
    assert.ok(!res.wire.includes('private_provider_message'));
    assert.equal((await finish(auth, flow)).status, 403);
  }
  assert.deepEqual(calls, []);
});

function assertDenied(res) {
  assert.equal(res.status, 403);
  assert.equal(res.location, undefined);
  assert.ok(res.cookies.every(c => !cookieValue(c)));
  assert.match(res.wire, /Sign-in did not finish[\s\S]*href="\/v2\/"/); // A way back, not a dead end.
}

test('userinfo must assert boolean verification and the exact configured email', async () => {
  for (const identity of [
    { email: 'someone@example.com', email_verified: true }, { email: ownerEmail.toUpperCase(), email_verified: true },
    { email: ownerEmail, email_verified: false }, { email: ownerEmail, email_verified: 'true' }, { email: ownerEmail },
  ]) {
    const { auth, calls } = await fixture({ identity });
    const res = await finish(auth, await start(auth));
    assertDenied(res);
    assert.ok(!res.wire.includes(identity.email));
    assert.equal(calls.length, 2);
  }
});

test('malformed, insufficient, and overly broad grants never reach userinfo', async () => {
  for (const invalid of [{ access_token: '' }, { token_type: 'MAC' }, { expires_in: 0 }, { expires_in: '3600' },
    { scope: 'openid email' }, { scope: `openid email ${draftScope} https://mail.google.com/` }]) {
    const { auth, calls } = await fixture({ token: { access_token: accessToken, token_type: 'Bearer', expires_in: 3600, ...invalid } });
    assertDenied(await finish(auth, await start(auth)));
    assert.equal(calls.length, 1);
  }
});

test('upstream failures give a generic, non-cacheable response and cannot be replayed', async () => {
  for (const failedUrl of [tokenUrl, userinfoUrl]) {
    for (const fail of [() => new Response('private provider detail', { status: 401 }),
      () => new Response('private provider detail'), () => { throw new Error('private provider detail'); }]) {
      const { auth } = await fixture({ fetchImpl: async url => url === failedUrl ? fail() :
        Response.json({ access_token: accessToken, token_type: 'Bearer', expires_in: 3600 }) });
      const flow = await start(auth);
      const res = await finish(auth, flow);
      assertDenied(res);
      assert.match(res.wire, /cache-control: no-store/i);
      assert.ok(!res.wire.includes('private provider detail'));
      assert.equal((await finish(auth, flow)).status, 403);
    }
  }
});

test('session rotates on reauthentication and is bound to this server and host', async () => {
  const { auth } = await fixture();
  const first = await signIn(auth);
  const next = await signIn(auth, first.cookie);
  assert.notEqual(first.cookie, next.cookie);
  const lookup = cookie => auth.session(request('GET', '/v2/', { cookie }));
  assert.equal(await lookup(first.cookie), null);
  assert.equal(await lookup(next.cookie + '; ' + first.cookie), null);
  assert.equal(await auth.session(request('GET', '/v2/', { cookie: next.cookie, host: 'other.example' })), null);
  assert.equal(await (await fixture()).auth.session(request('GET', '/v2/', { cookie: next.cookie })), null);
  assert.deepEqual(await lookup(next.cookie), { email: ownerEmail });
});

test('expired OAuth state is rejected before exchange', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { auth, calls } = await fixture();
  const flow = await start(auth);
  t.mock.timers.tick(600_000);
  assertDenied(await finish(auth, flow));
  assert.deepEqual(calls, []);
});

test('only canonical HTTPS origins or local non-production HTTP origins are accepted', async () => {
  for (const bad of ['not an origin', 'null', 'http://app.example', 'https://user:secret@app.example',
    'https://app.example/v2', 'https://app.example/?', 'https://app.example/#fragment', 'http://localhost.other']) {
    await assert.rejects(fixture({ origin: bad }), /^Error: Invalid authentication configuration\.$/);
  }
  await assert.rejects(fixture({ ownerEmail: '' }), /Invalid authentication configuration/);
  for (const bad of [undefined, '', 'short', Buffer.alloc(31).toString('base64'), 'z'.repeat(64)]) {
    await assert.rejects(fixture({ tokenKey: bad }), /TOKEN_KEY/);
  }
  assert.ok((await fixture({ tokenKey: 'ab'.repeat(32) })).auth); // 64 hex characters also work
  const initial = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'development';
    const local = 'http://localhost:3000';
    const { auth } = await fixture({ origin: local });
    const res = await handle(auth.login, request('POST', '/v2/auth/login', { host: 'localhost:3000', origin: local }));
    assert.equal(res.status, 303);
    assert.equal(new URL(res.location).searchParams.get('redirect_uri'), local + callbackPath);
    assert.doesNotMatch(res.cookies[0], /Secure|__Host-/);
    assert.match(res.cookies[0], /HttpOnly/);
    process.env.NODE_ENV = 'production';
    await assert.rejects(fixture({ origin: local }), /Invalid authentication configuration/);
  } finally {
    if (initial === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = initial;
  }
});

// ---- Stored sign-in: lasts months, survives restarts (ADR 0001) ----

const DAY = 86_400_000;
const refreshed = { access_token: 'test-private-access-2', token_type: 'Bearer', expires_in: 3600, scope: `openid email ${draftScope}` };
// Google's token endpoint: the first call is the sign-in code exchange, later calls are refreshes.
function google(onRefresh) {
  const calls = [];
  return { calls, fetchImpl: async (url, options) => {
    calls.push({ url, body: new URLSearchParams(options.body ?? '') });
    if (url === userinfoUrl) return Response.json({ email: ownerEmail, email_verified: true });
    if (calls.filter(c => c.url === tokenUrl).length === 1) return Response.json({ access_token: accessToken, refresh_token: refreshToken,
      token_type: 'Bearer', expires_in: 3600, scope: `openid email ${draftScope}` });
    return onRefresh();
  } };
}

test('the refresh token is stored only encrypted, and sessions only as hashes', async () => {
  const { auth, store } = await fixture();
  const { cookie } = await signIn(auth);
  const grant = await store.grant(ownerEmail);
  assert.equal(grant.email, ownerEmail);
  assert.ok(!grant.sealed.includes(refreshToken) && !Buffer.from(grant.sealed, 'base64url').includes(refreshToken));
  const value = cookieValue(cookie);
  assert.equal(await store.session(value), null);
  assert.ok(await store.session(createHash('sha256').update(value).digest('hex')));
});

test('a session survives a server restart and is renewed, then ends after 180 idle days', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const store = await openStore();
  const { cookie } = await signIn((await fixture({ store })).auth);
  const restarted = (await fixture({ store })).auth; // same database, new process
  const lookup = () => restarted.session(request('GET', '/v2/', { cookie }));
  t.mock.timers.tick(179 * DAY);
  assert.deepEqual(await lookup(), { email: ownerEmail }); // used: idle clock starts again
  t.mock.timers.tick(179 * DAY);
  assert.deepEqual(await lookup(), { email: ownerEmail });
  t.mock.timers.tick(181 * DAY);
  assert.equal(await lookup(), null);
});

test('a session renewed after a day gets a fresh 400-day cookie', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { auth } = await fixture();
  const { res, cookie } = await signIn(auth);
  assert.match(res.cookies.find(c => pair(c) === cookie), /Max-Age=34560000/);
  t.mock.timers.tick(2 * DAY);
  const req = request('GET', '/v2/', { cookie });
  const out = new ServerResponse(req);
  assert.deepEqual(await auth.session(req, out), { email: ownerEmail });
  assert.match(String(out.getHeader('set-cookie')), new RegExp('^' + pair(cookie) + '; Max-Age=34560000'));
});

test('an expired access token is refreshed once for concurrent requests, with the stored refresh token', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const g = google(() => Response.json(refreshed));
  const store = await openStore();
  await signIn((await fixture({ store, fetchImpl: g.fetchImpl })).auth);
  const auth = (await fixture({ store, fetchImpl: g.fetchImpl })).auth; // restart: nothing cached in memory
  const [a, b] = await Promise.all([auth.accessToken(ownerEmail), auth.accessToken(ownerEmail)]);
  assert.equal(a, 'test-private-access-2'); assert.equal(b, a);
  const refreshes = g.calls.filter(c => c.body.get('grant_type') === 'refresh_token');
  assert.equal(refreshes.length, 1);
  assert.equal(refreshes[0].body.get('refresh_token'), refreshToken);
  assert.equal(refreshes[0].body.get('client_secret'), clientSecret);
  t.mock.timers.tick(54 * 60_000); // still more than 5 minutes left: cached
  await auth.accessToken(ownerEmail);
  t.mock.timers.tick(2 * 60_000); // under 5 minutes left: refresh early
  await auth.accessToken(ownerEmail);
  assert.equal(g.calls.filter(c => c.body.get('grant_type') === 'refresh_token').length, 2);
});

test('when Google ends the grant, every session ends and the page is told to sign in again', async () => {
  const g = google(() => Response.json({ error: 'invalid_grant' }, { status: 400 }));
  const store = await openStore();
  const { cookie } = await signIn((await fixture({ store, fetchImpl: g.fetchImpl })).auth);
  const auth = (await fixture({ store, fetchImpl: g.fetchImpl })).auth;
  await assert.rejects(auth.accessToken(ownerEmail), e => e.status === 401 && /Sign in again/.test(e.message));
  assert.equal(await store.grant(ownerEmail), null);
  assert.equal(await auth.session(request('GET', '/v2/', { cookie })), null);
});

test('a network failure during refresh keeps the grant and the session', async () => {
  const g = google(() => { throw new Error('private network detail'); });
  const store = await openStore();
  const { cookie } = await signIn((await fixture({ store, fetchImpl: g.fetchImpl })).auth);
  const auth = (await fixture({ store, fetchImpl: g.fetchImpl })).auth;
  await assert.rejects(auth.accessToken(ownerEmail), e => e.status !== 401 && !/private network detail/.test(e.message));
  assert.ok(await store.grant(ownerEmail));
  assert.deepEqual(await auth.session(request('GET', '/v2/', { cookie })), { email: ownerEmail });
});

test('Google rotating the refresh token replaces the stored one', async () => {
  const g = google(() => Response.json({ ...refreshed, refresh_token: 'test-private-rotated' }));
  const store = await openStore();
  await signIn((await fixture({ store, fetchImpl: g.fetchImpl })).auth);
  const before = (await store.grant(ownerEmail)).sealed;
  await (await fixture({ store, fetchImpl: g.fetchImpl })).auth.accessToken(ownerEmail);
  assert.notEqual((await store.grant(ownerEmail)).sealed, before);
  await (await fixture({ store, fetchImpl: g.fetchImpl })).auth.accessToken(ownerEmail);
  assert.equal(g.calls.at(-1).body.get('refresh_token'), 'test-private-rotated');
});

test('a sign-in without a refresh token is refused and stores nothing', async () => {
  const { auth, store } = await fixture({ token: { access_token: accessToken, token_type: 'Bearer', expires_in: 3600 } });
  assertDenied(await finish(auth, await start(auth)));
  assert.equal(await store.grant(ownerEmail), null);
});

test('a changed TOKEN_KEY drops the unreadable grant and asks for sign-in instead of crashing', async () => {
  const store = await openStore();
  const { cookie } = await signIn((await fixture({ store })).auth);
  const auth = (await fixture({ store, tokenKey: Buffer.alloc(32, 9).toString("base64") })).auth;
  assert.equal(await auth.session(request('GET', '/v2/', { cookie })), null);
  assert.equal(await store.grant(ownerEmail), null);
  await assert.rejects(auth.accessToken(ownerEmail), e => e.status === 401);
});

test('signing out removes the stored session', async () => {
  const { auth, store } = await fixture();
  const { cookie } = await signIn(auth);
  await signOut(auth, cookie);
  assert.equal(await store.session(createHash('sha256').update(cookieValue(cookie)).digest('hex')), null);
  assert.ok(await store.grant(ownerEmail)); // this device only; the grant stays for other devices
});

// ---- several allowed accounts (OWNER_EMAIL is a comma-separated list) ----

test('each allowed account signs in to its own session and Gmail grant', async () => {
  const second = 'teacher2@example.com';
  let who = ownerEmail;
  const store = await openStore();
  const tokensFor = {};
  const { auth } = await fixture({ store, ownerEmail: `${ownerEmail}, ${second}`, fetchImpl: async (url, options) => {
    if (url === userinfoUrl) return Response.json({ email: who, email_verified: true });
    const body = new URLSearchParams(options.body);
    if (body.get('grant_type') === 'refresh_token') return Response.json({ ...refreshed, access_token: 'refreshed-for-' + tokensFor[body.get('refresh_token')] });
    tokensFor['refresh-' + who] = who;
    return Response.json({ access_token: 'access-' + who.split('@')[0], refresh_token: 'refresh-' + who, token_type: 'Bearer', expires_in: 3600, scope: `openid email ${draftScope}` });
  } });
  const a = await signIn(auth);
  who = second;
  const b = await signIn(auth);
  assert.deepEqual(await auth.session(request('GET', '/v2/', { cookie: a.cookie })), { email: ownerEmail });
  assert.deepEqual(await auth.session(request('GET', '/v2/', { cookie: b.cookie })), { email: second });
  assert.equal(await auth.accessToken(ownerEmail), 'access-owner');
  assert.equal(await auth.accessToken(second), 'access-teacher2');
  assert.deepEqual((await store.grants()).map(g => g.email), [ownerEmail, second].sort());
  // A restart with one account removed from OWNER_EMAIL drops only that account.
  const after = (await fixture({ store, ownerEmail: second })).auth;
  assert.equal(await after.session(request('GET', '/v2/', { cookie: a.cookie })), null);
  assert.deepEqual(await after.session(request('GET', '/v2/', { cookie: b.cookie })), { email: second });
  assert.deepEqual((await store.grants()).map(g => g.email), [second]);
  await assert.rejects(after.accessToken(ownerEmail), e => e.status === 401);
});

test('OWNER_EMAIL entries must each be an address', async () => {
  for (const bad of [',', 'a@example.com,,b@example.com', 'a@example.com, not-an-address']) {
    await assert.rejects(fixture({ ownerEmail: bad }), /Invalid authentication configuration/);
  }
});

test('a refused sign-in says why: an account not added, or the Gmail box left unticked', async () => {
  const other = await fixture({ identity: { email: 'stranger@example.com', email_verified: true } });
  const res = await finish(other.auth, await start(other.auth));
  assertDenied(res);
  assert.match(res.wire, /This Google account cannot use Class mail/);
  assert.ok(!res.wire.includes(ownerEmail) && !res.wire.includes('stranger@example.com'));
  const unticked = await fixture({ token: { access_token: accessToken, refresh_token: refreshToken, token_type: 'Bearer', expires_in: 3600, scope: 'openid https://www.googleapis.com/auth/userinfo.email' } });
  const res2 = await finish(unticked.auth, await start(unticked.auth));
  assertDenied(res2);
  assert.match(res2.wire, /tick the box <b>Manage drafts and send emails<\/b>/);
  assert.equal(await unticked.store.grant(ownerEmail), null);
});

test('a refused sign-in offers a fresh sign-in in one click, and the Gmail page names the box to tick', async () => {
  const unticked = await fixture({ token: { access_token: accessToken, refresh_token: refreshToken, token_type: 'Bearer', expires_in: 3600, scope: 'openid email' } });
  const res = await finish(unticked.auth, await start(unticked.auth));
  assert.match(res.wire, /<form method="post" action="\/v2\/auth\/login"[\s\S]*Sign in with Google/);
  assert.match(res.wire, /Manage drafts and send emails/);
});

test('going back to Google after signing in and allowing again lands in Class mail, not on an error', async () => {
  const { auth } = await fixture();
  const flow = await start(auth);
  const done = await finish(auth, flow);
  const session = done.cookies.map(pair).find(c => c.startsWith('__Host-v2-session=') && cookieValue(c));
  // The same Google answer again, with the flow cookie gone but the new session cookie present.
  const again = await handle(auth.callback, request('GET', `${callbackPath}?state=${flow.state}&code=test-private-code`, { cookie: session }));
  assert.equal(again.status, 303); assert.equal(again.location, origin + '/v2/');
  // Without a session it is still refused, with a way to start again.
  const stranger = await handle(auth.callback, request('GET', `${callbackPath}?state=${flow.state}&code=c`));
  assert.equal(stranger.status, 403); assert.match(stranger.wire, /action="\/v2\/auth\/login"/);
});

test('the failure page lets its sign-in form send this site as Origin, and never the page address', async () => {
  const { auth } = await fixture();
  const res = await finish(auth, await start(auth), '', new URLSearchParams({ state: 'x', code: 'test-private-code' }));
  assert.equal(res.status, 403);
  assert.match(res.wire, /referrer-policy: strict-origin\r\n/i); // not no-referrer (Origin: null), not the full URL
});
