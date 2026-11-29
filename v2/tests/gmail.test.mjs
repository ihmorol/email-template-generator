import test from 'node:test';
import assert from 'node:assert/strict';
import { createGmail } from '../backend/gmail.mjs';
import { buildMime } from '../public/mime.mjs';
import { uploadAttachments, validateUploadUrl } from '../public/attachments.mjs';

const message = {
  owner: 'teacher@example.org', recipients: ['one+class@example.net', 'two@example.net'],
  subject: 'নোটিশ 🌱 '.repeat(12), text: 'Hello\nবিশ্ব', html: '<p>Hi <img src="cid:banner"></p>',
  bannerBytes: Uint8Array.of(255, 216, 255, 217),
};
const draftPath = '/upload/gmail/v1/users/me/drafts/r-123';
const session = `https://www.googleapis.com${draftPath}?uploadType=resumable&upload_id=secret-session`;
const draftResponse = () => Response.json({ id: 'r-123', message: { id: 'm-456' } });
const created = 'https://gmail.googleapis.com/gmail/v1/users/me/drafts';

// Read generated MIME from the wire, rather than comparing output from two encoder calls.
function parseMime(raw) {
  const split = raw.indexOf('\r\n\r\n');
  assert.notEqual(split, -1, 'part has a header/body separator');
  const headers = Object.fromEntries(raw.slice(0, split).replace(/\r\n[ \t]+/g, ' ').split('\r\n').map(line => {
    const colon = line.indexOf(':');
    assert.ok(colon > 0);
    return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()];
  }));
  const type = headers['content-type'].split(';')[0];
  const body = raw.slice(split + 4);
  if (!type.startsWith('multipart/')) {
    assert.equal(headers['content-transfer-encoding'], 'base64');
    assert.ok(body.trimEnd().split('\r\n').every(line => line.length <= 76));
    return { headers, type, bytes: Buffer.from(body, 'base64') };
  }
  const [, boundary] = headers['content-type'].match(/boundary="([^"]+)"/);
  assert.ok(body.startsWith(`--${boundary}\r\n`));
  assert.ok(body.trimEnd().endsWith(`--${boundary}--`));
  return { headers, type, parts: body.split(`--${boundary}`).slice(1, -1).map(part => parseMime(part.slice(2, -2))) };
}

function checkMessage(raw, withFiles = false) {
  assert.doesNotMatch(raw, /[^\x00-\x7f]|(?<!\r)\n|\r(?!\n)/);
  assert.ok(raw.split('\r\n').every(line => line.length <= 998));
  const root = parseMime(raw);
  assert.equal(root.headers.from, message.owner);
  assert.equal(root.headers.to, message.owner);
  assert.equal(root.headers.bcc.replace(/\s+/g, ''), message.recipients.join(','));
  assert.equal(root.headers.cc, undefined);
  const subjectWords = root.headers.subject.split(/\s+/);
  const decodedSubject = subjectWords.map(word => {
    assert.ok(word.length <= 75);
    return Buffer.from(word.match(/^=\?utf-8\?b\?([a-z0-9+/=]+)\?=$/i)[1], 'base64').toString('utf8');
  }).join('');
  assert.equal(decodedSubject, message.subject);
  const main = withFiles ? root.parts[0] : root;
  assert.equal(main.type, 'multipart/alternative');
  const [plain, related] = main.parts;
  assert.equal(plain.type, 'text/plain');
  assert.equal(plain.bytes.toString(), 'Hello\r\nবিশ্ব');
  assert.equal(related.type, 'multipart/related');
  const [html, banner] = related.parts;
  assert.equal(html.type, 'text/html');
  assert.equal(html.bytes.toString(), message.html);
  assert.equal(banner.type, 'image/jpeg');
  assert.deepEqual(banner.bytes, Buffer.from(message.bannerBytes));
  assert.equal(banner.headers['content-id'], '<banner>');
  assert.match(banner.headers['content-disposition'], /^inline\b/);
  return root;
}

test('draft creates exactly one unsent Gmail draft with private, decodable MIME', async () => {
  const calls = [];
  const gmail = createGmail({ fetchImpl: async (...args) => { calls.push(args); return draftResponse(); } });
  assert.deepEqual(await gmail.draft('oauth-token', message), { id: 'r-123', messageId: 'm-456' });
  assert.equal(calls.length, 1);
  const [[url, init]] = calls;
  assert.equal(url, created);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(new Headers(init.headers).get('authorization'), 'Bearer oauth-token');
  assert.ok(init.body instanceof ReadableStream, 'a string or Blob body could be replayed by Node fetch on HTTP 421');
  assert.equal(init.duplex, 'half');
  const wire = await new Response(init.body).text();
  assert.equal(Number(new Headers(init.headers).get('content-length')), Buffer.byteLength(wire));
  const raw = JSON.parse(wire).message.raw;
  assert.match(raw, /^[a-z0-9_-]+$/i);
  checkMessage(Buffer.from(raw, 'base64url').toString('ascii'));
});

test('upload initiation is an authenticated PUT for the existing draft, without file data', async () => {
  const calls = [];
  const gmail = createGmail({ origin: 'https://app.example.org', fetchImpl: async (...args) => { calls.push(args); return new Response(null, { headers: { Location: session } }); } });
  assert.deepEqual(await gmail.beginAttachmentUpload('oauth-token', 'r-123'), { uploadUrl: session });
  assert.equal(calls.length, 1);
  const [[url, init]] = calls;
  assert.equal(url, `https://gmail.googleapis.com${draftPath}?uploadType=resumable`);
  assert.equal(init.method, 'PUT');
  assert.equal(init.redirect, 'error');
  const headers = new Headers(init.headers);
  assert.equal(headers.get('x-upload-content-type'), 'message/rfc822');
  assert.equal(headers.get('origin'), 'https://app.example.org');
  assert.equal(headers.get('authorization'), 'Bearer oauth-token');
  assert.ok(!init.body);
});

test('browser PUT sends complete RFC822 plus the selected files, with no browser credentials', async t => {
  const bytes = Uint8Array.from({ length: 32_000 }, (_, i) => (23 * i) % 256);
  const name = 'অনুশীলন (café).bin';
  const files = Object.freeze([new File([bytes], name, { type: 'application/octet-stream' }), new File([''], 'notes.txt')]);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (...args) => { calls.push(args); return draftResponse(); });
  assert.deepEqual(await uploadAttachments(session, message, files), { messageId: 'm-456' });
  assert.equal(calls.length, 1);
  const [[url, init]] = calls;
  assert.equal(url, session);
  assert.equal(init.method, 'PUT');
  assert.equal(init.credentials, 'omit');
  assert.equal(init.redirect, 'error');
  const headers = new Headers(init.headers);
  assert.equal(headers.get('authorization'), null);
  assert.equal(headers.get('content-type'), 'message/rfc822');
  const raw = await new Response(init.body).text();
  const root = checkMessage(raw, true);
  assert.equal(root.type, 'multipart/mixed');
  assert.equal(root.parts.length, 3);
  const file = root.parts[1];
  assert.deepEqual(file.bytes, Buffer.from(bytes));
  assert.deepEqual(root.parts[2].bytes, Buffer.alloc(0));
  assert.match(file.headers['content-disposition'], /^attachment;/);
  assert.equal(decodeURIComponent(file.headers['content-disposition'].match(/filename\*=UTF-8''([^; ]+)/i)[1]), name);
});

test('getMessageId reads only the existing draft and its message ID', async () => {
  let calls = 0;
  const gmail = createGmail({ fetchImpl: async (url, init) => {
    calls++;
    const target = new URL(url);
    assert.equal(target.origin + target.pathname, `${created}/r-123`);
    assert.equal(target.searchParams.get('format'), 'minimal');
    assert.equal(target.searchParams.get('fields'), 'id,message(id)');
    assert.equal(init.method, 'GET');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer tok');
    return draftResponse();
  } });
  assert.equal(await gmail.getMessageId('tok', 'r-123'), 'm-456');
  await assert.rejects(gmail.getMessageId('tok', '../r-123'));
  assert.equal(calls, 1);
});

test('draft classifies only definitive provider refusals as not created', async () => {
  for (const [status, definitive] of [[400, true], [403, true], [429, true], [408, false], [500, false], [200, false], [0, false]]) {
    const gmail = createGmail({ fetchImpl: async () => {
      if (!status) throw new TypeError('Network failure');
      return new Response('{}', { status });
    } });
    await assert.rejects(gmail.draft('tok', message), error => (error.notCreated === true) === definitive);
  }
});

test('draft marks local failures as not created, before transmit', async () => {
  let calls = 0;
  const gmail = createGmail({fetchImpl: async () => { calls++; return draftResponse(); }});
  await assert.rejects(gmail.draft('', message), {notCreated: true});
  await assert.rejects(gmail.draft('tok', { ...message, subject: 'bad\nheader' }), {notCreated: true});
  await assert.rejects(gmail.draft('tok', { ...message, text: '\n'.repeat(530_000) }), {notCreated: true});
  assert.equal(calls, 0);
});

test('each server fetch has a deadline; network errors omit tokens and upload URLs', async t => {
  const secrets = 'private-oauth-access-token';
  let signals = [];
  const unavailable = async (_url, init) => { signals.push(init.signal); throw new Error(secrets); };
  const gmail = createGmail({fetchImpl: unavailable});
  for (const operation of [() => gmail.draft(secrets, message), () => gmail.beginAttachmentUpload(secrets, 'r-123'), () => gmail.getMessageId(secrets, 'r-123')]) {
    await assert.rejects(operation(), e => !e.message.includes(secrets) && !e.notCreated);
  }
  assert.equal(signals.length, 3);
  assert.ok(signals.every(signal => signal instanceof AbortSignal));
  t.mock.method(globalThis, 'fetch', async url => { throw new Error(`Failed at ${url}`); });
  await assert.rejects(uploadAttachments(session, message, [new File([], 'one.txt')]), e => !e.message.includes('secret-session'));
});

test('invalid mail headers, addresses, draft IDs, and tokens fail before network I/O', async () => {
  let calls = 0;
  const gmail = createGmail({ fetchImpl: async () => { calls++; return draftResponse(); } });
  for (const owner of ['bad..dots@example.org', 'a@-bad.com', 'a@example..com', 'multi@example.org,other@example.net', 'trailing@example.net\n']) {
    await assert.rejects(gmail.draft('tok', { ...message, owner }));
  }
  for (const changes of [{ subject: 'ok\r\nX-Header: no' }, { recipients: ['a@b.c\nCc: bad@test.org'] }, { recipients: Array(501).fill('a@example.org') }]) {
    await assert.rejects(gmail.draft('tok', { ...message, ...changes }));
  }
  for (const id of ['', '..', 'a/b', 'r-123?send=true']) await assert.rejects(gmail.beginAttachmentUpload('tok', id));
  await assert.rejects(gmail.draft('tok\r\nBad: token', message));
  assert.equal(calls, 0);
});

test('both ends reject unsafe, missing, or unscoped session URLs', async t => {
  let browserCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => { browserCalls++; return draftResponse(); });
  for (const location of [null, 'not a URL', session.replace('https:', 'http:'), session.replace('.com/', '.com.evil.test/'),
    session.replace('www.', 'user@www.'), session.replace('.com/', '.com:8443/'), session + '#fragment',
    session.split('&')[0], session + '&access_token=token', session.replace('gmail/v1', 'drive/v3')]) {
    const gmail = createGmail({ fetchImpl: async () => new Response(null, { headers: location ? { Location: location } : {} }) });
    await assert.rejects(gmail.beginAttachmentUpload('tok', 'r-123'));
    await assert.rejects(uploadAttachments(location, message, [new File(['x'], 'name.txt')]));
  }
  const mismatch = createGmail({ fetchImpl: async () => new Response(null, { headers: { Location: session.replace('r-123', 'different') } }) });
  await assert.rejects(mismatch.beginAttachmentUpload('tok', 'r-123'));
  assert.equal(browserCalls, 0);
});

test('rejects oversized total payloads, excess files, and unsafe file headers before reads or PUT', async t => {
  let puts = 0, reads = 0;
  t.mock.method(globalThis, 'fetch', async () => { puts++; return draftResponse(); });
  class TrackedFile extends File { async arrayBuffer() { reads++; return super.arrayBuffer(); } }
  const file = new TrackedFile(['content'], 'ok');
  const over = new TrackedFile([new Uint8Array(18 * 1024 * 1024 - message.bannerBytes.length)], 'large');
  for (const files of [Array(16).fill(file), [file, over], [file, new TrackedFile(['x'], 'résumé\r\nCc: bad')]]) {
    await assert.rejects(uploadAttachments(session, message, files));
  }
  const gmail = createGmail({ fetchImpl: async () => { puts++; return draftResponse(); } });
  await assert.rejects(gmail.draft('tok', { ...message, bannerBytes: new Uint8Array(18 * 1024 * 1024) }));
  assert.equal(puts, 0);
  assert.equal(reads, 0);
});

test('an upload acknowledgement for another draft cannot confirm this upload', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ id: 'other-draft', message: { id: 'some-message' } }));
  await assert.rejects(uploadAttachments(session, message, [new File(['keep'], 'one.txt')]));
});

test('exactly 15 files at the aggregate 18 MiB boundary fit the encoded upload', async t => {
  const payload = { ...message, text: 'x', html: '<b>x</b>' };
  const remaining = 18 * 1024 * 1024; // selected file bytes, independent of the generated email
  const files = [...Array(14)].map((_, i) => new File([], `${i}.txt`));
  files.push(new File([new Uint8Array(remaining)], 'full.bin'));
  t.mock.method(globalThis, 'fetch', async (_url, {body}) => {
    assert.ok(body.size > 18 * 1024 * 1024 && body.size < 25 * 1024 * 1024);
    return draftResponse();
  });
  assert.deepEqual(await uploadAttachments(session, payload, files), {messageId: 'm-456'});
});

test('Gmail failures do not retry or report success; selected files remain available', async t => {
  const files = [new File(['keep me'], 'one.txt')];
  let calls = 0;
  const responses = [new Response('private details', { status: 403 }), Response.json({ id: 'draft-only' }), draftResponse()];
  t.mock.method(globalThis, 'fetch', async () => responses[calls++]);
  await assert.rejects(uploadAttachments(session, message, files), error => !error.message.includes('private details'));
  await assert.rejects(uploadAttachments(session, message, files));
  assert.equal(calls, 2);
  assert.equal(await files[0].text(), 'keep me');
  assert.deepEqual(await uploadAttachments(session, message, files), { messageId: 'm-456' });
  let creates = 0;
  const gmail = createGmail({ fetchImpl: async () => { creates++; return new Response(null, { status: 503 }); } });
  await assert.rejects(gmail.draft('tok', message));
  assert.equal(creates, 1);
});

// Seen live (2026-11-29): Gmail's resumable Location carries session_crd as well as upload_id.
test('the session URL Gmail returns today, with session_crd, is accepted at both ends', async () => {
  const real = `https://gmail.googleapis.com${draftPath}?uploadType=resumable&upload_id=secret-session&session_crd=abc123`;
  const gmail = createGmail({ origin: 'https://app.example.org', fetchImpl: async () => new Response(null, { headers: { Location: real } }) });
  assert.deepEqual(await gmail.beginAttachmentUpload('oauth-token', 'r-123'), { uploadUrl: real });
  assert.equal(validateUploadUrl(real, 'r-123'), real);
  for (const bad of [real + '&session_crd=again', real + '&other=1', real.replace('session_crd=abc123', 'session_crd=')]) {
    assert.throws(() => validateUploadUrl(bad, 'r-123'), /valid draft upload session/);
  }
});

test('without banner bytes the draft has only the text and HTML bodies, nothing embedded', async () => {
  const { bannerBytes, ...plain } = message;
  const mime = await (await buildMime({ ...plain, html: '<p>Hi <img src="https://example.org/live.jpg"></p>' })).text();
  assert.doesNotMatch(mime, /multipart\/related|Content-ID|image\/jpeg/);
  assert.match(mime, /multipart\/alternative/);
});
