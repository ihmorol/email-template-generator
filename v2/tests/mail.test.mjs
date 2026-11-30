import test from 'node:test';
import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { buildMail, checkEmails, parseInvite, sampleEmail } from '../backend/mail.cjs';

const batch = 'Writing Saturday';
const visible = html => html.slice(html.indexOf('<table')); // after the hidden notification line
const start = '2999-12-01T20:00';
const auto = { batch, type: 'live', source: 'zoom', title: 'Class 2', start, minutes: '90' };
const testRoom = { ...auto, type: 'test', where: 'zoom' };
const notice = { batch, type: 'message', title: 'News', message: 'Hello' };
const resources = { batch, type: 'resources', title: 'Practice pack' };
const file = { name: 'Task <2>.pdf', size: 2621440, mime: 'application/pdf' };
const meeting = { id: 84512349876, password: 'ab<&', join_url: 'https://zoom.us/j/84512349876?pwd=x&y=1' };
const row = { ID: 'row-42', Batch: batch, Type: 'test', Title: 'Mock 3', Start: start,
  'Planned min': 90, 'Meeting ID': '84512349876', Link: meeting.join_url, Passcode: meeting.password };
const reminder = { batch, type: 'reminder', classId: 'row-42' };
const inv = 'Topic: Writing <2>\r\nTime: Friday 8 PM\r\nJoin Zoom Meeting\n' + meeting.join_url + '\nMeeting ID: 845 1234 9876\nPassword: ab<&';

test('batch email paste handles glued addresses, display names, duplicates and bad addresses', () => {
  assert.deepEqual(checkEmails('Ana <ana @ gmail.com>\nmailto:ANA@gmail.com; x@yahoo.comy@du.ac.bd, broken@z'), {
    emails: ['ana@gmail.com', 'x@yahoo.com', 'y@du.ac.bd'], skipped: ['broken@z']
  });
  assert.throws(() => checkEmails('x'.repeat(1_000_000)));
});

test('invitation parsing preserves display text and query parameters without inventing missing fields', () => {
  assert.deepEqual(parseInvite(inv), { link: meeting.join_url, meetingId: '845 1234 9876', passcode: 'ab<&', topic: 'Writing <2>', time: 'Friday 8 PM' });
  assert.equal(parseInvite('javascript:alert(1)').link, '');
});

for (const type of ['live', 'recorded', 'test', 'reminder', 'resources', 'noclass', 'message']) {
  test(`${type} sample uses its existing local JPEG`, async () => {
    const banner = type === 'message' ? 'notice' : type;
    const html = sampleEmail(type);
    assert.ok(html.includes(`src="/v2/assets/${banner}.jpg"`));
    await access(new URL(`../../apps-script/assets/${banner}.jpg`, import.meta.url));
    assert.doesNotMatch(html, /data:image|cid:banner|>Download<|Files open in Google Drive/i);
  });
}

for (const form of [auto, testRoom]) {
  test(`${form.type} preview is side-effect-free; real mode awaits one meeting and logs its actual details`, async () => {
    const calls = [];
    const createMeeting = async (...args) => { calls.push(args); return meeting; };
    const options = { createMeeting, bannerBase: 'https://mail.example.org/v2/assets/' };
    const preview = await buildMail(form, options);
    assert.equal(calls.length, 0);
    assert.equal(preview.history.Link, '');
    assert.ok(preview.html.includes(`src="/v2/assets/${form.type}.jpg"`));
    assert.ok(preview.copyHtml.includes(`src="https://mail.example.org/v2/assets/${form.type}.jpg"`));
    const actual = await buildMail(form, { ...options, real: true });
    assert.deepEqual(calls, [[form.title, start, 90]]);
    assert.equal(actual.kind, form.type);
    assert.equal(actual.banner, form.type);
    // Real emails link the banner (the server passes a public HTTPS base); nothing is embedded.
    assert.ok(actual.html.includes(`src="https://mail.example.org/v2/assets/${form.type}.jpg"`));
    assert.doesNotMatch(actual.html, /cid:/);
    assert.match(actual.html, /href="https:\/\/zoom\.us\/j\/84512349876\?y=1"/); // passcode typed, not in the link
    assert.doesNotMatch(actual.html + actual.text, /pwd=/);
    assert.match(actual.text, /Passcode: ab<&/);
    assert.equal(actual.subject, `${form.type === 'test' ? 'Mock test' : 'Live class'} · Class 2 · Sun 1 Dec, 8:00 PM [Rimons IELTS]`);
    assert.deepEqual(actual.history, { Batch: batch, Type: form.type, Title: form.title,
      Start: start, 'Planned min': 90, 'Meeting ID': '84512349876', Link: meeting.join_url, Passcode: meeting.password });
    assert.deepEqual(JSON.parse(JSON.stringify(actual.history)), actual.history);
  });
}

test('pasted live invites, pasted recordings, selected recordings and external tests need no meeting service', async () => {
  const opts = { real: true, createMeeting: assert.fail };
  for (const type of ['live', 'recorded']) {
    const mail = await buildMail({ batch, type, source: 'paste', invite: inv }, opts);
    assert.equal(mail.history.Title, 'Writing <2>');
    assert.equal(mail.history.Link, meeting.join_url);
    assert.match(mail.html, /Writing &lt;2&gt;/);
    assert.match(mail.text, /Passcode: ab<&/);
  }
  const rec = { title: 'Listening', link: 'https://zoom.us/rec/share/example', start: '2026-01-01T20:00', minutes: 88, passcode: 'listen' };
  const recording = await buildMail({ batch, type: 'recorded', source: 'zoom', rec }, opts);
  assert.equal(recording.history['Actual min'], 88);
  assert.equal(recording.subject, 'Recording · Listening [Rimons IELTS]');
  assert.match(recording.text, /Watch the recording: https:\/\/zoom.us\/rec\/share\/example/);
  const external = await buildMail({ ...testRoom, where: 'link', testLink: 'http://example.org/mock' }, opts);
  assert.equal(external.history.Link, 'http://example.org/mock');
  assert.match(external.text, /Open the test: http:\/\/example.org\/mock/);
  assert.match(external.html, /Before the test/);
});

test('class and resource links sit behind buttons, never as visible text to copy', async () => {
  const hidden = html => html.replace(/href="[^"]*"/g, '');
  const live = await buildMail(auto, { real: true, createMeeting: async () => meeting });
  const resource = await buildMail({ ...resources, links: ['http://example.org/notes?a=1&b=2'] });
  for (const html of [live.html, live.copyHtml]) assert.doesNotMatch(hidden(html), /zoom\.us\/j/);
  for (const html of [resource.html, resource.copyHtml]) assert.doesNotMatch(hidden(html), /example\.org\/notes/);
  assert.match(live.html, /href="https:\/\/zoom.us\/j\/84512349876/);
});

test('the whole email card is one link for classes; resources keep their own Open links', async () => {
  const live = await buildMail(auto, { real: true, createMeeting: async () => meeting });
  const card = live.html.split('<a href="https://www.rimonsielts.com/')[0];
  assert.equal((card.match(/<a /g) || []).length, 1);
  assert.match(card, /<a href="https:\/\/zoom.us\/j\/84512349876\?y=1" style="display:block/);
  assert.match(card, /Join the class/);
  const resource = await buildMail({ ...resources, links: ['https://example.org/a'] });
  assert.equal((resource.html.split('<a href="https://www.rimonsielts.com/')[0].match(/<a /g) || []).length, 1);
});

test('an untitled class or test is named by its kind, not by a batch counter', async () => {
  for (const [type, name] of [['live', 'Live class'], ['test', 'Mock test']]) {
    const calls = [];
    const mail = await buildMail({ ...auto, type, title: '' }, { real: true, createMeeting: async (...a) => { calls.push(a); return meeting; } });
    assert.equal(mail.history.Title, name);
    assert.equal(mail.subject, `${name} · Sun 1 Dec, 8:00 PM [Rimons IELTS]`);
    assert.equal(calls[0][0], name);
  }
  const rec = { title: 'Listening Part 3', link: 'https://zoom.us/rec/share/example' };
  assert.equal((await buildMail({ batch, type: 'recorded', source: 'zoom', title: '', rec })).history.Title, 'Listening Part 3');
});

test('classes and tests show the day with a start-to-end time, and an untitled one does not repeat its kind', async () => {
  const opts = { real: true, createMeeting: async () => meeting };
  const live = await buildMail({ ...auto, title: '', minutes: '90' }, opts);
  assert.match(live.text, /^Live class\nSun, 1 Dec · 8:00 – about 9:30 PM \(Bangladesh time\)/); // a class may run longer
  assert.doesNotMatch(live.html, /Live class &middot;/);
  // The HTML shows the start as a calendar tile plus a large start time, once.
  const block = live.html.slice(live.html.indexOf('data-when'));
  assert.match(block, /data-when[\s\S]*>Dec<[\s\S]*>1<[\s\S]*>Sun<[\s\S]*>8:00 PM<[\s\S]*>Sunday &middot; Bangladesh time<[\s\S]*align="right"[\s\S]*>1 h 30 min\+<[\s\S]*>until about 9:30 PM</);
  assert.equal(live.html.split('8:00 PM').length - 1, 1, 'the start time appears once in the HTML');
  const late = await buildMail({ ...testRoom, start: '2999-12-01T23:00', minutes: '120' }, opts);
  assert.match(late.text, /Sun, 1 Dec · 11:00 PM – about 1:00 AM \(Bangladesh time\)/);
  assert.match(late.html, />11:00 PM<[\s\S]*until about 1:00 AM next day/);
  assert.doesNotMatch(late.html, /Mock test &middot; Sun/); // the line under the title names the kind only
});

test('a reminder and the samples show the same when-block as the class', async () => {
  for (const kind of ['live', 'reminder', 'test']) assert.match(sampleEmail(kind), /data-when[\s\S]*>8:00 PM</, kind);
  assert.match(sampleEmail('noclass'), /data-when[\s\S]*>Back on /);
  for (const kind of ['recorded', 'resources', 'message']) assert.doesNotMatch(sampleEmail(kind), /data-when/, kind);
});

test('a reminder reuses only an ongoing or upcoming live class or test in the selected batch', async () => {
  const mail = await buildMail(reminder, { real: true, classes: [row], createMeeting: assert.fail });
  assert.match(mail.subject, /^Reminder · Mock 3 · /);
  assert.match(mail.text, /Open the test:/);
  assert.match(mail.text, /Meeting ID: 845 1234 9876/);
  assert.equal(mail.history.Note, 'row-42');
  for (const change of [{ Batch: 'Other' }, { Type: 'recorded' }, { Start: '2020-01-01T08:00' }, { ID: 'other' }, { Link: 'data:text/html,x' }]) {
    await assert.rejects(buildMail(reminder, { classes: [{ ...row, ...change }] }));
  }
});

test('attachments show escaped names and size, never file buttons; only explicit links get Open', async () => {
  const onlyFile = await buildMail({ ...resources, files: [file] });
  for (const html of [onlyFile.html, onlyFile.copyHtml]) {
    assert.match(html, /Task &lt;2&gt;\.pdf/);
    assert.match(html, /2\.5 MB/);
    assert.match(html, /attach/i);
    assert.doesNotMatch(html, />Open<|>Download<|drive\.google|href="(?:undefined|#|)"/i);
  }
  assert.match(onlyFile.text, /Task <2>\.pdf/);
  assert.doesNotMatch(onlyFile.text, /undefined|drive\.google/);
  assert.equal(onlyFile.history.Link, '');
  const both = await buildMail({ ...resources, files: [file], links: ['http://example.org/notes?a=1&b=2'] });
  assert.match(both.html, /href="http:\/\/example.org\/notes\?a=1&amp;b=2"/);
  assert.equal((both.html.match(/>Open</g) || []).length, 1);
  assert.match(both.text, /http:\/\/example.org\/notes\?a=1&b=2/);
});

test('notice escapes markup, preserves lines, and links only safe web URLs', async () => {
  const mail = await buildMail({ ...notice, title: 'A & B', message: '<img src=x>\nhttps://example.org/?a=1&b=2 javascript:alert(1) https://user:pw@example.org/' });
  assert.equal(mail.subject, 'Notice · A & B [Rimons IELTS]');
  assert.equal(mail.banner, 'notice');
  assert.match(mail.html, /A &amp; B/);
  assert.match(mail.html, /&lt;img src=x&gt;<br>/);
  assert.match(mail.html, /href="https:\/\/example.org\/\?a=1&amp;b=2"/);
  assert.doesNotMatch(mail.html, /href="(?:javascript|https:\/\/user:pw)|<img src=x>/);
  assert.match(mail.text, /<img src=x>\nhttps:/);
});

test('no-class notices describe the inclusive break and log its return date', async () => {
  const mail = await buildMail({ batch, type: 'noclass', from: '2026-12-01', back: '2026-12-04', reason: 'Holiday', note: 'Rest well' });
  assert.equal(mail.subject, 'No class · Tue 1 Dec – Thu 3 Dec · Holiday [Rimons IELTS]');
  assert.match(mail.text, /Classes start again on Fri, 4 Dec/);
  assert.equal(mail.history.Note, 'back 2026-12-04');
});

test('an HTTP development origin still gets a local preview and an HTTPS copy banner', async () => {
  const mail = await buildMail(notice, { bannerBase: 'http://localhost:3000/v2/assets' });
  assert.match(mail.html, /src="\/v2\/assets\/notice\.jpg"/);
  assert.match(mail.copyHtml, /src="https:\/\/localhost:3000\/v2\/assets\/notice\.jpg"/);
});

test('attachment metadata obeys the V2 file count and total byte budget', async () => {
  for (const files of [Array(16).fill({ ...file, size: 0 }), Array(8).fill(file), [{ ...file, size: '10' }]]) {
    await assert.rejects(buildMail({ ...resources, files }));
  }
});

test('rejects malformed, unsafe or oversized fields before calling createMeeting', async () => {
  const calls = [];
  const opts = { real: true, createMeeting: async (...args) => { calls.push(args); return meeting; } };
  for (const form of [
    { ...auto, title: 'Hello\r\nBcc: nobody@example.org' }, { ...auto, start: '2999-02-29T09:00' },
    { ...auto, minutes: -1 }, { ...auto, tip: 'x'.repeat(100_000) }, { ...notice, batch: '' },
    { ...notice, type: '__proto__' }, { ...notice, message: {} }, { ...notice, message: 'x'.repeat(100_000) },
    { batch, type: 'noclass', from: '2026-04-31', back: '2026-05-01' },
    { batch, type: 'noclass', from: '2026-11-03', back: '2026-11-02' },
    { ...testRoom, where: 'link', testLink: 'javascript:alert(1)' },
    { ...auto, source: 'paste', invite: 'Join here: data:text/html,hello' },
    { batch, type: 'recorded', source: 'zoom', rec: { title: 'Bad', link: 'https:///bad' } },
    { ...resources, links: ['//evil.example'] }, { ...resources, links: ['https://user@example.org/x'] },
    { ...resources, links: Array(1000).fill('https://example.org') }, { ...resources, files: [] },
    { ...resources, files: [{ ...file, size: -1 }] }, { ...resources, files: [{ ...file, size: 100_000_000 }] },
    { ...resources, files: [{ ...file, data: 'base64' }] }, { ...resources, files: [{ ...file, open: 'javascript:alert(1)' }] }
  ]) await assert.rejects(buildMail(form, opts));
  for (const bannerBase of ['//external.example/', 'javascript:alert(1)', 'https://example.org//evil.example/']) {
    await assert.rejects(buildMail(auto, { ...opts, bannerBase }));
  }
  assert.deepEqual(calls, []);
  await assert.rejects(buildMail(auto, { real: true }));
  await assert.rejects(buildMail(auto, { real: true, createMeeting: async () => ({ ...meeting, join_url: 'javascript:bad' }) }));
});

test('a reminder note says when relative to today; the when-block carries the clock time', async () => {
  const at = new Date(Date.now() + 6 * 3600e3 + 26 * 3600e3).toISOString().slice(0, 10) + 'T20:00'; // tomorrow or the day after, Dhaka
  const classes = [{ Batch: batch, ID: 'c1', Type: 'live', Start: at, 'Planned min': '90', Title: 'Speaking', Link: 'https://zoom.us/j/1', 'Meeting ID': '84512349876', Passcode: 'x' }];
  const m = await buildMail({ batch, type: 'reminder', classId: 'c1' }, { classes });
  assert.match(m.subject, /^Reminder · Speaking · (?:tomorrow|[A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2}), 8:00 PM \[Rimons IELTS\]$/); // the inbox line keeps the time
  assert.equal(visible(m.html).split('8:00 PM').length - 1, 1, 'the clock time appears once in the visible email');
  assert.match(m.html, /data-when/);
});

test('the dark theme recolours only the email design; your words and the blue button stay as they are', async () => {
  const form = { batch, type: 'message', title: 'Fees', message: 'Pay #FFFFFF color:#0A1226 by Friday https://example.com/pay' };
  const light = await buildMail(form), same = await buildMail({ ...form, theme: 'light' }), dark = await buildMail({ ...form, theme: 'dark' });
  assert.equal(same.html, light.html); // light is the default and unchanged
  assert.notEqual(dark.html, light.html);
  assert.match(dark.html, /background:#151C2E/); // dark card
  assert.doesNotMatch(dark.html, /style="[^"]*(?:background:#FFFFFF|color:#0A1226)/); // no light card or dark-on-dark text left
  assert.match(dark.html, /Pay #FFFFFF color:#0A1226 by Friday/); // the teacher's text is untouched
  assert.equal(dark.text, light.text); // plain text has no theme
  assert.equal(dark.subject, light.subject);
  const live = sampleEmail('live', 'dark');
  assert.match(live, /background:#2563EB/); // the button keeps its blue
  assert.equal(sampleEmail('live'), sampleEmail('live', 'light'));
  await assert.rejects(buildMail({ ...form, theme: 'sepia' }), /theme/i);
});

test('a no-class email shows the day classes come back as the when-block', async () => {
  const m = await buildMail({ batch, type: 'noclass', from: '2999-11-30', back: '2999-12-02', reason: 'Holiday' });
  assert.match(m.html, /data-when[\s\S]*>Dec<[\s\S]*>2<[\s\S]*>Back on [A-Z][a-z]+day<[\s\S]*After 2 days without class</);
  assert.doesNotMatch(visible(m.html), /Classes start again on/); // the blue note is replaced (the hidden notification line may say it)
  assert.match(m.text, /Classes start again on/); // plain text unchanged
});

test('subjects follow one short pattern, and a long title is cut at a word', async () => {
  const long = 'Reading class 2- true false not given master class link with extra practice and answers';
  const rec = await buildMail({ batch, type: 'recorded', source: 'zoom', title: '', rec: { title: long, link: 'https://zoom.us/rec/share/x' } });
  assert.ok(rec.subject.length <= "Recording · ".length + 61 + " [Rimons IELTS]".length, rec.subject); // 60 characters of title plus …
  assert.match(rec.subject, /^Recording · Reading class 2- true false not given master class link with… \[Rimons IELTS\]$/);
  const one = await buildMail({ batch, type: 'noclass', from: '2026-12-01', back: '2026-12-02', reason: '' });
  assert.equal(one.subject, 'No class · Tue 1 Dec [Rimons IELTS]');
  for (const m of [rec, one]) assert.doesNotMatch(m.subject, /Bangladesh time|\| |20\d\d/);
});

// The first text in the email is what Gmail shows in notifications and the inbox list.
const preview = html => (html.match(/<div data-preview[^>]*>([^<]*)</) || [])[1];
test('every email starts with one hidden sentence for notifications, then filler so the design text stays out', async () => {
  const opts = { real: true, createMeeting: async () => meeting };
  const live = await buildMail({ ...auto, title: 'Speaking part 2', minutes: '90' }, opts);
  assert.equal(preview(live.html), 'Speaking part 2 · Sun 1 Dec, 8:00 – about 9:30 PM. Join the live class on Zoom from this email.');
  assert.match(live.html, /<div data-preview style="display:none;[^"]*">/);
  assert.ok(live.html.indexOf('data-preview') < live.html.indexOf('data-when'), 'the sentence comes before the date tile');
  const msg = await buildMail({ batch, type: 'message', title: 'Fees <b>', message: 'Pay by 5 December.\nThanks' });
  assert.equal(preview(msg.html), 'Fees &lt;b&gt;: Pay by 5 December. Thanks'); // escaped, one line
  const off = await buildMail({ batch, type: 'noclass', from: '2999-12-01', back: '2999-12-03', reason: 'Exam week' });
  assert.equal(preview(off.html), 'No class Sun 1 Dec – Mon 2 Dec (Exam week). Classes start again on Tue 3 Dec.');
  for (const kind of ['live', 'recorded', 'reminder', 'test', 'resources', 'noclass', 'message']) assert.ok(preview(sampleEmail(kind)), kind);
});

test('a recording names its length, not when it was recorded', async () => {
  const rec = { title: 'Reading class 2', link: 'https://zoom.us/rec/share/x', start: '2026-11-20T21:56', minutes: 121 };
  const m = await buildMail({ batch, type: 'recorded', source: 'zoom', title: '', rec });
  assert.doesNotMatch(m.html, /data-when|9:56|20 Nov/);
  assert.match(m.html, /Class recording &middot; 2 h 1 min/);
  assert.equal(preview(m.html), 'The recording of Reading class 2 is ready (2 h 1 min). Watch it from this email.');
});

test('no-class reasons include the common ones and stand out in the email', async () => {
  for (const reason of ['Holiday', 'Eid holiday', 'Exam week', 'Break', 'Teacher unwell', 'Internet or power issue', 'Class cancelled']) {
    const m = await buildMail({ batch, type: 'noclass', from: '2999-12-01', back: '2999-12-02', reason });
    assert.match(m.html, new RegExp('<span data-reason style="[^"]*background:#FEF3E2;[^"]*color:#92400E[^"]*">' + reason + '</span>'));
  }
  await assert.rejects(buildMail({ batch, type: 'noclass', from: '2999-12-01', back: '2999-12-02', reason: 'Because' }), /reason/);
});

test('emails fit phones: a full document with a phone stylesheet, and key text never breaks', async () => {
  const opts = { real: true, createMeeting: async () => meeting, bannerBase: 'https://mail.example.org/v2/assets' };
  const m = await buildMail({ ...auto, minutes: '90' }, opts);
  assert.match(m.html, /^<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>@media only screen and \(max-width:480px\)\{/);
  assert.match(m.html, /<body style="margin:0;padding:0"><div data-preview/); // the notification line stays first
  assert.match(m.html, /class="w-side"/); // the length column that moves under the time on phones
  assert.match(m.html, /class="w-big" style="[^"]*white-space:nowrap[^"]*">8:00 PM</);
  assert.match(m.html, /white-space:nowrap[^"]*">Meeting ID</);
  const preview = await buildMail({ ...auto, minutes: '90' }, { ...opts, real: false });
  assert.match(preview.html, /^<style>@media only screen and \(max-width:480px\)/); // the page preview behaves the same
});

test('students type or paste the meeting passcode: it is shown, easy to select, and kept out of every Zoom link', async () => {
  const invite = 'Join Zoom Meeting\nhttps://us06web.zoom.us/j/81234567890?pwd=SECRET\nMeeting ID: 812 3456 7890\nPasscode: 640645';
  const pasted = await buildMail({ batch, type: 'live', source: 'paste', invite });
  assert.match(pasted.html, /href="https:\/\/us06web\.zoom\.us\/j\/81234567890"/);
  assert.match(pasted.html, /user-select:all[^"]*">640645</); // one tap selects the whole passcode
  assert.doesNotMatch(pasted.html + pasted.text, /pwd=|SECRET/);
  // No passcode in the invitation: the link keeps it, or students could not join at all.
  const noCode = await buildMail({ batch, type: 'live', source: 'paste', invite: 'https://us06web.zoom.us/j/81234567890?pwd=SECRET' });
  assert.match(noCode.html, /pwd=SECRET/);
  // A reminder reuses the saved class link: same rule.
  const at = new Date(Date.now() + 6 * 3600e3 + 26 * 3600e3).toISOString().slice(0, 10) + 'T20:00';
  const classes = [{ Batch: batch, ID: 'c1', Type: 'live', Start: at, 'Planned min': '60', Title: 'Speaking', Link: 'https://zoom.us/j/84512349876?pwd=SECRET', 'Meeting ID': '84512349876', Passcode: '12345678' }];
  const reminder = await buildMail({ batch, type: 'reminder', classId: 'c1' }, { classes });
  assert.doesNotMatch(reminder.html + reminder.text, /pwd=|SECRET/); assert.match(reminder.html, />12345678</);
  // An outside test link is not a Zoom link: untouched.
  const outside = await buildMail({ batch, type: 'test', title: 'Mock', start: '2999-12-01T20:00', minutes: '120', where: 'link', testLink: 'https://example.com/mock?pwd=keep' }, { real: true });
  assert.match(outside.html, /pwd=keep/);
});

test('on phones the length is one line under the time, in the same style, not a separate block', async () => {
  const m = await buildMail({ ...auto, start: '2999-12-01T23:15', minutes: '90' }, { real: true, createMeeting: async () => meeting, bannerBase: 'https://mail.example.org/v2/assets' });
  // Two rows that line up on wide screens: time | length, then day and zone | end time.
  assert.match(m.html, />11:15 PM<\/div><div[^>]*>Sunday &middot; Bangladesh time<\/div><\/td><td class="w-side"/);
  assert.match(m.html, /<div class="w-len"[^>]*>1 h 30 min\+<span class="w-sep" style="display:none">/);
  assert.match(m.html, /<div class="w-until"[^>]*>until about 12:45 AM next day</);
  // Phones: both parts sit inline on one line, joined by the separator.
  assert.match(m.html, /\.w-side div\{display:inline!important\}/);
  assert.match(m.html, /\.w-sep\{display:inline!important\}/);
  assert.doesNotMatch(m.html, /any time/);
});

test('a class length always shows "+" and an "about" end, since a class can run longer; a recording keeps its exact length', async () => {
  const m = await buildMail({ ...auto, minutes: '60' }, { real: true, createMeeting: async () => meeting });
  assert.match(m.html, />1 h\+<span/);
  assert.match(m.html, /until about 9:00 PM/);
  const rec = await buildMail({ batch, type: 'recorded', source: 'zoom', title: '', rec: { title: 'Listening', link: 'https://zoom.us/rec/share/x', start: '2026-11-20T20:00', minutes: 112 } });
  assert.doesNotMatch(rec.html, /\+<|about/);
});

test('an automatic title is not repeated in the subject: no second kind name or date', async () => {
  const opts = { real: true, createMeeting: async () => meeting };
  const live = await buildMail({ ...auto, title: 'Live Class · Batch 82 · 8 PM, 1 Dec [Rimons IELTS]' }, opts);
  assert.equal(live.subject, 'Live Class · Batch 82 · 8 PM, 1 Dec [Rimons IELTS]');
  const rec = await buildMail({ batch, type: 'recorded', source: 'zoom', title: 'Class Recording · Batch 82 · 29 Nov [Rimons IELTS]', rec: { title: 'Zoom name', link: 'https://zoom.us/rec/share/x' } });
  assert.equal(rec.subject, 'Class Recording · Batch 82 · 29 Nov [Rimons IELTS]');
  // The email shows the title without the tag; only the subject carries it.
  assert.match(rec.html, /class="e-title"[^>]*>Class Recording · Batch 82 · 29 Nov</);
  for (const m of [live, rec]) { assert.doesNotMatch(m.html, /\[Rimons IELTS\]/); assert.doesNotMatch(m.text, /\[Rimons IELTS\]/); }
  const note = await buildMail({ batch, type: 'message', title: 'Class Time Changed · Batch 82 · 30 Nov [Rimons IELTS]', message: 'Our class moves to Friday.' });
  assert.equal(note.subject, 'Notice · Class Time Changed · Batch 82 · 30 Nov [Rimons IELTS]');
  // A typed title without the kind or a date keeps the usual pattern.
  assert.equal((await buildMail({ ...auto, title: 'Writing Task 2' }, opts)).subject, 'Live class · Writing Task 2 · Sun 1 Dec, 8:00 PM [Rimons IELTS]');
  // A long title that loses its brand tag to the 60-character cut still gets exactly one at the end.
  const long = await buildMail({ ...auto, title: 'Live Class · Batch 82 & Batch 83 & Batch 84 & Batch 85 · 8 PM, 1 Dec [Rimons IELTS]' }, opts);
  assert.equal(long.subject.match(/\[Rimons/g).length, 1); assert.match(long.subject, / \[Rimons IELTS\]$/);
  // Whatever the length, the cut never leaves half a tag behind.
  for (let n = 1; n <= 12; n++) {
    const m = await buildMail({ ...auto, title: 'Live Class · ' + 'Batch 8 & '.repeat(n) + 'B · 8 PM, 1 Dec [Rimons IELTS]' }, opts);
    assert.equal(m.subject.match(/\[Rimons/g).length, 1, m.subject);
  }
});

test('the footer links the website next to WhatsApp, Facebook and YouTube', async () => {
  const m = await buildMail({ batch, type: 'message', title: 'Note', message: 'Hello' });
  assert.match(m.html, /href="https:\/\/www\.rimonsielts\.com\/"[^>]*>Website<\/a>[\s\S]*>WhatsApp<[\s\S]*>Facebook<[\s\S]*>YouTube</);
});
