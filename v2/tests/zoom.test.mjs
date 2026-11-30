import test from 'node:test';
import assert from 'node:assert/strict';
import { createZoom } from '../backend/zoom.mjs';

const config = { account: 'account+one', id: 'client-id', secret: 'server-only-secret', host: 'class+host@example.org' };
const createScope = 'meeting:write:meeting:admin';
const listScope = 'cloud_recording:read:list_user_recordings:admin';
const pastScope = 'meeting:read:past_meeting:admin';
const token = (scope = [createScope, listScope, pastScope].join(' '), expires_in = 3600) =>
  Response.json({ access_token: 'server-only-token', token_type: 'bearer', expires_in, scope });
const allEnabled = { connected: true, create: true, recordings: true, past: true, problem: '' };
const schedule = ['Writing class', '2026-11-27T20:15', 75];
const meetingInfo = { id: 81234567890, join_url: 'https://us02web.zoom.us/j/81234567890?pwd=class', password: 'class' };

// Only the network boundary is replaced. Unexpected requests are recorded too.
function fixture(replies = [], overrides = {}) {
  const calls = [];
  const zoom = createZoom({ ...config, ...overrides, fetchImpl: async (input, init) => {
    calls.push({ url: new URL(input), ...init, headers: new Headers(init.headers) });
    const reply = replies[calls.length - 1];
    if (!reply) throw new Error('Unexpected network request');
    if (reply instanceof Error) throw reply;
    return reply;
  } });
  return { zoom, calls };
}

test('missing credentials disable Zoom without network access or a simulated meeting', async () => {
  const { zoom, calls } = fixture([], { secret: '' });
  assert.deepEqual(await zoom.status(), { connected: false });
  assert.deepEqual(await zoom.recordings(), []);
  assert.equal(await zoom.past(81234567890), null);
  await assert.rejects(zoom.meeting(...schedule), /Zoom/i);
  assert.equal(calls.length, 0);
});

test('status checks exact granted permissions, not unrelated scopes with the same prefix', async () => {
  for (const [scope, create, recordings, past] of [
    [createScope, true, false, false], [listScope, false, true, false], [pastScope, false, false, true],
    ['meeting:write:poll:admin cloud_recording:read:recording:admin meeting:read:past_meeting_participants:admin', false, false, false],
    ['', false, false, false], ['meeting:write:admin recording:read:admin meeting:read:admin', true, true, true],
  ]) {
    const status = await fixture([token(scope)]).zoom.status();
    assert.equal(typeof status.problem, 'string');
    assert.deepEqual(status, { connected: true, create, recordings, past, problem: status.problem }, scope);
    if (!create) assert.match(status.problem, /meeting:write:meeting:admin/);
  }
});

test('host must name a user; invalid or missing host cannot change routes or fall back to me', async () => {
  for (const host of ['', 'me', '..', '../another/meetings', 'https://other.example']) {
    const { zoom, calls } = fixture([token()], { host });
    const status = await zoom.status();
    assert.equal(status.create, false);
    assert.equal(status.recordings, false);
    assert.match(status.problem, /host/i);
    await assert.rejects(zoom.meeting(...schedule), /host/i);
    await assert.rejects(zoom.recordings(), /host/i);
    assert.equal(calls.filter(c => c.url.host === 'api.zoom.us').length, 0);
  }
});

test('parallel callers share one server-side OAuth grant; the cache expires and is per client', async t => {
  let now = Date.UTC(2026, 10, 27);
  t.mock.method(Date, 'now', () => now);
  const { zoom, calls } = fixture([token(undefined, 120), token(listScope)]);
  assert.deepEqual(await Promise.all([zoom.status(), zoom.status()]), [allEnabled, allEnabled]);
  assert.deepEqual(await zoom.status(), allEnabled);
  assert.equal(calls.length, 1);
  const [grant] = calls;
  assert.equal(grant.url.origin + grant.url.pathname, 'https://zoom.us/oauth/token');
  const params = new URLSearchParams(grant.body ?? grant.url.search);
  assert.equal(params.get('account_id'), 'account+one');
  assert.equal(params.get('grant_type'), 'account_credentials');
  assert.equal(grant.headers.get('authorization'), 'Basic ' + Buffer.from('client-id:server-only-secret').toString('base64'));
  assert.equal(grant.method, 'POST');
  assert.equal(grant.redirect, 'error');
  assert.ok(grant.signal instanceof AbortSignal);
  assert.doesNotMatch(grant.url.href, /server-only|client-id/);
  assert.equal((await fixture([token(pastScope)], { account: 'other' }).zoom.status()).create, false);
  now += 120_000;
  assert.equal((await zoom.status()).create, false);
  assert.equal(calls.length, 2);
});

test('meeting schedules local time on the configured host and returns attendee fields only', async () => {
  const { zoom, calls } = fixture([token(), Response.json({ ...meetingInfo, start_url: 'https://zoom.us/s/81234567890?zak=private', host_email: 'private' }, { status: 201 })]);
  assert.deepEqual(await zoom.meeting(...schedule), meetingInfo);
  assert.equal(calls.length, 2);
  const [, post] = calls;
  assert.equal(post.url.href, 'https://api.zoom.us/v2/users/class%2Bhost%40example.org/meetings');
  assert.equal(post.method, 'POST');
  assert.equal(post.headers.get('authorization'), 'Bearer server-only-token');
  assert.match(post.headers.get('content-type'), /application\/json/);
  // Private by request, not by account default: a passcode always, nobody in before the host, muted on entry.
  const { password, ...sent } = await new Request(post.url, post).json();
  assert.match(password, /^\d{8}$/);
  assert.deepEqual(sent, { type: 2, topic: 'Writing class', start_time: '2026-11-27T20:15:00', timezone: 'Asia/Dhaka', duration: 75,
    settings: { join_before_host: false, mute_upon_entry: true, private_meeting: true } });
  // Node fetch can transparently replay a string body on HTTP 421. Creation must be one-shot.
  assert.throws(() => new Request(post.url, post), TypeError);
  assert.equal(post.redirect, 'error');
  assert.ok(post.signal instanceof AbortSignal);
});

test('a failed grant hides upstream secrets and is not cached', async () => {
  for (const failure of [Response.json({ reason: config.secret }, { status: 400 }), new Error(config.secret), new Response(config.secret), Response.json({ scope: createScope })]) {
    const { zoom } = fixture([failure, token()]);
    const status = await zoom.status();
    assert.equal(status.connected, true);
    assert.equal(status.create, false);
    assert.equal(status.recordings, false);
    assert.match(status.problem, /Zoom/i);
    assert.ok(!JSON.stringify(status).includes(config.secret));
    assert.deepEqual(await zoom.status(), allEnabled);
  }
});

test('only definitive non-creation is marked safe for the caller to retry', async () => {
  const rejected = (task, definitive) => assert.rejects(task, error => definitive ? error.notCreated === true : !('notCreated' in error));
  const local = fixture();
  await rejected(local.zoom.meeting('', schedule[1], 30), true);
  await rejected(local.zoom.meeting('Class', 'not a date', 30), true);
  await rejected(local.zoom.meeting('Class', '2026-02-30T08:00', 30), true);
  await rejected(local.zoom.meeting('Class', '2026-11-27T24:00', 30), true);
  await rejected(local.zoom.meeting('Class', schedule[1], -1), true);
  assert.equal(local.calls.length, 0);
  for (const grant of [new Error(config.secret), Response.json({}, { status: 401 }), token(listScope)]) {
    const { zoom, calls } = fixture([grant]);
    await rejected(zoom.meeting(...schedule), true);
    assert.equal(calls.length, 1);
  }
  for (const status of [400, 401, 403, 404, 408, 429, 500, 503]) {
    const { zoom, calls } = fixture([token(), new Response(null, { status })]);
    await rejected(zoom.meeting(...schedule), status < 500 && status !== 408);
    assert.equal(calls.length, 2);
  }
});

test('ambiguous meeting failures are sanitized and never replay the POST', async () => {
  for (const failure of [Response.json({ message: config.secret }, { status: 503 }), new Error(config.secret), new Response(config.secret),
    Response.json({}), ...['javascript:alert(1)', 'https://zoom.us.other.example/j/1', 'https://zoom.us/s/1?zak=private'].map(join_url => Response.json({ ...meetingInfo, join_url }))]) {
    const { zoom, calls } = fixture([token(), failure, Response.json(meetingInfo)]);
    await assert.rejects(zoom.meeting(...schedule), error => /Zoom/i.test(error.message) && !error.message.includes(config.secret) && !error.cause && !('notCreated' in error));
    assert.equal(calls.length, 2);
  }
});

test('recordings query covers the last 30 UTC days; picker shows Dhaka time and share links only', async t => {
  t.mock.method(Date, 'now', () => Date.UTC(2026, 10, 27, 22));
  const link = 'https://us02web.zoom.us/rec/share/abc';
  const secondLink = 'https://zoom.us/rec/share/xyz?pwd=abc';
  const { zoom, calls } = fixture([token(listScope), Response.json({ meetings: [
    { topic: 'Older', duration: 51, start_time: '2026-11-01T23:00:00Z', share_url: link, password: 'separate' },
    { duration: '31', start_time: '2026-11-23T18:30:00Z', share_url: secondLink, recording_play_passcode: 'embedded', password: 'private', recording_files: [{ download_url: 'private' }] },
    { topic: 'Unshared', start_time: '2026-11-03T18:30:00Z' },
    { topic: 'Open to anyone', duration: 20, start_time: '2026-11-02T18:30:00Z', share_url: 'https://zoom.us/rec/share/open' },
    { topic: 'Unsafe URL', share_url: 'http://other.example', start_time: '2026-11-03T18:30:00Z' },
  ] })]);
  assert.deepEqual(await zoom.recordings(), [
    { title: 'Class recording', minutes: 31, start: '2026-11-24T00:30', link: 'https://zoom.us/rec/share/xyz', passcode: 'private', protected: true },
    { title: 'Open to anyone', minutes: 20, start: '2026-11-03T00:30', link: 'https://zoom.us/rec/share/open', passcode: '', protected: false },
    { title: 'Older', minutes: 51, start: '2026-11-02T05:00', link, passcode: 'separate', protected: true },
  ]);
  const [, get] = calls;
  assert.equal(get.url.origin + get.url.pathname, 'https://api.zoom.us/v2/users/class%2Bhost%40example.org/recordings');
  assert.deepEqual(Object.fromEntries(get.url.searchParams), { page_size: '30', from: '2026-10-28', to: '2026-11-27' });
  assert.equal(get.method, 'GET');
});

test('recording failures are not passed off as an empty list; 401 evicts the stale token', async () => {
  const { zoom, calls } = fixture([token(), Response.json({ message: config.secret }, { status: 401 }), token(), Response.json({ meetings: [] })]);
  await assert.rejects(zoom.recordings(), error => /Zoom/i.test(error.message) && !error.message.includes(config.secret));
  assert.deepEqual(await zoom.recordings(), []);
  assert.equal(calls.length, 4);
});

test('past meeting maps actual minutes and zero attendees without exposing other details', async () => {
  const { zoom, calls } = fixture([token(pastScope), Response.json({ duration: 47, participants_count: 0, host_email: 'private' })]);
  assert.deepEqual(await zoom.past('81234567890'), { minutes: 47, attended: 0 });
  assert.equal(calls[1].url.href, 'https://api.zoom.us/v2/past_meetings/81234567890');
  assert.equal(calls[1].method, 'GET');
});

test('unavailable past meetings have no actuals; malformed IDs cannot alter the API path', async () => {
  for (const failure of [Response.json({}, { status: 404 }), Response.json({ duration: 0 }), new Error(config.secret)]) {
    assert.equal(await fixture([token(), failure]).zoom.past(81234567890), null);
  }
  const { zoom, calls } = fixture();
  for (const id of ['', '..', '../../users/me', 'https://evil.example']) assert.equal(await zoom.past(id), null);
  assert.equal(calls.length, 0);
});

test('recordings with a Zoom-hosted video get a thumbnail id; frames come only from listed videos', async () => {
  const grabs = [];
  const video = { id: 'file-1', file_type: 'MP4', download_url: 'https://us02web.zoom.us/rec/download/abc' };
  const { zoom } = fixture([token(listScope), Response.json({ meetings: [
    { topic: 'Speaking', duration: 60, start_time: '2026-11-20T14:00:00Z', share_url: 'https://zoom.us/rec/share/a', recording_files: [{ id: 'audio', file_type: 'M4A', download_url: video.download_url }, video] },
    { topic: 'Elsewhere', duration: 60, start_time: '2026-11-19T14:00:00Z', share_url: 'https://zoom.us/rec/share/b', recording_files: [{ ...video, id: 'file-2', download_url: 'file:///etc/passwd' }] },
  ] })], { grabFrame: async (...args) => { grabs.push(args); return Buffer.from('jpeg'); } });
  const rows = await zoom.recordings();
  assert.equal(rows.find(r => r.title === 'Speaking').thumb, 'file-1');
  assert.equal('thumb' in rows.find(r => r.title === 'Elsewhere'), false);
  assert.equal(await zoom.frame('file-2'), null);
  assert.equal(await zoom.frame('../../etc'), null);
  assert.deepEqual(await zoom.frame('file-1'), Buffer.from('jpeg'));
  assert.deepEqual(grabs, [[video.download_url, 'server-only-token', 360]]);
});

test('a fresh server instance lists the recordings once to find a thumbnail it has not seen', async () => {
  const video = { id: 'file-1', file_type: 'MP4', download_url: 'https://us02web.zoom.us/rec/download/abc' };
  const { zoom, calls } = fixture([token(listScope), Response.json({ meetings: [
    { topic: 'Speaking', duration: 10, start_time: '2026-11-20T14:00:00Z', share_url: 'https://zoom.us/rec/share/a', recording_files: [video] },
  ] })], { grabFrame: async () => Buffer.from('jpeg') });
  const [a, b] = await Promise.all([zoom.frame('file-1'), zoom.frame('file-1')]);
  assert.deepEqual(a, Buffer.from('jpeg')); assert.deepEqual(b, a);
  assert.equal(calls.filter(c => /recordings/.test(c.url)).length, 1); // shared, not one list per request
});

// Zoom's recordings list gives only a coded passcode (recording_play_passcode) and a share link without it.
const rec = (extra = {}) => ({ uuid: 'abc/==', topic: 'Speaking', duration: 60, start_time: '2026-11-20T14:00:00Z', share_url: 'https://zoom.us/rec/share/s1', recording_play_passcode: 'CODED', ...extra });
const settingsScope = 'cloud_recording:read:recording_settings:admin';

test('without the passcode permission, the coded passcode goes into the link so the recording opens', async () => {
  const { zoom, calls } = fixture([token(listScope), Response.json({ meetings: [rec()] })]);
  const [row] = await zoom.recordings();
  assert.equal(row.link, 'https://zoom.us/rec/share/s1?pwd=CODED');
  assert.equal(row.passcode, ''); assert.equal(row.protected, true);
  assert.equal(calls.length, 2); // no settings lookups without the permission
});

test('with the passcode permission, students type the passcode: it is shown, and kept out of the link', async () => {
  const { zoom, calls } = fixture([token(listScope + ' ' + settingsScope), Response.json({ meetings: [rec()] }), Response.json({ password: 'k9Lm2x', share_recording: 'publicly' })]);
  const [row] = await zoom.recordings();
  assert.equal(row.link, 'https://zoom.us/rec/share/s1'); assert.equal(row.passcode, 'k9Lm2x'); assert.equal(row.protected, true);
  assert.equal(calls[2].url.pathname, '/v2/meetings/abc%252F%253D%253D/recordings/settings'); // UUID encoded twice, as Zoom requires
});

test('if the passcode lookup fails, the recording still opens with the coded passcode', async () => {
  const { zoom } = fixture([token(listScope + ' ' + settingsScope), Response.json({ meetings: [rec()] }), new Response('nope', { status: 404 })]);
  const [row] = await zoom.recordings();
  assert.equal(row.link, 'https://zoom.us/rec/share/s1?pwd=CODED'); assert.equal(row.passcode, '');
});

test('the optional passcode permission is never reported as a Zoom problem', async () => {
  const { zoom } = fixture([token()]);
  assert.equal((await zoom.status()).problem, '');
});
