import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createAuth } from '../backend/auth.mjs';

const origin = 'https://app.example';
const ownerEmail = 'owner@example.com';
const clientId = 'test-client';
const clientSecret = 'test-private-client-secret';
const accessToken = 'test-private-access-token';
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

function fixture({ token, identity, fetchImpl, ...overrides } = {}) {
  const calls = [];
  const auth = createAuth({ origin, clientId, clientSecret, ownerEmail, ...overrides,
    fetchImpl: fetchImpl ?? (async (url, options) => {
      calls.push({ url, options });
      if (url === tokenUrl) return Response.json(token ?? { access_token: accessToken,
        token_type: 'Bearer', expires_in: 3600, scope: `openid https://www.googleapis.com/auth/userinfo.email ${draftScope}` });
      if (url === userinfoUrl) return Response.json(identity ?? { email: ownerEmail, email_verified: true });
      throw new Error('Unexpected Google endpoint');
    }) });
  return { auth, calls };
}

async function start(auth, cookie = '') {
  const res = await handle(auth.login, request('POST', '/v2/auth/login', { origin, cookie }));
  assert.equal(res.status, 303);
  const url = new URL(res.location);
  return { res, url, state: url.searchParams.get('state'), cookie: pair(res.cookies[0]) };
}

test('login sends the browser to Google with only the requested scopes and a browser-bound S256 challenge', async () => {
  const { auth, calls } = fixture();
  const { res, url, state, cookie } = await start(auth);
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  const q = url.searchParams;
  assert.equal(q.get('client_id'), clientId);
  assert.equal(q.get('redirect_uri'), origin + callbackPath);
  assert.equal(q.get('response_type'), 'code');
  assert.deepEqual(q.get('scope').split(' ').sort(), ['openid', 'email', draftScope].sort());
  assert.notEqual(q.get('access_type'), 'offline');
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
  const { auth, calls } = fixture();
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
  for (const secret of [ownerEmail, accessToken, clientSecret, verifier, 'test-private-code']) {
    assert.ok(!res.wire.includes(secret) && !flow.res.wire.includes(secret));
  }
  const sessionCookie = res.cookies.find(c => pair(c) === cookie);
  assert.match(sessionCookie, /^__Host-/);
  for (const attr of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/']) assert.ok(sessionCookie.split('; ').includes(attr));
  assert.ok(res.cookies.some(c => c.startsWith(flow.cookie.split('=')[0] + '=;') && c.includes('Max-Age=0')));
  assert.deepEqual(auth.session(request('GET', '/v2/', { cookie })), { email: ownerEmail, accessToken });
  assert.equal(auth.session(request('GET', '/v2/')), null);
});

const signOut = (auth, cookie, headers = {}) => handle(auth.logout,
  request('POST', '/v2/auth/logout', { origin, cookie, ...headers }));

test('logout requires a same-origin POST, invalidates the session, and cancels pending login', async () => {
  const { auth, calls } = fixture();
  const { cookie } = await signIn(auth);
  const pending = await start(auth, cookie);
  const both = cookie + '; ' + pending.cookie;
  const lookup = () => auth.session(request('GET', '/v2/', { cookie }));
  assert.equal((await signOut(auth, both, { origin: 'https://other.example' })).status, 403);
  assert.equal((await handle(auth.logout, request('GET', '/v2/auth/logout', { origin, cookie: both }))).status, 405);
  assert.deepEqual(lookup(), { email: ownerEmail, accessToken });
  const res = await signOut(auth, both);
  assert.equal(res.status, 204);
  assert.equal(res.cookies.length, 2);
  assert.ok(res.cookies.every(c => c.includes('Max-Age=0')));
  assert.equal(lookup(), null);
  assert.equal((await finish(auth, pending)).status, 403);
  assert.equal(calls.length, 2);
});

test('login rejects GET, missing or foreign POST Origin, and a noncanonical Host', async () => {
  const { auth } = fixture();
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
  const { auth, calls } = fixture();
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
  const { auth, calls } = fixture();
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
    const { auth, calls } = fixture({ identity });
    const res = await finish(auth, await start(auth));
    assertDenied(res);
    assert.ok(!res.wire.includes(identity.email));
    assert.equal(calls.length, 2);
  }
});

test('malformed, insufficient, and overly broad grants never reach userinfo', async () => {
  for (const invalid of [{ access_token: '' }, { token_type: 'MAC' }, { expires_in: 0 }, { expires_in: '3600' },
    { scope: 'openid email' }, { scope: `openid email ${draftScope} https://mail.google.com/` }]) {
    const { auth, calls } = fixture({ token: { access_token: accessToken, token_type: 'Bearer', expires_in: 3600, ...invalid } });
    assertDenied(await finish(auth, await start(auth)));
    assert.equal(calls.length, 1);
  }
});

test('upstream failures give a generic, non-cacheable response and cannot be replayed', async () => {
  for (const failedUrl of [tokenUrl, userinfoUrl]) {
    for (const fail of [() => new Response('private provider detail', { status: 401 }),
      () => new Response('private provider detail'), () => { throw new Error('private provider detail'); }]) {
      const { auth } = fixture({ fetchImpl: async url => url === failedUrl ? fail() :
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

test('session rotates on reauthentication and expires independently of the cookie', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { auth } = fixture({ token: { access_token: accessToken, token_type: 'Bearer', expires_in: 20,
    refresh_token: 'test-private-refresh', id_token: 'test-private-id' } });
  const first = await signIn(auth);
  const next = await signIn(auth, first.cookie);
  assert.notEqual(first.cookie, next.cookie);
  const lookup = cookie => auth.session(request('GET', '/v2/', { cookie }));
  assert.equal(lookup(first.cookie), null);
  assert.equal(lookup(next.cookie + '; ' + first.cookie), null);
  assert.equal(auth.session(request('GET', '/v2/', { cookie: next.cookie, host: 'other.example' })), null);
  assert.equal(fixture().auth.session(request('GET', '/v2/', { cookie: next.cookie })), null);
  t.mock.timers.tick(19_999);
  assert.deepEqual(lookup(next.cookie), { email: ownerEmail, accessToken });
  t.mock.timers.tick(1);
  assert.equal(lookup(next.cookie), null);
});

test('expired OAuth state is rejected before exchange', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { auth, calls } = fixture();
  const flow = await start(auth);
  t.mock.timers.tick(600_000);
  assertDenied(await finish(auth, flow));
  assert.deepEqual(calls, []);
});

test('only canonical HTTPS origins or local non-production HTTP origins are accepted', async () => {
  for (const bad of ['not an origin', 'null', 'http://app.example', 'https://user:secret@app.example',
    'https://app.example/v2', 'https://app.example/?', 'https://app.example/#fragment', 'http://localhost.other']) {
    assert.throws(() => fixture({ origin: bad }), /^Error: Invalid authentication configuration\.$/);
  }
  assert.throws(() => fixture({ ownerEmail: '' }), /Invalid authentication configuration/);
  const initial = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'development';
    const local = 'http://localhost:3000';
    const { auth } = fixture({ origin: local });
    const res = await handle(auth.login, request('POST', '/v2/auth/login', { host: 'localhost:3000', origin: local }));
    assert.equal(res.status, 303);
    assert.equal(new URL(res.location).searchParams.get('redirect_uri'), local + callbackPath);
    assert.doesNotMatch(res.cookies[0], /Secure|__Host-/);
    assert.match(res.cookies[0], /HttpOnly/);
    process.env.NODE_ENV = 'production';
    assert.throws(() => fixture({ origin: local }), /Invalid authentication configuration/);
  } finally {
    if (initial === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = initial;
  }
});
