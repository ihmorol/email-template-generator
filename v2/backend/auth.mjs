import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const CALLBACK = '/v2/auth/callback';
const GMAIL_COMPOSE = 'https://www.googleapis.com/auth/gmail.compose';
const SCOPES = ['openid', 'email', GMAIL_COMPOSE];
const FLOW_SECONDS = 600;
const DAY = 86_400_000;
const SESSION_SECONDS = 400 * 86_400; // the longest cookie browsers keep
const IDLE_DAYS = 180;
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const hash = value => createHash('sha256').update(value).digest('hex');
const ended = () => Object.assign(new Error('Google ended V2’s access to Gmail. Sign in again.'), { status: 401 });

// TOKEN_KEY: 32 random bytes as base64 (openssl rand -base64 32) or 64 hex characters.
function readKey(value) {
  const key = typeof value !== 'string' ? null
    : /^[0-9a-f]{64}$/i.test(value) ? Buffer.from(value, 'hex')
    : /^[A-Za-z0-9+/]{43}=$/.test(value) ? Buffer.from(value, 'base64') : null;
  if (key?.length !== 32) throw new Error('Set TOKEN_KEY to 32 random bytes, such as the output of: openssl rand -base64 32');
  return key;
}
const randomId = () => randomBytes(32).toString('base64url');

function appUrl(origin) {
  const url = typeof origin === 'string' && URL.canParse(origin) && new URL(origin);
  if (url && (origin === url.origin || origin === url.origin + '/')) {
    if (url.protocol === 'https:') return url;
    if (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
        && process.env.NODE_ENV !== 'production') return url;
  }
  throw new Error('Invalid authentication configuration.');
}

function readCookie(req, name) {
  const cookies = (req.headers.cookie ?? '').split(';').map(s => s.trim())
    .filter(s => s.startsWith(name + '='));
  return cookies.length === 1 ? cookies[0].slice(name.length + 1) : null;
}

function reply(res, status, { cookies, location, page = FAILED_PAGE } = {}) {
  res.statusCode = status;
  res.setHeader('Cache-Control', 'no-store');
  // A failure page holds a sign-in form: with no-referrer the browser would send "Origin: null" and the form
  // would be refused. strict-origin sends only this site's origin, never the page address with Google's code.
  res.setHeader('Referrer-Policy', status >= 400 ? 'strict-origin' : 'no-referrer');
  if (cookies) res.setHeader('Set-Cookie', cookies);
  if (location) res.setHeader('Location', location);
  if (status >= 400) res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(status >= 400 ? page : undefined);
}

// Every sign-in page is one card that reads like a Class mail email: a navy banner, then a white body.
// Inline only (the site's CSP allows inline styles and SVG, nothing else).
const MARK = '<svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="7" fill="#FFB020"/><rect x="4.5" y="8" width="23" height="16.5" rx="3.5" fill="#0A1226"/><path d="m7.5 11.5 8.5 6.5 8.5-6.5" fill="none" stroke="#FFB020" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const SIGN_IN = '<form method="post" action="/v2/auth/login"><button class="go">Sign in with Google</button></form>';
// Google's own permission row, drawn so the box to tick is recognised on sight.
const TICK = '<div class="tick"><p>On Google’s permission page, tick this box:</p><div class="row"><svg viewBox="0 0 20 20" aria-hidden="true"><rect width="20" height="20" rx="4" fill="#1A73E8"/><path d="m5.5 10.2 3 3 6-6.4" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg><b>Manage drafts and send emails</b></div><p class="small">Without it Class mail cannot make your drafts. It never sends anything itself.</p></div>';
const CSS = '*{box-sizing:border-box}html{background:#F4F6FB;color:#0A1226;font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}' +
  'body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:24px 16px}::selection{background:#FFB020;color:#0A1226}' +
  'main{width:100%;max-width:420px;border-radius:20px;background:#fff;overflow:hidden;box-shadow:0 1px 2px rgba(10,18,38,.06),0 16px 40px -16px rgba(10,18,38,.28)}' +
  '.top{padding:26px 28px 30px;color:#fff;background:radial-gradient(60% 95% at 100% 0%,rgba(37,99,235,.62),transparent 70%),radial-gradient(50% 75% at 72% 125%,rgba(20,140,170,.42),transparent 70%),radial-gradient(42% 65% at 0% 120%,rgba(255,176,32,.26),transparent 70%),#0A1226}' +
  '.brand{display:flex;align-items:center;gap:10px;font-size:15px;font-weight:600;letter-spacing:-.01em;color:#E8ECF5}.brand svg{width:30px;height:30px;flex:none}' +
  'h1{margin:22px 0 0;font-size:30px;line-height:1.15;font-weight:700;letter-spacing:-.025em;text-wrap:balance}' +
  '.body{padding:24px 28px 28px}p{margin:0;text-wrap:pretty}.lead{color:#3B4660}' +
  'form{margin:22px 0 0}.go{display:block;width:100%;min-height:52px;border:0;border-radius:12px;background:#2563EB;color:#fff;font:inherit;font-size:17px;font-weight:600;cursor:pointer;transition:background-color .15s cubic-bezier(.16,1,.3,1),transform .15s cubic-bezier(.16,1,.3,1)}' +
  '.go:hover{background:#1D4ED8}.go:active{transform:translateY(1px)}.go:focus-visible{outline:3px solid #FFB020;outline-offset:3px}' +
  '.tick{margin:22px 0 0;padding-top:20px;border-top:1px solid #E6E9F0;font-size:14px;color:#3B4660}' +
  '.row{display:flex;align-items:center;gap:12px;margin:10px 0;padding:12px 14px;border:1px solid #D6DBE6;border-radius:10px;background:#fff;color:#202124;font-size:15px}.row svg{width:20px;height:20px;flex:none}.row b{font-weight:500}' +
  '.small{font-size:14px;color:#5B6478}' +
  '.alert{display:flex;gap:10px;align-items:flex-start;padding:14px 16px;border:1px solid #FECACA;border-radius:12px;background:#FEF2F2;color:#7F1D1D}.alert svg{width:20px;height:20px;flex:none;margin-top:2px}' +
  '.foot{margin:18px 0 0;font-size:14px;color:#5B6478;text-align:center}a{color:#2563EB;text-underline-offset:3px}a:focus-visible{outline:2px solid #2563EB;outline-offset:2px;border-radius:2px}' +
  '@media (max-width:420px){.top{padding:22px 22px 26px}.body{padding:22px}h1{font-size:26px}}';
export function authPage({ title, heading, body }) {
  return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#0A1226">' +
    '<title>' + title + ' · Class mail</title><link rel="icon" href="/v2/favicon.svg" type="image/svg+xml"><style>' + CSS + '</style>' +
    '<body><main><div class="top"><div class="brand">' + MARK + 'Rimons IELTS</div><h1>' + heading + '</h1></div><div class="body">' + body + '</div></main></body></html>';
}
export const SIGN_IN_PAGE = authPage({ title: 'Sign in', heading: 'Class mail', body:
  '<p class="lead">Make class emails for your batches. Each one waits in your Gmail drafts, and you decide when to send it.</p>' + SIGN_IN + TICK +
  '<p class="foot">Use the Gmail account the class emails should come from. The old generator is at <a href="/v1/">Version 1</a>.</p>' });
const ALERT_ICON = '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="8.25" fill="none" stroke="#DC2626" stroke-width="1.6"/><path d="M10 6v4.6" stroke="#DC2626" stroke-width="1.9" stroke-linecap="round"/><circle cx="10" cy="13.7" r="1.15" fill="#DC2626"/></svg>';
// The reason stands out in the error colour; the way out is one button.
const failedPage = text => authPage({ title: 'Sign-in did not finish', heading: 'Sign-in did not finish', body:
  '<div class="alert" role="alert">' + ALERT_ICON + '<p>' + text + '</p></div>' + SIGN_IN +
  '<p class="foot"><a href="/v2/">Back to Class mail</a></p>' });
const FAILED_PAGE = failedPage('This sign-in page was already used, or Google took too long to answer. Nothing was changed. Start again here.');
// Why Google sign-in was refused, in words the person at the browser can act on.
const PAGES = {
  account: failedPage('This Google account cannot use Class mail. Sign in with one of the Gmail accounts added to it, or ask the owner to add yours.'),
  drafts: failedPage('Class mail needs permission to make Gmail drafts. Sign in again, and on Google’s permission page tick the box <b>Manage drafts and send emails</b> before you press Continue. Class mail only makes drafts; you send them yourself.'),
};
const refused = (reason, text) => Object.assign(new Error(text), { page: PAGES[reason] });
// OWNER_EMAIL: one Gmail address, or several separated by commas.
const readOwners = value => typeof value === 'string' ? value.split(',').map(s => s.trim()) : [];

export function createAuth({ origin, clientId, clientSecret, ownerEmail, tokenKey, store, fetchImpl = fetch }) {
  const app = appUrl(origin);
  const key = readKey(tokenKey);
  const owners = new Set(readOwners(ownerEmail));
  if (!store) throw new Error('Invalid authentication configuration.');
  if (![clientId, clientSecret].every(v => typeof v === 'string' && v && v === v.trim()) || !owners.size
      || [...owners].some(e => !/^[^\s@,]+@[^\s@,]+$/.test(e)) || typeof fetchImpl !== 'function') {
    throw new Error('Invalid authentication configuration.');
  }
  const secure = app.protocol === 'https:';
  const prefix = secure ? '__Host-v2-' : 'v2-';
  const flowName = prefix + 'oauth';
  // Sign-in attempts live in the database (by hash of the browser cookie), so the Google callback
  // may reach any server instance, or a restarted one.
  const flowKey = binding => binding ? hash(binding) : '';
  const sessionName = prefix + 'session';
  const redirectUri = app.origin + CALLBACK;
  const tokens = new Map(); // account -> { cached, refreshing }: access tokens, memory only
  const slot = email => tokens.get(email) ?? tokens.set(email, { cached: null, refreshing: null }).get(email);

  // AES-256-GCM; the associated data binds the ciphertext to this one purpose.
  const AAD = Buffer.from('class-mail-v2 google refresh token');
  function seal(text) {
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(AAD);
    const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
  }
  function unseal(sealed) {
    const raw = Buffer.from(sealed, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12)).setAAD(AAD).setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  }
  // A grant this key cannot open (TOKEN_KEY changed) or for an account no longer allowed is useless: drop it now.
  const ready = (async () => {
    for (const stored of await store.grants()) {
      let usable = owners.has(stored.email);
      try { if (usable) unseal(stored.sealed); } catch { usable = false; }
      if (!usable) { console.error('Sign-in: a stored Google grant cannot be used; signing that account out.'); await store.clearGrant(stored.email); }
    }
  })().catch(err => console.error('Sign-in: could not check the stored grant:', err.message));

  function cookie(name, value, seconds) {
    return `${name}=${value}; Max-Age=${seconds}; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
  }

  function sameOriginPost(req, res) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      reply(res, 405);
      return false;
    }
    if (req.headers.host !== app.host || req.headers.origin !== app.origin) {
      reply(res, 403);
      return false;
    }
    return true;
  }

  async function login(req, res) {
    if (!sameOriginPost(req, res)) return;
    await store.dropSignIn(flowKey(readCookie(req, flowName)));
    const state = randomId();
    const verifier = randomId();
    const binding = randomId();
    await store.saveSignIn(hash(binding), { state, verifier }, Date.now() + FLOW_SECONDS * 1000);
    const google = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    google.search = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
      scope: SCOPES.join(' '), access_type: 'offline', prompt: 'consent', state, code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    }).toString();
    reply(res, 303, { location: google.href, cookies: [cookie(flowName, binding, FLOW_SECONDS)] });
  }

  async function googleJson(url, { refreshing, ...options }) {
    const response = await fetchImpl(url, { ...options, redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout(25_000) }); // Slow mobile networks have needed more than 10 s.
    if (response.status === 400 && refreshing) {
      if ((await response.json().catch(() => null))?.error === 'invalid_grant') throw ended();
    }
    if (!response.ok) throw new Error('Google ' + new URL(url).pathname + ' answered ' + response.status);
    return response.json();
  }

  const validRefresh = t => typeof t === 'string' && t.length <= 4096 && /^[\x21-\x7e]+$/.test(t);
  const validAccess = t => typeof t.access_token === 'string' && /^[A-Za-z0-9._~+/-]+=*$/.test(t.access_token)
    && t.token_type?.toLowerCase() === 'bearer' && Number.isSafeInteger(t.expires_in) && t.expires_in > 0;
  const unanswered = () => new Error('Google did not answer. Check the connection and try again.');

  async function refresh(email) {
    await ready;
    const grant = owners.has(email) ? await store.grant(email) : null;
    if (!grant) throw ended();
    const issuedBy = Date.now();
    let token;
    try {
      token = await googleJson(TOKEN_URL, { method: 'POST', refreshing: true, body: new URLSearchParams({ grant_type: 'refresh_token',
        refresh_token: unseal(grant.sealed), client_id: clientId, client_secret: clientSecret }) });
    } catch (err) {
      if (err.status === 401) { await store.clearGrant(email); slot(email).cached = null; throw err; }
      console.error('Google refresh failed:', err.message); // ponytail: temporary until Phase 0 logging
      throw unanswered();
    }
    if (!validAccess(token) || (token.scope !== undefined && !token.scope.split(' ').includes(GMAIL_COMPOSE))) throw unanswered();
    if (validRefresh(token.refresh_token)) await store.saveGrant(email, seal(token.refresh_token)); // Google may rotate it
    slot(email).cached = { token: token.access_token, expiresAt: issuedBy + Math.min(3600, token.expires_in) * 1000 };
    return slot(email).cached.token;
  }

  // The account's Gmail access token with at least 5 minutes left; concurrent callers share one refresh.
  async function accessToken(email) {
    const s = slot(email);
    if (s.cached && s.cached.expiresAt - 5 * 60_000 > Date.now()) return s.cached.token;
    s.refreshing ??= refresh(email).finally(() => { s.refreshing = null; });
    return s.refreshing;
  }

  async function verifyGrant(code, verifier) {
    const issuedBy = Date.now(); // Measure conservatively from before the exchange.
    const token = await googleJson(TOKEN_URL, {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier,
        redirect_uri: redirectUri, client_id: clientId, client_secret: clientSecret }),
    });
    if (!validAccess(token)) throw new Error('Unexpected token response shape.');
    // OAuth permits an omitted scope when it matches the request. Google can
    // spell the OIDC email scope as its equivalent userinfo.email URI.
    if (token.scope !== undefined) {
      const scopes = new Set(token.scope.split(' ').map(s =>
        s === 'https://www.googleapis.com/auth/userinfo.email' ? 'email' : s));
      if (scopes.size !== SCOPES.length || !SCOPES.every(s => scopes.has(s))) {
        const text = 'Granted scopes differ: ' + [...scopes].join(' ');
        if (!scopes.has(GMAIL_COMPOSE)) throw refused('drafts', text); // the Gmail box was left unticked
        throw new Error(text);
      }
    }
    const identity = await googleJson('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: `Bearer ${token.access_token}` },
    });
    if (identity.email_verified !== true) throw new Error('Google account email is not verified.');
    if (typeof identity.email !== 'string' || !owners.has(identity.email)) throw refused('account', 'Signed-in Gmail is not in OWNER_EMAIL.');
    if (!validRefresh(token.refresh_token)) throw new Error('Google returned no refresh token.');
    return { email: identity.email, refreshToken: token.refresh_token, access: { token: token.access_token, expiresAt: issuedBy + Math.min(3600, token.expires_in) * 1000 } };
  }

  async function callback(req, res) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return reply(res, 405);
    }
    const [path] = req.url.split('?');
    if (req.headers.host !== app.host || path !== CALLBACK) { console.error('Sign-in failed: host', req.headers.host, 'is not', app.host); return reply(res, 403); }
    const query = new URL(req.url, app.origin).searchParams;
    const binding = readCookie(req, flowName), key = flowKey(binding);
    // Claimed in one database step, before either network call: a second callback finds it used.
    const flow = binding && query.getAll('state').length === 1 ? await store.claimSignIn(key, query.get('state')) : null;
    if (!flow && await session(req)) return reply(res, 303, { location: app.origin + '/v2/' });
    if (!flow) {
      console.error('Sign-in failed:', !binding ? 'no sign-in cookie came back' : 'sign-in flow unknown, expired, reused or state mismatch');
      return reply(res, 403);
    }
    await ready;
    const clearFlow = cookie(flowName, '', 0);
    try {
      const codes = query.getAll('code');
      if (query.has('error') || codes.length !== 1 || !codes[0]) throw new Error('Google returned ' + (query.get('error') || 'no code'));
      const { email, refreshToken, access } = await verifyGrant(codes[0], flow.verifier);
      // A new login, logout or expiry may have cancelled this flow in flight.
      if (!await store.signInPending(key)) return reply(res, 403);
      await store.saveGrant(email, seal(refreshToken));
      slot(email).cached = access;
      const old = readCookie(req, sessionName);
      if (old) await store.dropSession(hash(old));
      const id = randomId();
      await store.addSession(hash(id), email, Date.now());
      reply(res, 303, { location: app.origin + '/v2/', cookies: [clearFlow, cookie(sessionName, id, SESSION_SECONDS)] });
    } catch (err) {
      console.error('Sign-in failed:', err.message); // ponytail: temporary until Phase 0 logging
      reply(res, 403, { page: err.page, cookies: await store.signInPending(key).catch(() => false) ? [clearFlow] : undefined });
    } finally {
      await store.dropSignIn(key).catch(() => {});
    }
  }

  // Server-side lookup only. Pass res to renew the cookie, at most once a day.
  async function session(req, res) {
    if (req.headers.host !== app.host) return null;
    await ready;
    const id = readCookie(req, sessionName), now = Date.now();
    const row = id && await store.session(hash(id));
    if (!row || !owners.has(row.email) || !await store.grant(row.email)) return null;
    if (now - row.last_seen > IDLE_DAYS * DAY) { await store.dropSession(hash(id)); return null; }
    if (now - row.last_seen > DAY) {
      await store.touchSession(hash(id), now);
      if (res && !res.headersSent) res.setHeader('Set-Cookie', cookie(sessionName, id, SESSION_SECONDS));
    }
    return { email: row.email };
  }

  async function logout(req, res) {
    if (!sameOriginPost(req, res)) return;
    const id = readCookie(req, sessionName);
    if (id) await store.dropSession(hash(id));
    await store.dropSignIn(flowKey(readCookie(req, flowName)));
    reply(res, 204, { cookies: [cookie(sessionName, '', 0), cookie(flowName, '', 0)] });
  }

  return { login, callback, session, logout, accessToken };
}
