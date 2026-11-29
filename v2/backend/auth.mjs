import { createHash, randomBytes } from 'node:crypto';

const CALLBACK = '/v2/auth/callback';
const GMAIL_COMPOSE = 'https://www.googleapis.com/auth/gmail.compose';
const SCOPES = ['openid', 'email', GMAIL_COMPOSE];
const FLOW_SECONDS = 600;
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

// Timers erase idle entries; reads also check the deadline if the event loop was delayed.
function expiringStore(limit) {
  const entries = new Map();
  function drop(id) {
    const entry = entries.get(id);
    if (entry) clearTimeout(entry.timer);
    entries.delete(id);
  }
  return {
    add(value, expiresAt) {
      if (entries.size >= limit) drop(entries.keys().next().value);
      const id = randomId();
      const timer = setTimeout(() => entries.delete(id), expiresAt - Date.now()).unref();
      entries.set(id, { value, expiresAt, timer });
      return id;
    },
    get(id) {
      const entry = entries.get(id);
      if (entry && entry.expiresAt > Date.now()) return entry.value;
      drop(id);
      return null;
    },
    drop,
  };
}

function readCookie(req, name) {
  const cookies = (req.headers.cookie ?? '').split(';').map(s => s.trim())
    .filter(s => s.startsWith(name + '='));
  return cookies.length === 1 ? cookies[0].slice(name.length + 1) : null;
}

function reply(res, status, { cookies, location } = {}) {
  res.statusCode = status;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (cookies) res.setHeader('Set-Cookie', cookies);
  if (location) res.setHeader('Location', location);
  if (status >= 400) res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(status >= 400 ? FAILED_PAGE : undefined);
}

const FAILED_PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign-in did not finish · Class mail</title>
<body style="margin:0;min-height:100dvh;display:grid;place-items:center;padding:24px;box-sizing:border-box;background:#F4F6FB;color:#0A1226;font:16px/1.5 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif">
<main style="width:100%;max-width:400px;padding:32px 28px;border-radius:20px;background:#fff;box-shadow:0 1px 2px rgba(10,18,38,.06),0 8px 24px -8px rgba(10,18,38,.12)">
<h1 style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.25">Sign-in did not finish</h1>
<p style="margin:0 0 24px;color:#3B4660">Google took too long to answer, or this sign-in link was already used. Nothing was changed. Please try again.</p>
<a href="/v2/" style="display:block;box-sizing:border-box;width:100%;padding:14px;border-radius:12px;background:#2563EB;color:#fff;text-align:center;text-decoration:none;font-size:17px;font-weight:600">Try again</a>
</main></body></html>`;

export function createAuth({ origin, clientId, clientSecret, ownerEmail, fetchImpl = fetch }) {
  const app = appUrl(origin);
  if (![clientId, clientSecret, ownerEmail].every(v => typeof v === 'string' && v && v === v.trim())
      || !/^[^\s@]+@[^\s@]+$/.test(ownerEmail) || typeof fetchImpl !== 'function') {
    throw new Error('Invalid authentication configuration.');
  }
  const secure = app.protocol === 'https:';
  const prefix = secure ? '__Host-v2-' : 'v2-';
  const flowName = prefix + 'oauth';
  const flows = expiringStore(512);
  const sessionName = prefix + 'session';
  const sessions = expiringStore(64);
  const redirectUri = app.origin + CALLBACK;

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

  function login(req, res) {
    if (!sameOriginPost(req, res)) return;
    flows.drop(readCookie(req, flowName));
    const state = randomId();
    const verifier = randomId();
    const binding = flows.add({ state, verifier }, Date.now() + FLOW_SECONDS * 1000);
    const google = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    google.search = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
      scope: SCOPES.join(' '), access_type: 'online', state, code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    }).toString();
    reply(res, 303, { location: google.href, cookies: [cookie(flowName, binding, FLOW_SECONDS)] });
  }

  async function googleJson(url, options) {
    const response = await fetchImpl(url, { ...options, redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout(25_000) }); // Slow mobile networks have needed more than 10 s.
    if (!response.ok) throw new Error('Google ' + new URL(url).pathname + ' answered ' + response.status);
    return response.json();
  }

  async function verifyGrant(code, verifier) {
    const issuedBy = Date.now(); // Measure conservatively from before the exchange.
    const token = await googleJson('https://oauth2.googleapis.com/token', {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier,
        redirect_uri: redirectUri, client_id: clientId, client_secret: clientSecret }),
    });
    if (typeof token.access_token !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/.test(token.access_token)
        || token.token_type?.toLowerCase() !== 'bearer'
        || !Number.isSafeInteger(token.expires_in) || token.expires_in <= 0) {
      throw new Error('Unexpected token response shape.');
    }
    // OAuth permits an omitted scope when it matches the request. Google can
    // spell the OIDC email scope as its equivalent userinfo.email URI.
    if (token.scope !== undefined) {
      const scopes = new Set(token.scope.split(' ').map(s =>
        s === 'https://www.googleapis.com/auth/userinfo.email' ? 'email' : s));
      if (scopes.size !== SCOPES.length || !SCOPES.every(s => scopes.has(s))) {
        throw new Error('Granted scopes differ: ' + [...scopes].join(' '));
      }
    }
    const identity = await googleJson('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: `Bearer ${token.access_token}` },
    });
    if (identity.email_verified !== true) throw new Error('Google account email is not verified.');
    if (identity.email !== ownerEmail) throw new Error('Signed-in Gmail is not OWNER_EMAIL.');
    return { accessToken: token.access_token, expiresAt: issuedBy + Math.min(3600, token.expires_in) * 1000 };
  }

  async function callback(req, res) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return reply(res, 405);
    }
    const [path] = req.url.split('?');
    if (req.headers.host !== app.host || path !== CALLBACK) { console.error('Sign-in failed: host', req.headers.host, 'is not', app.host); return reply(res, 403); }
    const query = new URL(req.url, app.origin).searchParams;
    const binding = readCookie(req, flowName);
    const flow = flows.get(binding);
    if (!flow || flow.used || query.getAll('state').length !== 1 || flow.state !== query.get('state')) {
      console.error('Sign-in failed:', !binding ? 'no sign-in cookie came back' : !flow ? 'sign-in flow unknown or expired' : 'state mismatch or reused');
      return reply(res, 403);
    }
    flow.used = true; // Claim synchronously, before either network call.
    const clearFlow = cookie(flowName, '', 0);
    try {
      const codes = query.getAll('code');
      if (query.has('error') || codes.length !== 1 || !codes[0]) throw new Error('Google returned ' + (query.get('error') || 'no code'));
      const { accessToken, expiresAt } = await verifyGrant(codes[0], flow.verifier);
      // A new login, logout or expiry may have cancelled this flow in flight.
      if (!flows.get(binding)) return reply(res, 403);
      const remaining = Math.floor((expiresAt - Date.now()) / 1000);
      if (remaining < 1) throw new Error('Authentication failed.');
      sessions.drop(readCookie(req, sessionName));
      const id = sessions.add({ email: ownerEmail, accessToken }, expiresAt);
      reply(res, 303, { location: app.origin + '/v2/', cookies: [clearFlow, cookie(sessionName, id, remaining)] });
    } catch (err) {
      console.error('Sign-in failed:', err.message); // ponytail: temporary until Phase 0 logging
      reply(res, 403, { cookies: flows.get(binding) ? [clearFlow] : undefined });
    } finally {
      flows.drop(binding);
    }
  }

  // Server-side lookup only. Never serialize this object on a status/GET route.
  function session(req) {
    if (req.headers.host !== app.host) return null;
    const current = sessions.get(readCookie(req, sessionName));
    return current ? { ...current } : null;
  }

  function logout(req, res) {
    if (!sameOriginPost(req, res)) return;
    sessions.drop(readCookie(req, sessionName));
    flows.drop(readCookie(req, flowName));
    reply(res, 204, { cookies: [cookie(sessionName, '', 0), cookie(flowName, '', 0)] });
  }

  return { login, callback, session, logout };
}
