import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createStore } from '../backend/store.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'class-mail-store-'));
  const filename = join(dir, 'private.sqlite');
  let store = createStore(filename);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, reopen() { store.close(); return store = createStore(filename); } };
}

test('roster edits replace the parsed email list, not the batch identity', t => {
  const { store } = fixture(t);
  const name = "Élèves d'IELTS; --";
  assert.deepEqual(store.saveBatch('', `  ${name} `, 'one@example.comTWO@example.org, <ONE@example.com>, broken@'), { name, count: 2 });
  const id = store.batchId(name);
  assert.notEqual(id, null);
  assert.equal(store.batchName(id), name);
  assert.deepEqual(store.recipients(` ${name.toUpperCase()} `), ['one@example.com', 'two@example.org']);
  assert.throws(() => store.saveBatch('', name.toLowerCase(), 'other@example.com'), /already/i);
  assert.throws(() => store.saveBatch(name, 'renamed', 'not an email'), /email/i);
  assert.throws(() => store.saveBatch('', ' ', 'one@example.com'), /name/i);
  assert.deepEqual(store.recipients(name), ['one@example.com', 'two@example.org']);
  assert.deepEqual(store.saveBatch(name, 'New roster', 'three@example.org'), { name: 'New roster', count: 1 });
  assert.equal(store.batchId(name), null);
  assert.equal(store.batchName(id), 'New roster');
  assert.deepEqual(store.recipients('new roster'), ['three@example.org']);
  store.deleteBatch(' NEW ROSTER');
  assert.equal(store.batchName(id), null);
  assert.deepEqual(store.recipients('new roster'), []);
  store.saveBatch('', 'New roster', 'four@example.org');
  assert.notEqual(store.batchId('New roster'), id);
});

const classId = 'ec4d20b0-f230-4203-a6a3-e205bd9740db';
test('class history uses the operation ID, survives rename and restart, and stays with its original roster', t => {
  const f = fixture(t);
  let store = f.store;
  store.saveBatch('', 'IELTS 1', 'a@example.com');
  store.saveBatch('', 'IELTS 2', 'b@example.com');
  const history = { ID: classId, Batch: 'untrusted batch', Type: 'live', Title: "Who's joining?", Start: '2020-12-14T13:30',
    'Planned min': 30, 'Meeting ID': '000123', Link: 'https://example.com/meeting', 'Sent at': '2020-12-13 14:32', Students: 1, Passcode: '004', Note: '' };
  assert.throws(() => store.recordClass('IELTS 1', { ...history, ID: '' }), /id/i);
  store.recordClass('ielts 1', history);
  store.setActual(classId, 48, 4);
  store.recordClass('IELTS 1', { ...history, Title: 'retry must not overwrite the first row' });
  assert.throws(() => store.saveBatch('IELTS 1', 'ielts 2', 'c@example.com'), /already/i);
  assert.deepEqual(store.recipients('IELTS 1'), ['a@example.com']);
  store.saveBatch('IELTS 1', 'Exam prep', 'a@example.com, c@example.com');
  store = f.reopen();
  assert.deepEqual(store.classes('EXAM PREP'), [{ ...history, Batch: 'Exam prep', 'Actual min': '48', Attended: '4', 'Planned min': '30', Students: '1' }]);
  assert.deepEqual(store.classes('IELTS 1'), []);
  store.recordClass('IELTS 1', history); // A retry with the pre-rename name is also a no-op.
  store.deleteBatch('Exam prep');
  assert.deepEqual(store.classes('Exam prep'), []);
  store.saveBatch('', 'Exam prep', 'new@example.com');
  store.recordClass('Exam prep', history); // A replay does not insert the archived operation again.
  assert.deepEqual(store.classes('Exam prep'), []);
  assert.deepEqual(store.recipients('Exam prep'), ['new@example.com']);
});

test('batch summaries and details distinguish finished Dhaka classes from reminders and notices', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-27T14:10:00Z') }); // 20:10 Dhaka
  const { store } = fixture(t);
  for (const name of ['Batch 2', 'Batch 12', 'Writing']) store.saveBatch('', name, 'student@example.org');
  function log(ID, Type, Start, more = {}) {
    store.recordClass('writing', { ID, Type, Start, Title: ID, 'Sent at': '2026-11-27 12:00', ...more });
  }
  log('lesson', 'live', '2026-11-27T18:00', { 'Planned min': 60 });
  store.setActual('lesson', 53, 1);
  log('video', 'recorded', '', { 'Planned min': 20, Note: 'private history note' });
  log('mock', 'test', '2026-11-28T10:00', { Link: 'https://example.org/mock' });
  log('ongoing', 'live', '2026-11-27T19:45', { Link: 'https://example.org/live', 'Planned min': 60 });
  log('no room', 'live', '2026-11-28T15:00');
  log('holiday', 'noclass', '2026-11-29T00:00', { Note: 'back 2026-12-01' });
  log('reading', 'resources', '');
  const stats = { classes: 2, live: 1, recorded: 1, minutes: 73 };
  const batches = store.pageBatches();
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
  const detail = store.batchDetail('WRITING');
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
  store.deleteBatch('writing');
  assert.throws(() => store.batchDetail('Writing'), /no longer exists/i);
  assert.deepEqual(store.pageBatches().map(b => b.name), ['Batch 12', 'Batch 2']);
});

test('operation snapshots survive reopening, upsert atomically, and never accept attachment or credential payloads', t => {
  const f = fixture(t), id = classId, fingerprint = "form's digest";
  let store = f.store;
  assert.equal(store.getOperation(id), null);
  const data = { batchId: 2, recipients: ['a@example.org'], meeting: { id: '001', password: '004', join_url: 'https://example.org/j/1' } };
  store.saveOperation(id, fingerprint, 'meetingReady', data);
  store = f.reopen();
  assert.deepEqual(store.getOperation(id), { id, fingerprint, state: 'meetingReady', data });
  const result = { ...data, draftId: "d'; --", mail: { html: '<p>Hello!</p>' } };
  store.saveOperation(id, fingerprint, 'draftReady', result);
  for (const bad of [{ files: ['attachment'] }, { byteData: Buffer.from('file') }, { nested: { refresh_token: 'private' } },
    { mail: { accessToken: 'private' } }, { uploadUrl: 'https://example.org/session' },
    { nested: ['https://gmail.googleapis.com/upload/gmail/v1/users/me/drafts/123?upload_id=private'] }]) {
    assert.throws(() => store.saveOperation(id, fingerprint, 'invalid', bad));
  }
  store = f.reopen();
  assert.deepEqual(store.getOperation(id), { id, fingerprint, state: 'draftReady', data: result });
});

test('batch time suggestions put the last used slot first, then the most used, three per kind', t => {
  const { store } = fixture(t);
  store.saveBatch('', 'Batch 82', 'student@example.org');
  const log = (ID, Start, minutes, Type = 'live') => store.recordClass('Batch 82', { ID, Type, Start, Title: ID, 'Planned min': minutes });
  for (const [i, day] of ['01', '03', '05'].entries()) log('w' + i, `2026-11-${day}T20:00`, 90);
  log('m', '2026-11-06T09:00', 60);
  log('s', '2026-11-07T07:30', 60);
  log('e', '2026-11-08T18:00', 120);
  log('r', '', 60, 'recorded');
  assert.deepEqual(store.pageBatches()[0].slots, [
    { type: 'live', time: '18:00', minutes: 120, uses: 1 },
    { type: 'live', time: '20:00', minutes: 90, uses: 3 },
    { type: 'live', time: '07:30', minutes: 60, uses: 1 },
  ]);
});

test('time templates are validated, deduplicated, kept after reopening and removable', t => {
  const f = fixture(t);
  const writing = { kind: 'live', title: 'Writing', time: '20:00', minutes: 90 };
  const id = f.store.saveTemplate(writing);
  assert.equal(f.store.saveTemplate({ ...writing, title: ' Writing ' }), id);
  f.store.saveTemplate({ kind: 'test', title: '', time: '09:30', minutes: 165 });
  for (const bad of [{ ...writing, kind: 'notice' }, { ...writing, time: '25:00' }, { ...writing, time: '8pm' },
    { ...writing, minutes: 5 }, { ...writing, minutes: '90' }, { ...writing, title: 'x'.repeat(300) }, { ...writing, title: 'a\nb' }]) {
    assert.throws(() => f.store.saveTemplate(bad));
  }
  const store = f.reopen();
  assert.deepEqual(store.templates(), [
    { id, ...writing },
    { id: id + 1, kind: 'test', title: '', time: '09:30', minutes: 165 },
  ]);
  store.deleteTemplate(id);
  assert.deepEqual(store.templates().map(x => x.kind), ['test']);
});

test('the database file uses WAL with a busy timeout, and answers a health check', t => {
  const { store } = fixture(t);
  assert.equal(store.healthy(), true);
  assert.deepEqual(store.pragmas(), { journal_mode: 'wal', busy_timeout: 5000, foreign_keys: 1 });
});
