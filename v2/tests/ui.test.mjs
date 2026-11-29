import test from 'node:test';
import assert from 'node:assert/strict';
import { rpc, draftRequests, fileMetadata, gmailLink, reserveGmailTab } from '../public/api.mjs';

const origin = 'https://classes.example.org';
const draftsUrl = 'https://mail.google.com/mail/?authuser=owner%40example.org#drafts';
const result = {count: 2, subject: 'Class', draftsUrl, draftUrl: draftsUrl + '?compose=abc'};
const attachment = {uploadUrl: 'mock-session', owner: 'owner@example.org', recipients: ['student@example.org'],
  subject: 'Class', text: 'Hello', html: '<p>Hello</p>', bannerUrl: '/v2/assets/resources.jpg'};

test('a lost finish acknowledgement retries only finish with the original UUID and message ID', async () => {
  const calls = [], uploads = [];
  const original = new File(['one'], 'notes.txt', {type: 'text/plain'});
  const selection = [original];
  const pending = Promise.withResolvers();
  const drafts = draftRequests({origin, rpc: async (fn, args) => {
    calls.push([fn, args]);
    if (fn === 'prepareDraft') { await pending.promise; return {...result, attachment}; }
    if (calls.length === 2) throw new Error('Lost acknowledgement');
    return {...result, draftUrl: draftsUrl + '?compose=updated'};
  }, fetch: async url => { assert.equal(String(url), origin + attachment.bannerUrl); return new Response(Uint8Array.of(255, 1)); },
  upload: async (url, mail, files) => { uploads.push(files); assert.equal(url, 'mock-session'); assert.deepEqual(mail.bannerBytes, Uint8Array.of(255, 1)); return {messageId: 'updated'}; }});
  const form = {type: 'resources', files: fileMetadata(selection)};
  const attempt = drafts.run(form, selection);
  // Even if the live array is replaced before prepare returns, upload the original handles.
  selection[0] = new File(['two'], 'notes.txt', {type: 'text/plain'});
  pending.resolve();
  await assert.rejects(attempt, /Lost acknowledgement/);
  const completed = await drafts.run(form, [original]);
  assert.equal(completed.draftUrl, draftsUrl + '?compose=updated');
  assert.equal(uploads.length, 1);
  assert.deepEqual(uploads[0], [original]);
  const id = calls[0][1][0];
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(calls, [['prepareDraft', [id, {type: 'resources', files: [{name: 'notes.txt', mime: 'text/plain', size: 3}]}]], ['finishDraft', [id, 'updated']], ['finishDraft', [id, 'updated']]]);
});

test('ambiguous prepare retries the same UUID; a completed prepare never uploads again', async () => {
  const requests = [];
  const files = [new File(['data'], 'a.bin')];
  const drafts = draftRequests({origin, rpc: async (fn, args) => {
    assert.equal(fn, 'prepareDraft'); requests.push(args);
    if (requests.length === 1) throw new Error('Disconnected');
    return result;
  }, fetch: assert.fail, upload: assert.fail});
  const form = {type: 'resources', files: fileMetadata(files)};
  await assert.rejects(drafts.run(form, files), /Disconnected/);
  assert.deepEqual(await drafts.run(form, files), result);
  assert.deepEqual(requests[1], requests[0]);
});

test('an unconfirmed draft is not retried; the next press starts a new draft', async () => {
  const ids = [];
  const drafts = draftRequests({origin, rpc: async (fn, [id]) => {
    ids.push(id);
    if (ids.length === 1) throw Object.assign(new Error('Gmail didn’t confirm this draft.'), {uncertain: true});
    return result;
  }, fetch: assert.fail, upload: assert.fail});
  const form = {type: 'live'};
  await assert.rejects(drafts.run(form, []), /didn’t confirm/);
  assert.equal(drafts.retryable, false);
  assert.deepEqual(await drafts.run(form, []), result);
  assert.notEqual(ids[1], ids[0]);
});

test('rpc errors carry the unconfirmed flag and the Gmail Drafts link', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({error: 'Gmail didn’t confirm.', uncertain: true, draftsUrl}, {status: 400}));
  await assert.rejects(rpc('prepareDraft', []), e => e.uncertain === true && e.draftsUrl === draftsUrl);
});

test('a replacement file with identical metadata or an intervening form edit starts a new request', async () => {
  const first = new File(['111'], 'notes.txt'), second = new File(['222'], 'notes.txt');
  const ids = [], filesSeen = [];
  const drafts = draftRequests({origin, rpc: async (fn, [id]) => { assert.equal(fn, 'prepareDraft'); ids.push(id); return {...result, attachment}; },
    fetch: async () => new Response(Uint8Array.of(1)), upload: async (_, __, files) => { filesSeen.push(files[0]); throw new Error('Lost upload response'); }});
  const form = {type: 'resources', title: 'Reading', files: fileMetadata([first])};
  for (const file of [first, first, second]) await assert.rejects(drafts.run(form, [file]), /Lost upload response/);
  assert.equal(ids[0], ids[1]); assert.notEqual(ids[1], ids[2]);
  assert.deepEqual(filesSeen, [first, first, second]);
  drafts.observe({...form, title: 'Math'}, [second]);
  await assert.rejects(drafts.run(form, [second]), /Lost upload response/);
  assert.notEqual(ids[2], ids[3]);
});

test('resource limits apply to the whole selection before any upload or byte read', () => {
  const max = {name: 'one', type: '', size: 18 * 1024 * 1024};
  const byte = {name: 'two', type: '', size: 1};
  assert.deepEqual(fileMetadata([max]), [{name: 'one', mime: '', size: 18874368}]);
  assert.equal(fileMetadata(Array(15).fill(byte)).length, 15);
  assert.throws(() => fileMetadata([max, byte]), /18 MB/);
  assert.throws(() => fileMetadata(Array(16).fill(byte)), /15 files/);
});

test('an untrusted banner address is rejected before network access', async () => {
  const drafts = draftRequests({origin, rpc: async () => ({...result, attachment: {...attachment, bannerUrl: '//other.example/banner.jpg'}}),
    fetch: assert.fail, upload: assert.fail});
  await assert.rejects(drafts.run({type: 'resources'}, [new File(['a'], 'a.bin')]), /banner address/);
});

test('only account-specific Gmail draft and folder links are offered', () => {
  assert.equal(gmailLink(result.draftUrl, true), result.draftUrl);
  assert.equal(gmailLink(draftsUrl, false), draftsUrl);
  for (const url of [draftsUrl, result.draftUrl.replace('https:', 'http:'), result.draftUrl.replace('.com', '.com.example.org'),
    result.draftUrl.replace('mail.google.com', 'user@mail.google.com'), result.draftUrl.replace('authuser', 'continue'),
    result.draftUrl.replace('/mail/', '/redirect'), result.draftUrl + '&x=1', 'javascript:void(0)']) assert.equal(gmailLink(url, true), '');
});

test('the one-tap handoff detaches the blank tab immediately and navigates only to a confirmed exact draft', () => {
  const popup = () => ({opener: {}, closed: false, document: {body: {}}, location: {href: 'about:blank', replace(url) { this.href = url; }}, close() { this.closed = true; }});
  const success = popup();
  const complete = reserveGmailTab(() => success);
  assert.equal(success.opener, null);
  assert.match(success.document.body.textContent, /preparing/i);
  assert.equal(success.location.href, 'about:blank');
  assert.equal(complete(result.draftUrl), true);
  assert.equal(success.location.href, result.draftUrl);
  for (const unsafe of [undefined, 'https://other.example/', draftsUrl]) {
    const failure = popup();
    assert.equal(reserveGmailTab(() => failure)(unsafe), false);
    assert.equal(failure.closed, true);
    assert.equal(failure.location.href, 'about:blank');
  }
  assert.equal(reserveGmailTab(() => null)(result.draftUrl), false);
});

test('RPC posts positional JSON and explains an expired session', async t => {
  const calls = [];
  const replies = [Response.json({count: 2}), Response.json({error: 'Invalid batch'}, {status: 400}), new Response(null, {status: 401})];
  t.mock.method(globalThis, 'fetch', async (url, options) => { calls.push([url, options]); return replies.shift(); });
  assert.deepEqual(await rpc('saveBatch', ['A', 'B', 'a@example.org']), {count: 2});
  const [[url, options]] = calls;
  assert.equal(url, '/v2/api/saveBatch');
  assert.equal(options.method, 'POST');
  assert.equal(new Headers(options.headers).get('Content-Type'), 'application/json');
  assert.deepEqual(JSON.parse(options.body), ['A', 'B', 'a@example.org']);
  await assert.rejects(rpc('batchDetail', ['A']), /Invalid batch/);
  // The toast adds a "Sign in again" button, so the text no longer says to reload.
  await assert.rejects(rpc('pageData', []), e => e.status === 401 && /signed out.*sign in again/i.test(e.message));
});

test('an attachment draft without a banner address uploads without fetching or embedding a banner', async () => {
  const files = [new File(['data'], 'a.pdf')], uploads = [];
  const { bannerUrl, ...noBanner } = attachment;
  const drafts = draftRequests({origin, rpc: async fn => fn === 'prepareDraft' ? {...result, attachment: noBanner} : result,
    fetch: assert.fail, upload: async (url, mail, f) => { uploads.push(mail); return {messageId: 'm2'}; }});
  await drafts.run({type: 'resources', files: fileMetadata(files)}, files);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].bannerBytes, undefined);
});
