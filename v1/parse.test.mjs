import { test } from 'node:test';
import assert from 'node:assert/strict';
await import('./parse.js');
await import('./samples.js');
const { parseZoom, minutesOf, clockOf, PASTE_SAMPLES } = globalThis;

// Pasted on Sunday 6 December 2026, so "tomorrow" and "Saturday" have fixed answers.
const NOW = new Date(2026, 11, 6, 10, 0);
const sample = name => parseZoom(PASTE_SAMPLES.find(s => s.name === name).text, NOW);
const blank = { kind: '', title: '', date: '', time: '', length: '', link: '', meetingId: '', passcode: '', agenda: '', note: '' };

test('a full Zoom invitation, dial-in section and all', () => {
  assert.deepEqual(sample('Zoom invitation'), { ...blank,
    kind: 'live', title: 'Batch 82 · Writing Task 2', date: 'Sat 12 Dec', time: '8:00 PM',
    link: 'https://us02web.zoom.us/j/81234567890?pwd=AbCdEf123', meetingId: '812 3456 7890', passcode: '482913' });
});

test('a recording share text is a recording, with its passcode and date', () => {
  assert.deepEqual(sample('Recording share'), { ...blank,
    kind: 'recorded', title: 'Speaking Part 2', date: 'Sun 6 Dec', time: '8:00 PM',
    link: 'https://zoom.us/rec/share/Ab-Cd_ef.123', passcode: 'x7#Rk2' });
});

test('a WhatsApp-style message: relative day, a time range, "we will", homework', () => {
  assert.deepEqual(sample('WhatsApp message'), { ...blank,
    kind: 'live', title: 'Batch 82 – Class 14: Writing Task 2', date: 'Mon 7 Dec', time: '8:30 PM', length: '1 h 30 min',
    link: 'https://us02web.zoom.us/j/81234567890', meetingId: '812 3456 7890', passcode: '482913',
    agenda: 'Practice opinion essays and timing', note: 'Homework: finish the essay from Monday' });
});

test('a bullet list with a Google Meet link and no scheme', () => {
  assert.deepEqual(sample('Bullet list (Meet)'), { ...blank,
    kind: 'live', title: 'Speaking mock test', date: 'Sat 12 Dec', time: '9:00 PM',
    link: 'https://meet.google.com/abc-defg-hij', agenda: 'Part 1 warm-up\nPart 2 cue card practice\nFeedback on fluency' });
});

test('a bare join link is enough: live, with the meeting ID from the link', () => {
  assert.deepEqual(sample('Just a link'), { ...blank,
    kind: 'live', link: 'https://us06web.zoom.us/j/9876543210?pwd=xyz', meetingId: '987 654 3210' });
});

test('a YouTube link is a recording; "(1.5 hours)" is its length, not part of the title', () => {
  assert.deepEqual(sample('YouTube recording'), { ...blank,
    kind: 'recorded', title: 'Listening Section 3 recording', length: '1 h 30 min', link: 'https://youtu.be/dQw4w9WgXcQ' });
});

test('a messy one-liner: numeric date, 24-hour range, link without https, passcode with a dash', () => {
  assert.deepEqual(sample('Messy one-liner'), { ...blank,
    kind: 'live', title: 'Reading class', date: 'Sat 12 Dec', time: '8:00 PM', length: '1 h 30 min',
    link: 'https://zoom.us/j/81234567890', meetingId: '812 3456 7890', passcode: 'ab12cd' });
});

test('times in every common form', () => {
  const t = s => parseZoom(s + ' https://zoom.us/j/81234567890', NOW).time;
  assert.equal(t('class at 8pm'), '8:00 PM');
  assert.equal(t('class 8.30 pm'), '8:30 PM');
  assert.equal(t('class 20:15'), '8:15 PM');
  assert.equal(t('class at 9'), '9:00 PM');
  assert.equal(t('morning class at 9'), '9:00 AM');
  assert.equal(t('class 07:30'), '7:30 AM');
  assert.equal(t('class 11am - 12:30pm'), '11:00 AM');
});

test('dates in every common form', () => {
  const d = s => parseZoom(s + ' https://zoom.us/j/81234567890', NOW).date;
  assert.equal(d('on 2026-12-15'), 'Tue 15 Dec');
  assert.equal(d('on 15th December'), 'Tue 15 Dec');
  assert.equal(d('on December 15'), 'Tue 15 Dec');
  assert.equal(d('on 15.12.26'), 'Tue 15 Dec');
  assert.equal(d('on Jan 3'), 'Sun 3 Jan');
  assert.equal(d('day after tomorrow'), 'Tue 8 Dec');
  assert.equal(d('this Friday'), 'Fri 11 Dec');
});

test('lengths, and "join 5 minutes early" is not one', () => {
  const l = s => parseZoom(s + ' https://zoom.us/j/81234567890', NOW).length;
  assert.equal(l('duration: 90 mins'), '1 h 30 min');
  assert.equal(l('runs for an hour'), '1 h');
  assert.equal(l('2 hours'), '2 h');
  assert.equal(l('please join 5 minutes early'), '');
  assert.equal(minutesOf('1 h 30 min'), 90);
  assert.equal(clockOf('8:00 PM'), 20 * 60);
});

test('no link means nothing to send; a password word alone is not a passcode', () => {
  assert.equal(parseZoom('Topic: something', NOW).kind, '');
  assert.equal(parseZoom('', NOW).link, '');
  assert.equal(parseZoom('Remember to pass the test https://zoom.us/j/81234567890', NOW).passcode, '');
});
