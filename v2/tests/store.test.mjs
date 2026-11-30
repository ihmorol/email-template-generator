import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createStore } from '../backend/store.mjs';

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'class-mail-store-'));
  const filename = join(dir, 'private.sqlite');
  let store = await createStore(filename);
  t.after(async () => {
    store.close();
    // On Windows the driver lets go of the file only once the closed connection is collected.
    globalThis.gc?.();
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }).catch(() => {});
  });
  return { store, async reopen() { store.close(); return store = await createStore(filename); } };
}

test('roster edits replace the parsed email list, not the batch identity', async t => {
  const { store } = await fixture(t);
  const name = "Élèves d'IELTS; --";
  assert.deepEqual(await store.saveBatch('', `  ${name} `, 'one@example.comTWO@example.org, <ONE@example.com>, broken@'), { name, count: 2 });
  const id = await store.batchId(name);
  assert.notEqual(id, null);
  assert.equal(await store.batchName(id), name);
  assert.deepEqual(await store.recipients(` ${name.toUpperCase()} `), ['one@example.com', 'two@example.org']);
  await assert.rejects(() => store.saveBatch('', name.toLowerCase(), 'other@example.com'), /already/i);
  await assert.rejects(() => store.saveBatch(name, 'renamed', 'not an email'), /email/i);
  await assert.rejects(() => store.saveBatch('', ' ', 'one@example.com'), /name/i);
  assert.deepEqual(await store.recipients(name), ['one@example.com', 'two@example.org']);
  assert.deepEqual(await store.saveBatch(name, 'New roster', 'three@example.org'), { name: 'New roster', count: 1 });
  assert.equal(await store.batchId(name), null);
  assert.equal(await store.batchName(id), 'New roster');
  assert.deepEqual(await store.recipients('new roster'), ['three@example.org']);
  await store.deleteBatch(' NEW ROSTER');
  assert.equal(await store.batchName(id), null);
  assert.deepEqual(await store.recipients('new roster'), []);
  await store.saveBatch('', 'New roster', 'four@example.org');
  assert.notEqual(await store.batchId('New roster'), id);
});

const classId = 'ec4d20b0-f230-4203-a6a3-e205bd9740db';
test('class history uses the operation ID, survives rename and restart, and stays with its original roster', async t => {
  const f = await fixture(t);
  let store = f.store;
  await store.saveBatch('', 'IELTS 1', 'a@example.com');
  await store.saveBatch('', 'IELTS 2', 'b@example.com');
  const history = { ID: classId, Batch: 'untrusted batch', Type: 'live', Title: "Who's joining?", Start: '2020-12-14T13:30',
    'Planned min': 30, 'Meeting ID': '000123', Link: 'https://example.com/meeting', 'Sent at': '2020-12-13 14:32', Students: 1, Passcode: '004', Note: '' };
  await assert.rejects(() => store.recordClass('IELTS 1', { ...history, ID: '' }), /id/i);
  await store.recordClass('ielts 1', history);
  await store.setActual(classId, 48, 4);
  await store.recordClass('IELTS 1', { ...history, Title: 'retry must not overwrite the first row' });
  await assert.rejects(() => store.saveBatch('IELTS 1', 'ielts 2', 'c@example.com'), /already/i);
  assert.deepEqual(await store.recipients('IELTS 1'), ['a@example.com']);
  await store.saveBatch('IELTS 1', 'Exam prep', 'a@example.com, c@example.com');
  store = await f.reopen();
  assert.deepEqual(await store.classes('EXAM PREP'), [{ ...history, Batch: 'Exam prep', 'Actual min': '48', Attended: '4', 'Planned min': '30', Students: '1' }]);
  assert.deepEqual(await store.classes('IELTS 1'), []);
  await store.recordClass('IELTS 1', history); // A retry with the pre-rename name is also a no-op.
  await store.deleteBatch('Exam prep');
  assert.deepEqual(await store.classes('Exam prep'), []);
  await store.saveBatch('', 'Exam prep', 'new@example.com');
  await store.recordClass('Exam prep', history); // A replay does not insert the archived operation again.
  assert.deepEqual(await store.classes('Exam prep'), []);
  assert.deepEqual(await store.recipients('Exam prep'), ['new@example.com']);
});

test('batch summaries and details distinguish finished Dhaka classes from reminders and notices', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-27T14:10:00Z') }); // 20:10 Dhaka
  const { store } = await fixture(t);
  for (const name of ['Batch 2', 'Batch 12', 'Writing']) await store.saveBatch('', name, 'student@example.org');
  async function log(ID, Type, Start, more = {}) {
    await store.recordClass('writing', { ID, Type, Start, Title: ID, 'Sent at': '2026-11-27 12:00', ...more });
  }
  await log('lesson', 'live', '2026-11-27T18:00', { 'Planned min': 60 });
  await store.setActual('lesson', 53, 1);
  await log('video', 'recorded', '', { 'Planned min': 20, Note: 'private history note' });
  await log('mock', 'test', '2026-11-28T10:00', { Link: 'https://example.org/mock' });
  await log('ongoing', 'live', '2026-11-27T19:45', { Link: 'https://example.org/live', 'Planned min': 60 });
  await log('no room', 'live', '2026-11-28T15:00');
  await log('holiday', 'noclass', '2026-11-29T00:00', { Note: 'back 2026-12-01' });
  await log('reading', 'resources', '');
  const stats = { classes: 2, live: 1, recorded: 1, minutes: 73 };
  const batches = await store.pageBatches();
  assert.deepEqual(batches.map(b => b.name), ['Writing', 'Batch 12', 'Batch 2']);
  assert.deepEqual(batches[0], { name: 'Writing', count: 1, stats, recent: '2026-11-27 12:00',
    slots: [
      { type: 'live', time: '15:00', minutes: 60, uses: 1 },
      { type: 'live', time: '19:45', minutes: 60, uses: 1 },
      { type: 'live', time: '18:00', minutes: 60, uses: 1 },
      { type: 'test', time: '10:00', minutes: 60, uses: 1 },
    ], upcoming: [
      { id: 'ongoing', type: 'live', title: 'ongoing', start: '2026-11-27T19:45' },
      { id: 'mock', type: 'test', title: 'mock', start: '2026-11-28T10:00' },
    ] });
  const detail = await store.batchDetail('WRITING');
  assert.deepEqual(detail.stats, stats);
  assert.equal(detail.name, 'Writing');
  assert.deepEqual(detail.emails, ['student@example.org']);
  assert.equal(detail.classes[0].title, 'holiday');
  assert.equal(detail.classes[0].note, 'back 2026-12-01');
  assert.deepEqual(detail.classes.find(c => c.title === 'lesson'), { type: 'live', title: 'lesson', when: 'Fri, 27 Nov, 6:00 PM',
    planned: 60, actual: 53, attended: 1, students: 1, ended: true, note: '' });
  assert.deepEqual(detail.classes.find(c => c.title === 'video'), { type: 'recorded', title: 'video', when: 'Fri, 27 Nov, 12:00 PM',
    planned: 20, actual: 0, attended: 0, students: 1, ended: true, note: '' });
  assert.equal(detail.classes.find(c => c.title === 'ongoing').ended, false);
  await store.deleteBatch('writing');
  await assert.rejects(() => store.batchDetail('Writing'), /no longer exists/i);
  assert.deepEqual((await store.pageBatches()).map(b => b.name), ['Batch 12', 'Batch 2']);
});

test('sign-in attempts are claimed once by their state, expire, and can be cancelled', async t => {
  const { store } = await fixture(t);
  await store.saveSignIn('h1', { state: 's1', verifier: 'v' }, Date.now() + 60000);
  await store.saveSignIn('old', { state: 's2', verifier: 'x' }, Date.now() - 1);
  assert.equal(await store.claimSignIn('h1', 'wrong'), null, 'a wrong state does not use it up');
  assert.deepEqual(await store.claimSignIn('h1', 's1'), { state: 's1', verifier: 'v' });
  assert.equal(await store.claimSignIn('h1', 's1'), null, 'a replayed callback finds it used');
  assert.equal(await store.signInPending('h1'), true);
  await store.dropSignIn('h1');
  assert.equal(await store.signInPending('h1'), false);
  assert.equal(await store.claimSignIn('old', 's2'), null, 'an expired attempt is refused');
  assert.equal(await store.claimSignIn(undefined, undefined), null);
  for (let i = 0; i < 520; i++) await store.saveSignIn('n' + i, { state: 'x' }, Date.now() + 60000 + i);
  assert.equal(await store.signInPending('n0'), false, 'the oldest attempts give way');
  assert.equal(await store.signInPending('n519'), true);
});

test('each account keeps its own grant and sessions; ending one leaves the others', async t => {
  const { store } = await fixture(t);
  await store.saveGrant('a@example.com', 'sealed-a');
  await store.saveGrant('b@example.com', 'sealed-b');
  await store.saveGrant('a@example.com', 'sealed-a2');
  await store.addSession('ha', 'a@example.com', 1);
  await store.addSession('hb', 'b@example.com', 1);
  assert.deepEqual(await store.grants(), [{ email: 'a@example.com', sealed: 'sealed-a2' }, { email: 'b@example.com', sealed: 'sealed-b' }]);
  assert.deepEqual(await store.session('ha'), { email: 'a@example.com', created: 1, last_seen: 1 });
  await store.clearGrant('a@example.com');
  assert.equal(await store.grant('a@example.com'), null);
  assert.equal(await store.session('ha'), null);
  assert.deepEqual(await store.grant('b@example.com'), { email: 'b@example.com', sealed: 'sealed-b' });
  assert.ok(await store.session('hb'));
});

test('a 2.2 database keeps its Google grant; old sessions end', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'class-mail-store-'));
  const filename = join(dir, 'old.sqlite');
  const { createClient } = await import('@libsql/client/sqlite3');
  const old = createClient({ url: pathToFileURL(filename).href });
  await old.executeMultiple(`CREATE TABLE google_grant (id INTEGER PRIMARY KEY CHECK (id = 1), email TEXT NOT NULL, sealed TEXT NOT NULL) STRICT;
    INSERT INTO google_grant VALUES (1, 'owner@example.com', 'sealed-old');
    CREATE TABLE sessions (hash TEXT PRIMARY KEY, created INTEGER NOT NULL, last_seen INTEGER NOT NULL) STRICT;
    INSERT INTO sessions VALUES ('h', 1, 1);`);
  old.close();
  let store = await createStore(filename);
  t.after(async () => { store.close(); globalThis.gc?.(); await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }).catch(() => {}); });
  assert.deepEqual(await store.grants(), [{ email: 'owner@example.com', sealed: 'sealed-old' }]);
  assert.equal(await store.session('h'), null);
  store.close();
  store = await createStore(filename); // opening again is a no-op
  assert.deepEqual(await store.grants(), [{ email: 'owner@example.com', sealed: 'sealed-old' }]);
});

test('deleting a batch keeps its student emails and class history in the database', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'class-mail-store-')), filename = join(dir, 'keep.sqlite');
  let store = await createStore(filename);
  t.after(async () => { store.close(); globalThis.gc?.(); await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }).catch(() => {}); });
  await store.saveBatch('', 'Batch 82', 'a@example.com, b@example.com');
  await store.recordClass('Batch 82', { ID: 'c1', Type: 'live', Start: '2026-11-20T20:00', Title: 'Class 1' });
  await store.deleteBatch('Batch 82');
  assert.deepEqual((await store.pageBatches()).map(b => b.name), []);
  await store.saveBatch('', 'Batch 82', 'new@example.com'); // the name is free again
  store.close();
  const { createClient } = await import('@libsql/client/sqlite3');
  const raw = createClient({ url: pathToFileURL(filename).href });
  const rows = (await raw.execute('SELECT name, name_key, emails FROM batches ORDER BY id')).rows.map(r => ({ ...r }));
  const history = (await raw.execute('SELECT ID, batch_id FROM classes')).rows.map(r => ({ ...r }));
  raw.close();
  assert.deepEqual(rows, [{ name: 'Batch 82', name_key: null, emails: '["a@example.com","b@example.com"]' }, { name: 'Batch 82', name_key: 'batch 82', emails: '["new@example.com"]' }]);
  assert.deepEqual(history, [{ ID: 'c1', batch_id: 1 }]);
  store = await createStore(filename);
});

test('draft records older than 30 days are removed when the database opens; newer ones stay', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'class-mail-store-')), filename = join(dir, 'ops.sqlite');
  let store = await createStore(filename);
  t.after(async () => { store.close(); globalThis.gc?.(); await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }).catch(() => {}); });
  const dhaka = days => new Date(Date.now() + 360 * 60000 - days * 864e5).toISOString().slice(0, 16).replace('T', ' ');
  await store.saveOperation('old', 'f', 'complete', { created: dhaka(31) });
  await store.saveOperation('new', 'f', 'complete', { created: dhaka(29) });
  store.close();
  store = await createStore(filename);
  assert.equal(await store.getOperation('old'), null);
  assert.ok(await store.getOperation('new'));
});

test('operation snapshots survive reopening, upsert atomically, and never accept attachment or credential payloads', async t => {
  const f = await fixture(t), id = classId, fingerprint = "form's digest";
  let store = f.store;
  assert.equal(await store.getOperation(id), null);
  const data = { batchId: 2, recipients: ['a@example.org'], meeting: { id: '001', password: '004', join_url: 'https://example.org/j/1' } };
  await store.saveOperation(id, fingerprint, 'meetingReady', data);
  store = await f.reopen();
  assert.deepEqual(await store.getOperation(id), { id, fingerprint, state: 'meetingReady', data });
  const result = { ...data, draftId: "d'; --", mail: { html: '<p>Hello!</p>' } };
  await store.saveOperation(id, fingerprint, 'draftReady', result);
  for (const bad of [{ files: ['attachment'] }, { byteData: Buffer.from('file') }, { nested: { refresh_token: 'private' } },
    { mail: { accessToken: 'private' } }, { uploadUrl: 'https://example.org/session' },
    { nested: ['https://gmail.googleapis.com/upload/gmail/v1/users/me/drafts/123?upload_id=private'] }]) {
    await assert.rejects(() => store.saveOperation(id, fingerprint, 'invalid', bad));
  }
  store = await f.reopen();
  assert.deepEqual(await store.getOperation(id), { id, fingerprint, state: 'draftReady', data: result });
});

test('batch time suggestions put the last used slot first, then the most used, three per kind', async t => {
  const { store } = await fixture(t);
  await store.saveBatch('', 'Batch 82', 'student@example.org');
  const log = (ID, Start, minutes, Type = 'live') => store.recordClass('Batch 82', { ID, Type, Start, Title: ID, 'Planned min': minutes });
  for (const [i, day] of ['01', '03', '05'].entries()) await log('w' + i, `2026-11-${day}T20:00`, 90);
  await log('m', '2026-11-06T09:00', 60);
  await log('s', '2026-11-07T07:30', 60);
  await log('e', '2026-11-08T18:00', 120);
  await log('r', '', 60, 'recorded');
  assert.deepEqual((await store.pageBatches())[0].slots, [
    { type: 'live', time: '18:00', minutes: 120, uses: 1 },
    { type: 'live', time: '20:00', minutes: 90, uses: 3 },
    { type: 'live', time: '07:30', minutes: 60, uses: 1 },
  ]);
});

test('time templates are validated, deduplicated, kept after reopening and removable', async t => {
  const f = await fixture(t);
  const writing = { kind: 'live', title: 'Writing', time: '20:00', minutes: 90 };
  const id = await f.store.saveTemplate(writing);
  assert.equal(await f.store.saveTemplate({ ...writing, title: ' Writing ' }), id);
  await f.store.saveTemplate({ kind: 'test', title: '', time: '09:30', minutes: 165 });
  for (const bad of [{ ...writing, kind: 'notice' }, { ...writing, time: '25:00' }, { ...writing, time: '8pm' },
    { ...writing, minutes: 5 }, { ...writing, minutes: '90' }, { ...writing, title: 'x'.repeat(300) }, { ...writing, title: 'a\nb' }]) {
    await assert.rejects(() => f.store.saveTemplate(bad));
  }
  const store = await f.reopen();
  assert.deepEqual(await store.templates(), [
    { id, ...writing },
    { id: id + 1, kind: 'test', title: '', time: '09:30', minutes: 165 },
  ]);
  await store.deleteTemplate(id);
  assert.deepEqual((await store.templates()).map(x => x.kind), ['test']);
});

test('the database file uses WAL with a busy timeout, and answers a health check', async t => {
  const { store } = await fixture(t);
  assert.equal(await store.healthy(), true);
  await store.saveBatch('', 'After a write', 'a@example.org'); // The client reconnects after a transaction.
  assert.deepEqual(await store.pragmas(), { journal_mode: 'wal', busy_timeout: 5000, foreign_keys: 1 });
});
