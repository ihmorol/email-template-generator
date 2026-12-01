import { createServer } from 'node:http';
import { readFile, readdir, realpath, lstat } from 'node:fs/promises';
import { isAbsolute, dirname, resolve, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAuth } from './backend/auth.mjs';
import { createGmail } from './backend/gmail.mjs';
import { createZoom } from './backend/zoom.mjs';
import { createStore } from './backend/store.mjs';
import { createWorkflow, bannerPath } from './backend/workflow.mjs';
import mail from './backend/mail.cjs';

const publicDir = new URL('./public/', import.meta.url);
const json = (res, status, value) => { res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'}); res.end(JSON.stringify(value ?? null)); };
const redirect = (res, to) => { res.writeHead(303, {Location: to}); res.end(); };
const loginPage = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#F4F6FB"><title>Sign in · Class mail</title><link rel="icon" href="/v2/favicon.svg" type="image/svg+xml">
<body style="margin:0;min-height:100dvh;display:grid;place-items:center;padding:24px;box-sizing:border-box;background:#F4F6FB;color:#0A1226;font:16px/1.5 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif">
<main style="width:100%;max-width:400px;padding:32px 28px;border-radius:20px;background:#fff;box-shadow:0 1px 2px rgba(10,18,38,.06),0 8px 24px -8px rgba(10,18,38,.12)">
<p style="margin:0 0 4px;color:#5B6478;font-size:14px">Rimons IELTS</p>
<h1 style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.25">Class mail</h1>
<p style="margin:0 0 24px;color:#3B4660">Make class emails for your batches. Each one waits in your Gmail drafts, and you decide when to send it.</p>
<form method="post" action="/v2/auth/login" style="margin:0"><button style="width:100%;min-height:52px;border:0;border-radius:12px;background:#2563EB;color:#fff;font:inherit;font-size:17px;font-weight:600;cursor:pointer">Sign in with Google</button></form>
<p style="margin:16px 0 0;color:#5B6478;font-size:14px">Use the Gmail account the class emails should come from. On Google’s permission page, tick <b>Manage drafts and send emails</b>, or Class mail cannot make your drafts.</p>
</main></body></html>`;

async function readArgs(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 128 * 1024) throw new Error('Request is too large. Do not upload files to this site.');
    chunks.push(chunk);
  }
  let args;
  try { args = JSON.parse(Buffer.concat(chunks).toString()); } catch { throw new Error('Invalid request.'); }
  if (!Array.isArray(args)) throw new Error('Invalid arguments.');
  return args;
}

// The request handler alone, for a serverless platform (api/v2.mjs) and for createApp below.
export async function createHandler({origin, auth, gmail, zoom, store, assetBase}) {
  const workflow = createWorkflow({origin, gmail, zoom, store, assetBase});
  // ponytail: thumbnails live in memory (about 10 KB each); a restart makes them again.
  const thumbs = new Map();
  const thumbnail = id => {
    if (!thumbs.has(id)) {
      if (thumbs.size >= 200) thumbs.delete(thumbs.keys().next().value);
      thumbs.set(id, zoom.frame(id).catch(() => null).then(bytes => { if (!bytes) thumbs.delete(id); return bytes; }));
    }
    return thumbs.get(id);
  };
  const modules = new Map((await readdir(publicDir)).filter(n => /^[\w-]+\.mjs$/.test(n)).map(n => ['/v2/' + n, new URL(n, publicDir)]));
  const routes = new Map(Object.entries({
    pageData: async () => {
      const zoomStatus = zoom.status(); // network, in parallel with the database reads
      return {batches: await store.pageBatches(), templates: await store.templates(), zoom: await zoomStatus};
    },
    saveTemplate: async (kind, title, time, minutes) => {
      await store.saveTemplate({kind, title, time, minutes: /^\d{1,3}$/.test(minutes) ? Number(minutes) : NaN});
      return store.templates();
    },
    deleteTemplate: async id => { await store.deleteTemplate(id); return store.templates(); },
    batchDetail: async name => {
      const past = (await store.classes(name)).filter(c => c.Type === 'live' && c['Meeting ID'] && !Number(c['Actual min']) && Date.parse(c.Start + ':00+06:00') + (Number(c['Planned min']) || 60) * 60000 < Date.now());
      for (const c of past.slice(-5)) {
        const stats = await zoom.past(c['Meeting ID']);
        if (stats) await store.setActual(c.ID, stats.minutes, stats.attended);
      }
      return store.batchDetail(name);
    },
    checkEmails: text => mail.checkEmails(text),
    saveBatch: (oldName, name, text) => store.saveBatch(oldName, name, text),
    deleteBatch: name => store.deleteBatch(name),
    recentRecordings: () => zoom.recordings(),
    sampleEmail: (kind, theme) => mail.sampleEmail(kind, theme),
    preview: form => workflow.preview(form),
    prepareDraft: (id, form, session) => workflow.prepareDraft(id, form, session),
    draftStatus: id => workflow.status(id),
    finishDraft: (id, messageId, session) => workflow.finishDraft(id, messageId, session),
  }));
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    if (origin.startsWith('https://')) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://gmail.googleapis.com https://www.googleapis.com; frame-src 'self' about:; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://accounts.google.com");
    try {
      const path = req.url.split('?')[0];
      if (!path.startsWith('/v2/') && path !== '/v2') return json(res, 404, {error: 'Not found.'});
      if (req.method === 'POST' && req.headers.origin !== origin) return json(res, 403, {error: 'Request must come from the V2 site.'});
      if (req.method === 'POST' && path === '/v2/auth/login') return await auth.login(req, res);
      if (req.method === 'GET' && path === '/v2/auth/callback') return await auth.callback(req, res);
      if (req.method === 'POST' && path === '/v2/auth/logout') return await auth.logout(req, res);
      if (req.method === 'GET' && path === '/v2') return redirect(res, '/v2/');
      if (req.method === 'GET' && path === '/v2/health') { const ok = await store.healthy().catch(() => false); return json(res, ok ? 200 : 503, {ok}); }
      if (req.method === 'GET' && path === '/v2/favicon.svg') {
        const svg = await readFile(new URL('favicon.svg', publicDir));
        res.writeHead(200, {'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400'}); return res.end(svg);
      }
      if (req.method === 'GET' && /^\/v2\/assets\/(live|recorded|reminder|resources|noclass|notice|test)\.jpg$/.test(path)) {
        const bytes = await readFile(bannerPath(path.slice(11, -4)));
        res.writeHead(200, {'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400'}); return res.end(bytes);
      }
      const session = await auth.session(req, res);
      if (req.method === 'GET' && path === '/v2/') {
        if (!session) res.setHeader('Referrer-Policy', 'same-origin');
        const html = session ? await readFile(new URL('index.html', publicDir)) : loginPage;
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'}); return res.end(html);
      }
      if (!session) return json(res, 401, {error: 'Your session expired. Reload V2 and sign in again.'});
      if (req.method === 'GET' && modules.has(path)) {
        const js = await readFile(modules.get(path)); res.writeHead(200, {'Content-Type': 'text/javascript; charset=utf-8'}); return res.end(js);
      }
      const thumb = req.method === 'GET' && path.match(/^\/v2\/thumb\/([\w-]{1,128})\.jpg$/);
      if (thumb) {
        const bytes = await thumbnail(thumb[1]);
        if (!bytes) return json(res, 404, {error: 'No preview for this recording.'});
        res.writeHead(200, {'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400'}); return res.end(bytes);
      }
      const name = path.slice('/v2/api/'.length), fn = routes.get(name);
      if (!path.startsWith('/v2/api/') || !fn) return json(res, 404, {error: 'Not found.'});
      if (req.method !== 'POST') return json(res, 405, {error: 'Use POST.'});
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return json(res, 415, {error: 'Use JSON; send attachments only to Gmail.'});
      const args = await readArgs(req);
      const needsSession = name === 'prepareDraft' || name === 'finishDraft';
      if (args.length !== fn.length - Number(needsSession)) return json(res, 400, {error: 'Invalid arguments.'});
      if (!['prepareDraft', 'preview'].includes(name) && args.some(a => typeof a !== 'string')) return json(res, 400, {error: 'Invalid arguments.'});
      // Only Gmail calls need Google's access token; it is refreshed here when close to expiry.
      if (needsSession) args.push({email: session.email, accessToken: await auth.accessToken(session.email)});
      return json(res, 200, await fn(...args));
    } catch (e) {
      if (res.headersSent || res.destroyed) return res.end();
      const internal = e.code || e instanceof TypeError || e instanceof RangeError || e instanceof SyntaxError;
      if (internal) console.error('Request failed:', req.url.split('?')[0], e.stack); // ponytail: temporary until Phase 0 logging
      if (e.status === 401) return json(res, 401, {error: e.message}); // Google ended the grant: sign in again
      if (e.uncertain) return json(res, 400, {error: e.message, uncertain: true, draftsUrl: e.draftsUrl});
      return json(res, internal ? 500 : 400, {error: internal ? 'The request could not be completed. Check the server configuration.' : e.message});
    }
  };
}

export async function createApp(deps) {
  return createServer({requestTimeout: 30000, headersTimeout: 15000}, await createHandler(deps));
}

// The database: Turso (TURSO_DATABASE_URL + TURSO_AUTH_TOKEN, as Vercel's Turso integration names them),
// or a local file at DATABASE_PATH on private storage outside the site.
async function openStore(e) {
  const remote = e.TURSO_DATABASE_URL || e.DATABASE_URL;
  if (remote) {
    if (!/^(?:libsql|https|wss):\/\//.test(remote) || !e.TURSO_AUTH_TOKEN) throw new Error('Set TURSO_DATABASE_URL (libsql://...) and TURSO_AUTH_TOKEN.');
    return createStore(remote, e.TURSO_AUTH_TOKEN);
  }
  if (!e.DATABASE_PATH || !isAbsolute(e.DATABASE_PATH)) throw new Error('Set TURSO_DATABASE_URL, or DATABASE_PATH to an absolute path on private persistent storage.');
  const root = await realpath(fileURLToPath(new URL('../', import.meta.url)));
  const parent = await realpath(dirname(e.DATABASE_PATH));
  const rel = relative(root, parent);
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) throw new Error('Keep the database outside the site directory.');
  const file = await lstat(e.DATABASE_PATH).catch(err => { if (err.code !== 'ENOENT') throw err; });
  if (file && !file.isFile()) throw new Error('DATABASE_PATH must be a regular file, not a link.');
  process.umask(0o077);
  return createStore(e.DATABASE_PATH);
}

// Everything the handler needs, from the environment.
export async function servicesFromEnv(e = process.env) {
  const origin = e.APP_ORIGIN;
  const store = await openStore(e);
  const auth = createAuth({origin, store, tokenKey: e.TOKEN_KEY, ownerEmail: e.OWNER_EMAIL, clientId: e.GOOGLE_CLIENT_ID, clientSecret: e.GOOGLE_CLIENT_SECRET});
  const zoom = createZoom({account: e.ZOOM_ACCOUNT_ID, id: e.ZOOM_CLIENT_ID, secret: e.ZOOM_CLIENT_SECRET, host: e.ZOOM_HOST_EMAIL});
  // Email banners must load for every recipient: this site's own address once it is public HTTPS, otherwise
  // the copies in the public GitHub repository. EMAIL_ASSET_BASE overrides both.
  const local = !/^https:/.test(origin) || /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(origin);
  const assetBase = e.EMAIL_ASSET_BASE || (local ? 'https://raw.githubusercontent.com/ihmorol/email-template-generator/main/apps-script/assets/' : origin + '/v2/assets/');
  return {origin, auth, store, zoom, assetBase, gmail: createGmail({origin})};
}

async function start() {
  const e = process.env, services = await servicesFromEnv(e);
  const app = await createApp(services);
  app.on('close', () => services.store.close());
  const port = Number(e.PORT || 3000);
  app.listen(port, e.LISTEN_HOST || '127.0.0.1', () => console.log('Class mail V2 listening on port ' + port));
  // On deploy or restart, finish in-flight requests (a draft being made) before closing the database.
  const stop = () => {
    console.log('Stopping: finishing open requests');
    app.close(); app.closeIdleConnections();
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) start().catch(e => { console.error(e.message); process.exitCode = 1; });
