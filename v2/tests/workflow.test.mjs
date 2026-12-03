import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createStore } from '../backend/store.mjs';
import { createWorkflow } from '../backend/workflow.mjs';
import { createApp } from '../server.mjs';

const session = {email: 'teacher@example.com', accessToken: 'server-only-token'};
const live = {batch: 'IELTS', type: 'live', title: 'Speaking', source: 'zoom', start: '2030-06-01T20:00', minutes: '60'};
const resources = {batch: 'IELTS', type: 'resources', title: 'Reading', files: [{name: 'practice.pdf', size: 12, mime: 'application/pdf'}]};
async function fixture(t) {
  const store = await createStore(':memory:');
  t.after(() => store.close());
  await store.saveBatch('', 'IELTS', 'student@example.com');
  const calls = {meetings: 0, drafts: 0, sessions: 0, currentMessage: 'a1'};
  const zoom = {status: async () => ({connected: true}), past: async () => null, frame: async id => id === 'file-1' ? Buffer.from('jpeg') : null, meeting: async () => {
    calls.meetings++; return {id: '12345678901', password: 'secret', join_url: 'https://example.zoom.us/j/12345678901'};
  }};
  const gmail = {
    draft: async (token, payload) => {
      calls.drafts++; assert.equal(token, session.accessToken); assert.equal(payload.owner, session.email);
      assert.deepEqual(payload.recipients, ['student@example.com']);
      // Recipients load the banner from a public address; nothing is embedded for Gmail to turn into a private link.
      assert.match(payload.html, /src="https:\/\/class\.example\.com\/v2\/assets\/\w+\.jpg"/);
      assert.doesNotMatch(payload.html, /cid:/); assert.equal(payload.bannerBytes, undefined);
      return {id: 'draft1', messageId: calls.currentMessage};
    },
    beginAttachmentUpload: async () => { calls.sessions++; return {uploadUrl: 'https://gmail.googleapis.com/upload/session-secret'}; },
    getMessageId: async () => calls.currentMessage,
  };
  const deps = {store, zoom, gmail, origin: 'https://class.example.com'};
  return {...deps, workflow: createWorkflow(deps), calls};
}

test('live preview has no side effects; repeated confirmation creates one meeting, draft and history record', async t => {
  const {workflow, store, calls} = await fixture(t), id = randomUUID();
  assert.equal((await workflow.preview(live)).copy, null);
  assert.equal(calls.meetings, 0); assert.equal(calls.drafts, 0);
  const result = await workflow.prepareDraft(id, live, session);
  assert.equal(result.draftUrl, 'https://mail.google.com/mail/?authuser=teacher%40example.com#drafts?compose=a1');
  assert.equal(result.zoom, true); assert.doesNotMatch(JSON.stringify(result), /server-only-token/);
  assert.deepEqual(await workflow.prepareDraft(id, live, session), result);
  assert.equal(calls.drafts, 1); assert.equal(calls.meetings, 1);
  assert.equal((await store.classes('IELTS')).length, 1);
  assert.equal((await store.pageBatches())[0].upcoming[0].id, id);
  await assert.rejects(workflow.prepareDraft(id, {...live, title: 'Changed'}, session), /form changed/i);
});

test('draft status reports each real step while a draft is being made', async t => {
  const {workflow, zoom, gmail} = await fixture(t), id = randomUUID(), seen = [];
  assert.equal(await workflow.status(id), 'waiting');
  const meeting = zoom.meeting, draft = gmail.draft;
  zoom.meeting = async (...a) => { seen.push(await workflow.status(id)); return meeting(...a); };
  gmail.draft = async (...a) => { seen.push(await workflow.status(id)); return draft(...a); };
  await workflow.prepareDraft(id, live, session);
  assert.deepEqual(seen, ['zoom', 'gmail']);
  assert.equal(await workflow.status(id), 'done');
  await assert.rejects(workflow.status('not-a-uuid'), /Invalid draft request/);
});

test('retry after a definite Gmail refusal reuses the known meeting', async t => {
  const {workflow, gmail, calls} = await fixture(t), id = randomUUID(), ok = gmail.draft;
  gmail.draft = async () => { throw Object.assign(new Error('Gmail refused the draft'), {notCreated: true}); };
  await assert.rejects(workflow.prepareDraft(id, live, session), /Gmail refused/);
  gmail.draft = ok;
  await workflow.prepareDraft(id, live, session);
  assert.equal(calls.meetings, 1); assert.equal(calls.drafts, 1);
});

test('a lost provider reply is never replayed, including after the workflow restarts', async t => {
  for (const service of ['zoom', 'gmail']) {
    const deps = await fixture(t), id = randomUUID(); let attempts = 0;
    deps[service][service === 'zoom' ? 'meeting' : 'draft'] = async () => { attempts++; throw new Error('timeout'); };
    // Both failures are flagged so the page offers a fresh draft instead of a retry that cannot work.
    const unsure = e => e.uncertain === true && /didn.t confirm/i.test(e.message) && e.draftsUrl === 'https://mail.google.com/mail/?authuser=teacher%40example.com#drafts';
    await assert.rejects(deps.workflow.prepareDraft(id, live, session), unsure);
    await assert.rejects(createWorkflow(deps).prepareDraft(id, live, session), unsure);
    assert.equal(attempts, 1); assert.deepEqual(await deps.store.classes('IELTS'), []);
  }
});

test('attachment updates require Google confirmation, reuse the draft, and never persist upload access', async t => {
  const {workflow, store, calls} = await fixture(t), id = randomUUID();
  const result = await workflow.prepareDraft(id, resources, session);
  assert.equal(result.attachment.bannerUrl, undefined); // no banner to embed
  assert.doesNotMatch(JSON.stringify(await store.getOperation(id)), /session-secret|server-only-token/);
  await assert.rejects(workflow.finishDraft(id, 'forged', session), /not confirmed/);
  assert.equal((await store.classes('IELTS')).length, 0);
  await workflow.prepareDraft(id, resources, session);
  calls.currentMessage = 'a2';
  const final = await workflow.finishDraft(id, 'a2', session);
  assert.match(final.draftUrl, /compose=a2$/);
  assert.deepEqual(await workflow.finishDraft(id, 'a2', session), final);
  assert.equal((await workflow.prepareDraft(id, resources, session)).attachment, undefined);
  assert.equal(calls.drafts, 1); assert.equal(calls.sessions, 2); assert.equal((await store.classes('IELTS')).length, 1);
});

test('reject file bytes or paths and oversized selections before creating a draft', async t => {
  const {workflow, calls} = await fixture(t);
  for (const bad of [{path: 'local/private'}, {base64: 'test'}, {size: 19 * 1024 * 1024}]) {
    await assert.rejects(workflow.prepareDraft(randomUUID(), {...resources, files: [{...resources.files[0], ...bad}]}, session), /files|attachments/i);
  }
  assert.equal(calls.drafts, 0);
});

test('HTTP boundary isolates V2, protects RPCs and serves only public banners to guests', async t => {
  const deps = await fixture(t);
  const auth = {session: req => req.headers.cookie === 'fixture=owner' ? {email: session.email} : null, accessToken: async () => session.accessToken,
    login: (_req, res) => { res.writeHead(303, {Location: 'https://accounts.google.com/'}); res.end(); }};
  const app = await createApp({...deps, auth});
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => app.close(resolve)));
  const base = 'http://127.0.0.1:' + app.address().port;
  const get = path => fetch(base + path, {redirect: 'manual'});
  const post = (path, args, headers = {}) => fetch(base + path, {method: 'POST', redirect: 'manual', headers: {'Content-Type': 'application/json', origin: deps.origin, cookie: 'fixture=owner', ...headers}, body: JSON.stringify(args)});
  assert.equal((await get('/')).status, 404);
  assert.equal((await get('/v2')).headers.get('location'), '/v2/');
  const login = await get('/v2/'), page = await login.text();
  assert.match(page, /method="post" action="\/v2\/auth\/login"/);
  assert.match(page, /rel="icon" href="\/v2\/favicon\.svg"/);
  // Safari sends "Origin: null" on a page's POSTs under no-referrer, and the Origin check would refuse them.
  for (const cookie of ['', 'fixture=owner']) {
    assert.equal((await fetch(base + '/v2/', {headers: {cookie}})).headers.get('referrer-policy'), 'same-origin');
  }
  const icon = await get('/v2/favicon.svg'); // public, so the sign-in page shows it too
  assert.equal(icon.status, 200); assert.equal(icon.headers.get('content-type'), 'image/svg+xml');
  assert.equal((await post('/v2/auth/login', [])).status, 303);
  const banner = await get('/v2/assets/live.jpg'); assert.equal(banner.status, 200); assert.equal(banner.headers.get('content-type'), 'image/jpeg');
  assert.equal((await post('/v2/api/pageData', [], {cookie: ''})).status, 401);
  assert.equal((await post('/v2/api/saveBatch', ['', 'Other', 'a@example.com'], {origin: 'https://other.example'})).status, 403);
  assert.equal((await post('/v2/api/pageData', ['surprise'])).status, 400);
  assert.equal((await post('/v2/api/pageData', [], {'Content-Type':'text/plain'})).status, 415);
  assert.equal((await post('/v2/api/send', [])).status, 404);
  assert.equal((await post('/v2/api/uploadResource', [])).status, 404);
  const batches = await post('/v2/api/pageData', []);
  assert.equal(batches.status, 200); assert.equal((await batches.json()).batches[0].name, 'IELTS');
  const draft = await post('/v2/api/prepareDraft', [randomUUID(), live]);
  assert.equal(draft.status, 200); assert.equal((await draft.json()).count, 1);
  const saved = await (await post('/v2/api/saveTemplate', ['live', 'Writing', '20:00', '90'])).json();
  assert.deepEqual(saved.map(({id, ...t}) => t), [{kind: 'live', title: 'Writing', time: '20:00', minutes: 90}]);
  assert.equal((await post('/v2/api/saveTemplate', ['live', 'Writing', '20:00', '9e1'])).status, 400);
  assert.deepEqual((await (await post('/v2/api/pageData', [])).json()).templates, saved);
  assert.deepEqual(await (await post('/v2/api/deleteTemplate', [String(saved[0].id)])).json(), []);
  const thumb = await fetch(base + '/v2/thumb/file-1.jpg', {headers: {cookie: 'fixture=owner'}});
  assert.equal(thumb.headers.get('content-type'), 'image/jpeg'); assert.equal(await thumb.text(), 'jpeg');
  assert.equal((await fetch(base + '/v2/thumb/file-2.jpg', {headers: {cookie: 'fixture=owner'}})).status, 404);
  assert.equal((await get('/v2/thumb/file-1.jpg')).status, 401);
  // Uptime checks need no session and learn nothing private.
  const health = await get('/v2/health');
  assert.equal(health.status, 200); assert.deepEqual(await health.json(), {ok: true});
  assert.equal(health.headers.get('strict-transport-security'), 'max-age=31536000');
});

test('when Google has ended the grant, a draft request answers 401 so the page asks for sign-in', async t => {
  const deps = await fixture(t);
  const ended = Object.assign(new Error('Google ended V2’s access to Gmail. Sign in again.'), {status: 401});
  const app = await createApp({...deps, auth: {session: () => ({email: session.email}), accessToken: async () => { throw ended; }}});
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => app.close(resolve)));
  const res = await fetch('http://127.0.0.1:' + app.address().port + '/v2/api/prepareDraft', {method: 'POST',
    headers: {'Content-Type': 'application/json', origin: deps.origin}, body: JSON.stringify([randomUUID(), live])});
  assert.equal(res.status, 401); assert.match((await res.json()).error, /Sign in again/);
  assert.equal(deps.calls.drafts, 0); assert.equal(deps.calls.meetings, 0);
});

test('HSTS is sent only when V2 runs on HTTPS', async t => {
  const app = await createApp({...await fixture(t), origin: 'http://localhost:3000', auth: {session: () => null}});
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => app.close(resolve)));
  const res = await fetch('http://127.0.0.1:' + app.address().port + '/v2/health');
  assert.equal(res.status, 200); assert.equal(res.headers.get('strict-transport-security'), null);
});

// ---- one email for several batches ----
async function several(t) {
  const deps = await fixture(t);
  await deps.store.saveBatch('', 'Evening', 'Student@example.com, evening@example.com');
  await deps.store.saveBatch('', 'Weekend', 'weekend@example.com');
  const seen = [];
  deps.gmail.draft = async (token, payload) => { seen.push(payload.recipients); return {id: 'draft1', messageId: 'a1'}; };
  return {...deps, seen};
}

test('several batches: one meeting and one draft for all students, each address once', async t => {
  const {workflow, store, calls, seen} = await several(t), id = randomUUID();
  const form = {...live, also: ['Evening', 'weekend', 'Evening']}; // repeats and other letter case are ignored
  assert.equal((await workflow.preview(form)).count, 3);
  await workflow.prepareDraft(id, form, session);
  assert.equal(calls.meetings, 1);
  assert.deepEqual(seen, [['student@example.com', 'evening@example.com', 'weekend@example.com']]); // Student@ = student@
  // The class is in every batch's history, with that batch's own student count.
  for (const [name, students] of [['IELTS', '1'], ['Evening', '2'], ['Weekend', '1']]) {
    const rows = await store.classes(name);
    assert.equal(rows.length, 1, name); assert.equal(rows[0].Students, students, name); assert.equal(rows[0].Type, 'live');
  }
  assert.equal(new Set(await Promise.all(['IELTS', 'Evening', 'Weekend'].map(async n => (await store.classes(n))[0].ID))).size, 3);
  assert.equal((await store.classes('IELTS'))[0].ID, id);
});

test('several batches: unknown or too many batches are refused before Zoom or Gmail is touched', async t => {
  const {workflow, calls} = await several(t);
  await assert.rejects(workflow.prepareDraft(randomUUID(), {...live, also: ['Nope']}, session), /batch "Nope" no longer exists/);
  await assert.rejects(workflow.prepareDraft(randomUUID(), {...live, also: Array.from({length: 10}, (_, i) => 'B' + i)}, session), /up to 10 batches/);
  await assert.rejects(workflow.prepareDraft(randomUUID(), {...live, also: 'Evening'}, session), /up to 10 batches/);
  await assert.rejects(workflow.prepareDraft(randomUUID(), {...live, also: [{}]}, session), /up to 10 batches/);
  assert.equal(calls.meetings, 0); assert.equal(calls.drafts, 0);
});

test('several batches: the 499 BCC limit counts all of them together', async t => {
  const {workflow, store} = await several(t);
  await store.saveBatch('', 'Big A', Array.from({length: 300}, (_, i) => `a${i}@example.com`).join(','));
  await store.saveBatch('', 'Big B', Array.from({length: 300}, (_, i) => `b${i}@example.com`).join(','));
  await assert.rejects(workflow.prepareDraft(randomUUID(), {...live, batch: 'Big A', also: ['Big B']}, session), /499/);
});

test('with no batch picked the preview still shows the email, with nobody to send it to; a draft still needs a batch', async t => {
  const {workflow, calls} = await fixture(t);
  for (const form of [{...live, batch: ''}, {batch: '', type: 'message', title: 'Class Time Changed [Rimons IELTS]', message: 'Moves to [day].'},
    {batch: '', type: 'noclass', from: '2030-06-01', back: '2030-06-03', reason: 'Holiday'}]) {
    const p = await workflow.preview(form);
    assert.equal(p.count, 0, form.type); assert.equal(p.copy, null, form.type);
    assert.match(p.html, /<table/, form.type); assert.match(p.subject, /\[Rimons IELTS\]$/, form.type);
  }
  await assert.rejects(workflow.prepareDraft(randomUUID(), {...live, batch: ''}, session), /Pick a batch first/);
  assert.equal(calls.meetings, 0); assert.equal(calls.drafts, 0);
});
