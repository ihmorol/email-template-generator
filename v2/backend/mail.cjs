'use strict';

// Node port of the form builders and inline email templates in apps-script/Code.gs.
// No storage, uploads, or transport here. A meeting provider is the only side effect.
const ASSETS = '/v2/assets/';
const MAX_ITEMS = 50;
const MAX_FILES = 15;
const MAX_ATTACHMENT_BYTES = 18 * 1024 * 1024; // Leave room for MIME encoding in the Gmail draft.

function field(value, label, max, { required = false, multiline = false } = {}) {
  value ??= '';
  const control = multiline ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\x00-\x1f\x7f\u2028\u2029]/;
  if (typeof value !== 'string' || value.length > max || control.test(value)) throw new Error(`Invalid ${label}.`);
  value = value.replace(/\r\n?/g, '\n').trim();
  if (required && !value) throw new Error(`Missing ${label}.`);
  return value;
}

function record(v, label) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`Invalid ${label}.`);
  return v;
}

function integer(v, label, min, max) {
  if (typeof v === 'string' && /^\d{1,10}$/.test(v)) v = Number(v);
  if (!Number.isSafeInteger(v) || v < min || v > max) throw new Error(`Invalid ${label}.`);
  return v;
}

function checkEmails(text) {
  const t = field(text, 'email list', 256 * 1024, { multiline: true }).replace(/mailto:/gi, ' ')
    .replace(/[ \t]+/g, (space, i, s) => s[i - 1] === '@' || s[i + space.length] === '@' ? '' : ' ');
  const emails = new Set(), skipped = new Set();
  for (const token of t.split(/[^A-Za-z0-9._%+@-]+/)) {
    if (!token.includes('@')) continue;
    for (const part of splitGlued_(token)) {
      if (part.length > 256) { skipped.add(part); continue; }
      const e = part.toLowerCase().replace(/^[._-]+|[._-]+$/g, '');
      if (!e) continue;
      const [local, domain] = e.split('@');
      if (e.length <= 254 && local.length <= 64 && EMAIL_OK_.test(e) && !e.includes('..') && !local.endsWith('.') &&
          domain.split('.').every(s => s.length <= 63 && !s.startsWith('-') && !s.endsWith('-'))) emails.add(e);
      else skipped.add(e);
    }
  }
  return { emails: [...emails], skipped: [...skipped] };
}

// Validate raw URLs, not their HTML-escaped spelling. Never turn a relative path,
// credentials, or a URL the browser repairs (e.g. https:///host) into a button.
function webUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || !/^https?:\/\/[^/?#]/i.test(value) || /[\s\x00-\x1f\x7f<>"'\\]/u.test(value)) return '';
  try {
    const u = new URL(value);
    return u.hostname && !u.username && !u.password ? value : '';
  } catch { return ''; }
}

function requireUrl(value, label) {
  const url = webUrl(field(value, label, 2048));
  if (!url) throw new Error(`Use an absolute http(s) URL for ${label}.`);
  return url;
}

const URL_IN_PROSE = /(?<![\w@/:])https?:\/\/[^\s<>"']+/gi;
function parseInvite(input) {
  const text = field(input, 'invitation', 32_768, { multiline: true });
  const pick = re => text.match(re)?.[1]?.trim() || '';
  const link = webUrl(text.match(URL_IN_PROSE)?.[0]);
  return {
    link,
    meetingId: field(pick(/Meeting ID:[ \t]*(\d[\d ]*\d)/i), 'meeting ID', 64),
    passcode: field(pick(/Pass(?:code|word):[ \t]*(\S+)/i), 'passcode', 256),
    topic: field(pick(/Topic:[ \t]*([^\n]*)/i), 'topic', 256),
    time: field(pick(/(?:Time|Date):[ \t]*([^\n]*)/i), 'time', 256),
  };
}

function richText_(raw) {
  let html = '', at = 0;
  for (const m of raw.matchAll(URL_IN_PROSE)) {
    const url = esc_(m[0]);
    html += esc_(raw.slice(at, m.index)) + (webUrl(m[0]) ? `<a href="${url}" style="color:#1D4ED8;word-break:break-all">${url}</a>` : url);
    at = m.index + m[0].length;
  }
  return (html + esc_(raw.slice(at))).replace(/\n/g, '<br>');
}

function bannerUrls(base, banner) {
  base = field(base, 'banner base', 2048, { required: true });
  const absolute = /^https?:\/\//i.test(base);
  if ((absolute ? !webUrl(base) : !/^\/(?!\/)/.test(base)) || /[\\?#\s<>"']/.test(base)) throw new Error('Use a local path or HTTP(S) banner base.');
  const u = new URL(base, 'https://preview.invalid');
  u.protocol = 'https:'; // Preview stays same-origin, even for a local HTTP server.
  const path = u.pathname.replace(/\/$/, '') + '/' + banner + '.jpg';
  if (path.startsWith('//')) throw new Error('Invalid local banner path.');
  return { preview: path, copy: absolute ? u.origin + path : path };
}

function dateField(value, timed = false) {
  const s = field(value, timed ? 'start time' : 'date', 16, { required: true });
  const iso = timed ? s : s + 'T00:00';
  const t = Date.parse(iso + ':00Z');
  if (!(timed ? START_RE_ : DAY_RE_).test(s) || !Number.isFinite(t) || new Date(t).toISOString().slice(0, 16) !== iso || s < '0100') {
    throw new Error('Pick a valid calendar date and time.');
  }
  return s;
}

async function meeting(title, start, minutes, { real, createMeeting }) {
  if (!real) return { link: 'https://zoom.us', meetingId: '••• •••• ••••', passcode: '••••••', id: '' };
  if (typeof createMeeting !== 'function') throw new Error('Zoom is not connected. Paste a link instead.');
  const m = record(await createMeeting(title, start, minutes), 'meeting response');
  const id = typeof m.id === 'number' && Number.isSafeInteger(m.id) ? String(m.id) : m.id;
  if (typeof id !== 'string' || !/^\d{1,20}$/.test(id)) throw new Error('Invalid Zoom meeting ID.');
  return { link: requireUrl(m.join_url, 'meeting link'), id, meetingId: fmtId_(id), passcode: field(m.password, 'passcode', 256) };
}

// Students type or paste the passcode: when the email shows it, it is taken out of a Zoom link. Without a
// passcode to show, the link keeps it, or students could not get in at all. Outside links are untouched.
function typedLink_(link, passcode) {
  const u = passcode && link ? URL.parse(link) : null;
  if (!u || !/(^|\.)zoom\.(us|com)$/.test(u.hostname)) return link;
  u.searchParams.delete('pwd');
  return u.href;
}

function pasted(form, live) {
  const p = parseInvite(form.invite);
  if (!p.link) throw new Error(live ? 'Paste a Zoom invitation with a web link.' : 'Paste the recording link.');
  const title = field(form.title, 'title', 256) || p.topic || (live ? 'IELTS live class' : 'IELTS class recording');
  return {
    d: { title, time: p.time, link: typedLink_(p.link, p.passcode), passcode: p.passcode, meetingId: live && p.meetingId,
      button: live ? 'Join the class' : 'Watch the recording', subjectParts: [clip_(title)],
      preview: live ? title + (p.time ? ' · ' + p.time : '') + '. Join the live class on Zoom from this email.' : 'The recording of ' + title + ' is ready. Watch it from this email.' },
    log: live ? { 'Meeting ID': p.meetingId.replace(/\D/g, ''), Link: p.link, Passcode: p.passcode } : { Link: p.link },
  };
}

const PHONE_CSS_ = '@media only screen and (max-width:480px){' +
  '.w-mid,.w-side{display:block!important;width:100%!important}' +
  '.w-side{padding:4px 0 0!important;text-align:left!important}.w-side div{display:inline!important}.w-sep{display:inline!important}' +
  '.w-len{font-size:15px!important;font-weight:600!important}.w-until{font-size:15px!important;margin:0!important}' +
  '.e-title{font-size:21px!important}.w-big{font-size:26px!important}.c-val{font-size:15px!important;letter-spacing:0!important}}';
const PHONE_STYLE_ = '<style>' + PHONE_CSS_ + '</style>';
const EMAIL_DOC_ = body => '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  PHONE_STYLE_ + '</head><body style="margin:0;padding:0">' + body + '</body></html>';
const longText_ = m => (m >= 60 ? Math.floor(m / 60) + ' h' : '') + (m >= 60 && m % 60 ? ' ' : '') + (m % 60 ? m % 60 + ' min' : '');
const lower_ = s => s.charAt(0).toLowerCase() + s.slice(1);

async function timedMail(form, ctx, test) {
  const typed = field(form.title, 'title', 256);
  const title = typed || (test ? 'Mock test' : 'Live class');
  const start = dateField(form.start, true);
  if (epochOfLocal_(start) < Date.now()) throw new Error('Pick a start time in the future.');
  const minutes = integer(form.minutes ?? 60, 'duration in minutes', 15, 300);
  const where = test ? form.where ?? 'zoom' : 'zoom';
  if (!['zoom', 'link'].includes(where)) throw new Error('Pick a Zoom room or a test link.');
  const m = where === 'zoom' ? await meeting(title, start, minutes, ctx)
    : { link: requireUrl(form.testLink, 'test link'), id: '', meetingId: '', passcode: '' };
  const time = whenText_(start);
  return {
    d: { title, time: rangeText_(start, minutes), when: { start, minutes }, subjectParts: [typed && clip_(typed), shortWhen_(start)], link: typedLink_(m.link, m.passcode),
      preview: title + ' · ' + rangeText_(start, minutes).replace(/^(\w{3}), /, '$1 ').replace(' · ', ', ').replace(' (Bangladesh time)', '') + '. ' +
        (!test ? 'Join the live class on Zoom from this email.' : where === 'zoom' ? 'Join the test room from this email.' : 'Open the test from this email.'),
      meetingId: m.meetingId, passcode: m.passcode, checklist: test && TEST_CHECKLIST,
      button: !test ? 'Join the class' : where === 'zoom' ? 'Join the test room' : 'Open the test' },
    log: { Start: start, 'Planned min': minutes, 'Meeting ID': m.id, Link: ctx.real || where === 'link' ? m.link : '', Passcode: ctx.real ? m.passcode : '' },
  };
}

function recorded(form) {
  const r = record(form.rec, 'recording');
  const link = requireUrl(r.link, 'recording link');
  const title = field(form.title, 'title', 256) || field(r.title, 'recording title', 256, { required: true });
  const start = r.start == null || r.start === '' ? '' : dateField(r.start, true);
  const minutes = r.minutes == null || r.minutes === '' ? '' : integer(r.minutes, 'recording minutes', 0, 7 * 24 * 60);
  return {
    d: { title, time: minutes ? longText_(minutes) : '', link,
      preview: (/recording/i.test(title) ? title : 'The recording of ' + title) + ' is ready' + (minutes ? ' (' + longText_(minutes) + ')' : '') + '. Watch it from this email.', passcode: field(r.passcode, 'passcode', 256), button: 'Watch the recording' },
    log: { Start: start, 'Planned min': minutes, 'Actual min': minutes, Link: link },
  };
}

function reminder(form, { classes, batch }) {
  const id = field(Number.isSafeInteger(form.classId) ? String(form.classId) : form.classId, 'class ID', 128, { required: true });
  const c = classes.find(c => c && c.Batch === batch && ['live', 'test'].includes(c.Type) && c.ID != null && String(c.ID) === id);
  if (!c) throw new Error('Pick a class or test for this batch.');
  const start = dateField(c.Start, true);
  const mins = integer(c['Planned min'] || 60, 'class duration', 1, 7 * 24 * 60);
  if (epochOfLocal_(start) + mins * 60_000 < Date.now()) throw new Error('That class has already ended.');
  const title = field(c.Title, 'class title', 256, { required: true });
  const link = typedLink_(requireUrl(c.Link, 'class link'), field(c.Passcode, 'passcode', 256)), lead = startsText_(start);
  const meetingId = Number.isSafeInteger(c['Meeting ID']) ? String(c['Meeting ID']) : c['Meeting ID'];
  return {
    d: { title, time: whenText_(start), when: { start, minutes: mins }, note: startsText_(start, true), link, meetingId: fmtId_(field(meetingId, 'meeting ID', 64)), passcode: field(c.Passcode, 'passcode', 256),
      button: c.Type === 'test' ? 'Open the test' : 'Join the class', subjectParts: [clip_(title), relWhen_(start)],
      preview: title + ' ' + lower_(lead) + (/Join now$/.test(lead) ? '.' : '. Join from this email.') },
    log: { Link: link, Note: id },
  };
}

function linkName(url) {
  const { hostname, pathname } = new URL(url);
  const host = hostname.replace(/^www\./, '');
  if (['youtube.com', 'youtu.be'].includes(host)) return 'YouTube video';
  if (['drive.google.com', 'docs.google.com'].includes(host)) return 'Google Drive file';
  if (/(^|\.)zoom\.us$/.test(host) && pathname.startsWith('/rec/')) return 'Zoom recording';
  if (host === 'rimonsielts.com') return 'Rimons IELTS website';
  return host;
}

function resources(form) {
  const title = field(form.title, 'resources title', 256, { required: true });
  const files = form.files ?? [], links = form.links ?? [];
  if (!Array.isArray(files) || !Array.isArray(links) || files.length > MAX_FILES || files.length + links.length > MAX_ITEMS) throw new Error('Too many or invalid resources.');
  let total = 0;
  const items = files.map(f => {
    record(f, 'attachment');
    if (Object.keys(f).some(key => !['name', 'size', 'mime'].includes(key))) throw new Error('Only attachment metadata is accepted.');
    const name = field(f.name, 'attachment name', 255, { required: true });
    const mime = field(f.mime, 'attachment MIME type', 128);
    if (mime && !/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(mime)) throw new Error('Invalid attachment MIME type.');
    const size = f.size;
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid attachment size.');
    total += size;
    if (total > MAX_ATTACHMENT_BYTES) throw new Error('Attachments must total 18 MiB or less.');
    return { name, badge: fileBadge_(name, mime), meta: 'Attachment · ' + fileKind_(name, mime) + ' · ' + (size ? sizeText_(size) : '0 B') };
  });
  for (const value of links) {
    const open = requireUrl(value, 'resource link');
    items.push({ open, name: linkName(open), badge: 'LINK', meta: 'Link' });
  }
  if (!items.length) throw new Error('Add a file or a link.');
  return {
    d: { title, subjectParts: [clip_(title)], message: field(form.note, 'note', 8192, { multiline: true }), items,
      preview: title + ': ' + [[files.length, 'file'], [links.length, 'link']].filter(([n]) => n).map(([n, w]) => n + ' ' + w + (n === 1 ? '' : 's')).join(' and ') + ' to study. Open this email to get them.', link: items.length === 1 ? items[0].open : '' },
    log: { Link: items.find(i => i.open)?.open || '', Note: items.map(i => i.name).join(', ') },
  };
}

const REASONS_ = ['Holiday', 'Eid holiday', 'Exam week', 'Break', 'Teacher unwell', 'Internet or power issue', 'Class cancelled'];
function noClass(form) {
  const from = dateField(form.from), back = dateField(form.back);
  if (back <= from) throw new Error('Classes must start again after the day off.');
  const last = addDays_(back, -1);
  const off = last === from ? 'on ' + dayText_(from) : 'from ' + dayText_(from) + ' to ' + dayText_(last);
  const reason = field(form.reason, 'reason', 32);
  if (!['', ...REASONS_].includes(reason)) throw new Error('Invalid day-off reason.');
  return {
    d: { preview: 'No class ' + (last === from ? 'on ' + dayShort_(from) : dayShort_(from) + ' – ' + dayShort_(last)) + (reason ? ' (' + reason + ')' : '') + '. Classes start again on ' + dayShort_(back) + '.',
      title: 'No class ' + off, subjectParts: [last === from ? dayShort_(from) : dayShort_(from) + ' – ' + dayShort_(last), reason], time: reason, when: { back, from }, note: 'Classes start again on ' + dayText_(back), message: field(form.note, 'note', 8192, { multiline: true }) },
    log: { Start: from + 'T00:00', Note: 'back ' + back },
  };
}

const MAKERS_ = {
  live: (f, ctx) => f.source === 'zoom' ? timedMail(f, ctx, false) : pasted(f, true),
  test: (f, ctx) => timedMail(f, ctx, true),
  recorded: f => f.source === 'zoom' ? recorded(f) : pasted(f, false),
  reminder, resources, noclass: noClass,
  message(f) {
    const title = field(f.title, 'message title', 256, { required: true });
    const message = field(f.message, 'message', 16_384, { required: true, multiline: true });
    const line = message.replace(/\s+/g, ' ').trim();
    return { d: { title, message, subjectParts: [clip_(title)], preview: title + ': ' + (line.length > 140 ? clip_(line, 140) : line) }, log: { Note: message.slice(0, 200) } };
  },
};

async function buildMail(form, { real = false, classes = [], createMeeting = null, bannerBase = ASSETS } = {}) {
  record(form, 'mail form');
  const kind = field(form.type, 'email kind', 16, { required: true });
  if (!Object.hasOwn(MAKERS_, kind)) throw new Error('Unknown email kind.');
  if (typeof real !== 'boolean' || !Array.isArray(classes)) throw new Error('Invalid mail options.');
  if (['live', 'recorded'].includes(kind) && !['paste', 'zoom'].includes(form.source ?? 'paste')) throw new Error('Invalid class source.');
  const batch = field(form.batch, 'batch name', 256, { required: true });
  const theme = themeOf_(form.theme);
  const tip = kind === 'message' ? '' : field(form.tip, 'tip', 2048, { multiline: true }) || DEFAULT_TIP;
  const banner = KINDS[kind].banner;
  const urls = bannerUrls(bannerBase, banner);
  const { d, log } = await MAKERS_[kind](form, { real, classes, createMeeting, batch });
  // A title that leads the subject is cut again after the tag comes off, so no half tag is left in it.
  const led = d.title && d.subjectParts?.[0] && d.title.startsWith(d.subjectParts[0].replace(/…$/, ''));
  if (d.title) d.title = d.title.replace(BRAND_TAG_, '').trim() || d.title;
  if (led) d.subjectParts[0] = clip_(d.title);
  if (d.preview) d.preview = d.preview.replace(BRAND_TAG_, '');
  d.kind = kind;
  d.tip = tip;
  return {
    subject: subject_(kind, d),
    // The page's preview uses this site's copy; real drafts and "Copy the email" use the public address.
    html: real ? EMAIL_DOC_(themed_(emailHtml_(d, urls.copy), theme)) : PHONE_STYLE_ + themed_(emailHtml_(d, ASSETS + banner + '.jpg'), theme), text: plainText_(d), copyHtml: themed_(emailHtml_(d, urls.copy), theme),
    kind, banner, history: { Batch: batch, Type: kind, Title: d.title, ...log },
  };
}

// Pure readers, display helpers and table styles adapted from Apps Script.
const UTC_OFFSET_MIN = 360; // Bangladesh is UTC+6 all year

const KINDS = {
  live: { label: 'Live class', dot: '#16A34A', banner: 'live', subject: 'Live class' },
  recorded: { label: 'Class recording', dot: '#B5660A', banner: 'recorded', subject: 'Recording' },
  reminder: { label: 'Class reminder', dot: '#0D9488', banner: 'reminder', subject: 'Reminder' },
  test: { label: 'Mock test', dot: '#7C3AED', banner: 'test', subject: 'Mock test' },
  resources: { label: 'Class resources', dot: '#2563EB', banner: 'resources', subject: 'Resources' },
  noclass: { label: 'No class', dot: '#64748B', banner: 'noclass', subject: 'No class' },
  message: { label: 'Notice', dot: '#DB2777', banner: 'notice', subject: 'Notice' },
};

// Longer endings first so "com" wins over "co", "info" over "in", "dev" over "de".
const TLD_ = 'com|net|org|edu|gov|info|io|co|me|bd|uk|in|us|ac|biz|ca|au|dev|de|pk|my|sg|ae|xyz|app';
const EMAIL_OK_ = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/;

// "rahim@gmail.comkarim@yahoo.com" -> two addresses, cut after a known ending.
function splitGlued_(tok) {
  const parts = tok.split('@');
  if (parts.length <= 2) return [tok];
  const cut = new RegExp('^(.+?\\.(?:' + TLD_ + ')(?:\\.(?:' + TLD_ + '))?)(.+)$', 'i');
  const out = [];
  let local = parts[0];
  for (let i = 1; i < parts.length; i++) {
    if (i === parts.length - 1) { out.push(local + '@' + parts[i]); break; }
    const m = parts[i].match(cut);
    if (m) { out.push(local + '@' + m[1]); local = m[2]; } else { out.push(local + '@' + parts[i]); local = ''; }
  }
  return out;
}

function epochOfLocal_(s) {
  const [y, mo, d, h, mi] = s.split(/[-T:]/).map(Number);
  return Date.UTC(y, mo - 1, d, h, mi) - UTC_OFFSET_MIN * 6e4;
}

function localFromIso_(iso) {
  return new Date(new Date(iso).getTime() + UTC_OFFSET_MIN * 6e4).toISOString().slice(0, 16);
}

function today_() {
  return localFromIso_(new Date().toISOString()).slice(0, 10);
}

// "2026-11-27T20:00" -> "Fri, 27 Nov 2026, 8:00 PM (Bangladesh time)"; short: "Fri, 27 Nov, 8:00 PM"
// Subject helpers. A long title is cut at a word, so the inbox line stays readable.
// "Live class · Writing Task 2 · Sun 1 Dec, 8:00 PM [Rimons IELTS]": every subject ends with the brand, once.
// An automatic title such as "Live Class · Batch 82 · 8 PM, 1 Dec [Rimons IELTS]" already names the kind and
// the date, so those are left out.
const BRAND_TAG_ = /\s*\[Rimons IELTS\]/g;
const DATE_IN_TITLE_ = /\b\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b/;
function subject_(kind, d) {
  const name = KINDS[kind].subject, title = String(d.title || '');
  const parts = d.subjectParts || [clip_(title)];
  // Only when the title itself leads the subject (an untitled class or a no-class notice has none there).
  const led = !!parts[0] && title.startsWith(parts[0].replace(/…$/, ''));
  const dated = led && DATE_IN_TITLE_.test(title);
  // The title is cut without its brand tag, so a long one never ends in half a tag.
  const lead = led ? [clip_(title.replace(BRAND_TAG_, ''))] : parts.slice(0, 1);
  return [led && title.toLowerCase().includes(name.toLowerCase()) ? '' : name,
    ...lead, ...parts.slice(1).filter(() => !dated)].filter(Boolean).join(' · ').replace(BRAND_TAG_, '') + ' [Rimons IELTS]';
}

function clip_(t, n = 60) {
  if (!t || t.length <= n) return t;
  const cut = t.slice(0, n + 1), at = cut.lastIndexOf(' '); // +1: a word ending exactly at n still fits
  return (at > n / 2 ? cut.slice(0, at) : cut.slice(0, n)).replace(/[\s,.;:–-]+$/, '') + '…';
}
const shortWhen_ = start => whenText_(start, true).replace(/^(\w{3}), /, '$1 '); // "Sun 1 Dec, 8:00 PM"
const dayShort_ = ymd => dayText_(ymd).replace(/^(\w{3}), /, '$1 '); // "Tue 1 Dec"
function relWhen_(start) {
  const day = start.slice(0, 10), clock = whenText_(start, true).split(', ').pop(), today = today_();
  if (epochOfLocal_(start) <= Date.now()) return 'now';
  return day === today ? 'today, ' + clock : day === addDays_(today, 1) ? 'tomorrow, ' + clock : shortWhen_(start);
}

function whenText_(s, short) {
  const [y, mo, d, h, mi] = s.split(/[-T:]/).map(Number);
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(Date.UTC(y, mo - 1, d)).getUTCDay()];
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][mo - 1];
  const clock = ((h % 12) || 12) + ':' + String(mi).padStart(2, '0') + (h < 12 ? ' AM' : ' PM');
  return short ? day + ', ' + d + ' ' + mon + ', ' + clock : day + ', ' + d + ' ' + mon + ' ' + y + ', ' + clock + ' (Bangladesh time)';
}

const START_RE_ = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const DAY_RE_ = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_TIP = 'Consistency beats intensity. Progress over perfection.';
const TEST_CHECKLIST = [
  'Join 10 minutes early',
  'Sit somewhere quiet with steady internet',
  'Use headphones for Listening',
  'Keep paper, a pen and a charged phone or laptop ready',
];

const fmtId_ = id => String(id || '').replace(/\D/g, '').replace(/^(\d{3})(\d{3,4})(\d{4})$/, '$1 $2 $3');

// "2026-11-27" -> "Fri, 27 Nov"
// "2026-11-27T20:00", 90 -> "Fri, 27 Nov · 8:00 – about 9:30 PM (Bangladesh time)"
function rangeText_(start, minutes) {
  const [h, mi] = start.slice(11).split(':').map(Number), from = h * 60 + mi, to = from + minutes;
  const pm = t => Math.floor(t / 60) % 24 >= 12;
  const clock = (t, half) => ((Math.floor(t / 60) % 12) || 12) + ':' + String(t % 60).padStart(2, '0') + (half ? (pm(t) ? ' PM' : ' AM') : '');
  const sameHalf = to < 1440 && pm(from) === pm(to);
  return dayText_(start.slice(0, 10)) + ' · ' + clock(from, !sameHalf) + ' – about ' + clock(to, true) + ' (Bangladesh time)';
}

function dayText_(ymd) {
  return whenText_(ymd + 'T00:00', true).replace(/, 12:00 AM$/, '');
}

function addDays_(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

// "Starts today at 8:00 PM" / "Starts tomorrow at ..." / "Started at ..." for the reminder.
// With clock: for the subject line. Without: for the note above the when-block, which shows the time.
function startsText_(start, clockless) {
  const today = today_(), day = start.slice(0, 10);
  const clock = clockless ? '' : ' at ' + whenText_(start, true).split(', ').pop();
  if (epochOfLocal_(start) <= Date.now()) return clockless ? 'Started. Join now' : 'Started' + clock + '. Join now';
  if (day === today) return 'Starts today' + clock;
  if (day === addDays_(today, 1)) return 'Starts tomorrow' + clock;
  return clockless ? 'Starts on ' + dayText_(day) : 'Starts ' + whenText_(start, true);
}

const EXT_ = n => (String(n).match(/\.([a-z0-9]{1,5})$/i) || [])[1] || '';
function fileBadge_(name, mime) {
  const ext = EXT_(name).toUpperCase();
  return ext ? ext.slice(0, 4) : /pdf/.test(mime) ? 'PDF' : /audio/.test(mime) ? 'MP3' : /video/.test(mime) ? 'MP4' : /image/.test(mime) ? 'IMG' : 'FILE';
}
function fileKind_(name, mime) {
  const e = EXT_(name).toLowerCase(), m = String(mime || '');
  if (e === 'pdf' || /pdf/.test(m)) return 'PDF';
  if (/audio/.test(m) || /^(mp3|m4a|wav|aac|ogg)$/.test(e)) return 'Audio';
  if (/video/.test(m) || /^(mp4|mov|mkv|webm)$/.test(e)) return 'Video';
  if (/image/.test(m) || /^(jpg|jpeg|png|webp|gif|heic)$/.test(e)) return 'Picture';
  if (/^(doc|docx|odt|rtf|txt)$/.test(e) || /word|text/.test(m)) return 'Document';
  if (/^(ppt|pptx|key)$/.test(e) || /presentation/.test(m)) return 'Slides';
  if (/^(xls|xlsx|csv)$/.test(e) || /sheet/.test(m)) return 'Spreadsheet';
  return 'File';
}
function sizeText_(b) {
  return b < 1024 * 1024 ? Math.max(1, Math.round(b / 1024)) + ' KB' : (b / 1048576).toFixed(b < 10485760 ? 1 : 0) + ' MB';
}

function esc_(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// The plain-text part of the email (shown by mail apps that do not show designs).
function plainText_(d) {
  return [
    d.title, d.time, d.note, d.message,
    d.button && d.link && d.button + ': ' + d.link,
    d.meetingId && 'Meeting ID: ' + d.meetingId, d.passcode && 'Passcode: ' + d.passcode,
    ...(d.items || []).map(i => i.name + ': ' + (i.open || i.meta)),
    ...(d.checklist || []).map(c => '- ' + c),
  ].filter(Boolean).join('\n');
}

// What each kind of email looks like before anything is filled in (shown as a sample on the page).
function sampleEmail(kind, theme) {
  theme = theme === 'dark' ? 'dark' : 'light';
  kind = typeof kind === 'string' && Object.hasOwn(MAKERS_, kind) ? kind : 'live';
  const t = new Date(Date.now() + UTC_OFFSET_MIN * 6e4 + 864e5).toISOString().slice(0, 10) + 'T20:00';
  const codes = { link: 'https://zoom.us', meetingId: '••• •••• ••••', passcode: '••••••' };
  const d = {
    live: Object.assign({ title: 'Your class title', time: whenText_(t), when: { start: t, minutes: 90 }, button: 'Join the class' }, codes),
    recorded: { title: 'Your recording title', time: '1 h 30 min', link: 'https://zoom.us', passcode: '••••••', button: 'Watch the recording' },
    reminder: Object.assign({ title: 'Your class title', time: whenText_(t), when: { start: t, minutes: 90 }, note: 'Starts tomorrow', button: 'Join the class' }, codes),
    test: Object.assign({ title: 'Your test title', time: whenText_(t) + ' · 2 h 45 min', when: { start: t, minutes: 165 }, button: 'Join the test room', checklist: TEST_CHECKLIST }, codes),
    resources: { title: 'Your resources title', message: 'Your note to students', items: [
      { name: 'Reading practice test.pdf', badge: 'PDF', meta: 'Attachment · PDF · 2.4 MB' },
      { name: 'YouTube video', badge: 'LINK', meta: 'youtube.com/watch', open: 'https://youtube.com' }] },
    noclass: { title: 'No class tomorrow', time: 'Holiday', when: { back: addDays_(t.slice(0, 10), 1) }, note: 'Classes start again soon' },
    message: { title: 'Your message title', message: 'Your message to students' },
  }[kind];
  d.kind = kind;
  d.tip = kind === 'message' ? '' : DEFAULT_TIP;
  return PHONE_STYLE_ + themed_(emailHtml_(d, ASSETS + KINDS[kind].banner + '.jpg'), theme);
}

// Inline styles only (Gmail drops most <style> rules) and email-safe tables.
// Colours and type follow the Rimons IELTS site (Aurora bento): page #F4F6FB, ink #0A1226, blue #2563EB.
// The banner travels inside the email as an inline image (cid:banner), so it needs no hosting and never breaks.
const MONTHS_ = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS_ = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
function whenBlock_(w, font) {
  const date = w.back || w.start.slice(0, 10);
  const [y, mo, day] = date.split('-').map(Number), [h, mi] = w.back ? [0, 0] : w.start.slice(11, 16).split(':').map(Number);
  const weekday = DAYS_[new Date(Date.UTC(y, mo - 1, day)).getUTCDay()];
  const at = t => ((Math.floor(t / 60) % 12) || 12) + ':' + String(t % 60).padStart(2, '0') + (Math.floor(t / 60) % 24 < 12 ? ' AM' : ' PM');
  const from = h * 60 + mi, to = from + Number(w.minutes || 0);
  const long = m => (m >= 60 ? Math.floor(m / 60) + ' h' : '') + (m >= 60 && m % 60 ? ' ' : '') + (m % 60 ? m % 60 + ' min' : '');
  const big = w.back ? 'Back on ' + weekday : at(from);
  const off = w.back && w.from ? Math.round((Date.UTC(y, mo - 1, day) - Date.parse(w.from + 'T00:00:00Z')) / 864e5) : 0;
  // The right column fills the row: length and end time for a class, length for a recording. A no-class
  // notice has none, so "Back on Wednesday" gets the full width instead of wrapping.
  const side = w.back || !w.minutes ? null
    : w.recorded ? [long(Number(w.minutes)), 'Length'] : [long(Number(w.minutes)) + '+', 'until about ' + at(to) + (to >= 1440 ? ' next day' : '')];
  const lines = w.back ? [off ? 'After ' + off + (off === 1 ? ' day' : ' days') + ' without class' : 'Classes start again this day']
    : [(w.recorded ? 'Recorded ' : '') + weekday + ' &middot; Bangladesh time'];
  return '<table role="presentation" data-when width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px;font-family:' + font + '"><tr>' +
    '<td valign="top" width="64" style="width:64px">' +
      '<table role="presentation" width="64" cellpadding="0" cellspacing="0" style="width:64px;border-collapse:separate;border:1px solid #E6E9F0;border-radius:14px;text-align:center;background:#FFFFFF">' +
      '<tr><td style="padding:5px 0;border-radius:13px 13px 0 0;background:#0A1226;color:#FFFFFF;font-size:12px;font-weight:600;letter-spacing:0.04em">' + MONTHS_[mo - 1] + '</td></tr>' +
      '<tr><td style="padding:7px 0 0;color:#0A1226;font-size:26px;line-height:1;font-weight:700">' + day + '</td></tr>' +
      '<tr><td style="padding:4px 0 8px;color:#5B6478;font-size:12px;font-weight:600">' + weekday.slice(0, 3) + '</td></tr></table></td>' +
    '<td valign="middle" style="padding-left:16px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>' +
    '<td class="w-mid" valign="middle">' +
      '<div class="w-big" style="color:#0A1226;font-size:' + (w.back ? 20 : 30) + 'px;line-height:1.15;font-weight:700;letter-spacing:-0.02em' + (w.back ? '' : ';white-space:nowrap') + '">' + big + '</div>' +
      '<div style="margin-top:4px;color:#3B4660;font-size:15px">' + lines[0] + '</div>' +
      (lines[1] ? '<div style="margin-top:2px;color:#5B6478;font-size:13px;white-space:nowrap">' + lines[1] + '</div>' : '') + '</td>' +
    (side ? '<td class="w-side" align="right" valign="middle" style="padding-left:12px;white-space:nowrap;text-align:right">' +
      '<div class="w-len" style="color:#0A1226;font-size:17px;line-height:1.2;font-weight:700">' + side[0] + '<span class="w-sep" style="display:none"> &middot;&nbsp;</span></div>' +
      '<div class="w-until" style="margin-top:4px;color:#5B6478;font-size:13px">' + side[1] + '</div></td>' : '') +
  '</tr></table></td></tr></table>';
}

// Dark theme: the same design on a dark card. Only colours inside the email's own style attributes change;
// the teacher's words are escaped text and never sit in one. The blue button and kind dots stay as they are.
const DARK_ = {
  color: { '#92400E': '#F5C27A', '#0A1226': '#EEF1F8', '#3B4660': '#C3CADB', '#5B6478': '#98A1B6', '#1D4ED8': '#9DB8FF', '#B5660A': '#F0A85A' },
  background: { '#FEF3E2': '#3A2A12', '#FFFFFF': '#151C2E', '#F4F6FB': '#0D1322', '#EAF0FF': '#1B2847', '#0A1226': '#2B3A5C' },
  border: { '#E6E9F0': '#27314A' },
};
function themed_(html, theme) {
  if (theme !== 'dark') return html;
  return html.replace(/style="([^"]*)"/g, (m, css) => 'style="' + css
    .replace(/(^|;)(\s*)(color|background)(\s*:\s*)(#[0-9A-Fa-f]{6})/g, (x, sep, sp, prop, colon, hex) => sep + sp + prop + colon + (DARK_[prop][hex.toUpperCase()] || hex))
    .replace(/solid (#[0-9A-Fa-f]{6})/g, (x, hex) => 'solid ' + (DARK_.border[hex.toUpperCase()] || hex)) + '"');
}
const themeOf_ = t => { if (t === undefined || t === 'light' || t === 'dark') return t || 'light'; throw new Error('Pick the light or dark email theme.'); };

function emailHtml_(d, img) {
  const k = KINDS[d.kind] || KINDS.live;
  const font = "'Plus Jakarta Sans',Arial,Helvetica,sans-serif";
  const mono = "SFMono-Regular,Consolas,'Liberation Mono',Menlo,monospace";
  const table = (style, inner) => '<table role="presentation" width="100%" cellpadding="0" cellspacing="0"' + (style ? ' style="' + style + '"' : '') + '>' + inner + '</table>';
  const code = (label, value) => value
    ? '<tr><td style="padding:6px 12px 6px 0;color:#5B6478;font-size:14px;white-space:nowrap">' + label + '</td>' +
      '<td class="c-val" align="right" style="padding:6px 0;color:#0A1226;font-size:17px;font-weight:600;font-family:' + mono + ';letter-spacing:0.02em;-webkit-user-select:all;user-select:all">' + esc_(value) + '</td></tr>'
    : '';
  const pill = href => '<a href="' + esc_(href) + '" style="display:inline-block;margin:0 8px 0 0;padding:9px 18px;border-radius:999px;font-size:14px;font-weight:600;text-decoration:none;' +
    'background:#2563EB;color:#FFFFFF">Open</a>';
  const item = i => '<tr><td style="padding:14px 0;border-top:1px solid #E6E9F0">' +
    table('', '<tr><td width="44" valign="top"><div style="width:44px;height:44px;border-radius:10px;background:#EAF0FF;color:#1D4ED8;font-size:11px;font-weight:700;line-height:44px;text-align:center;letter-spacing:0.04em">' + esc_(i.badge) + '</div></td>' +
      '<td valign="top" style="padding-left:12px"><div style="font-size:15px;font-weight:600;color:#0A1226;word-break:break-word">' + esc_(i.name) + '</div>' +
      '<div style="margin-top:2px;font-size:13px;color:#5B6478;word-break:break-all">' + esc_(i.meta) + '</div>' +
      (i.open ? '<div style="margin-top:10px">' + pill(i.open) + '</div>' : '') + '</td></tr>') +
    '</td></tr>';
  // Class emails: the whole card is one link, so any tap on it opens the class.
  const whole = Boolean(d.button && d.link);
  const head = img ? '<img src="' + esc_(img) + '" width="560" alt="' + k.label + ', Rimons IELTS" style="display:block;width:100%;max-width:560px;height:auto;border:0;border-radius:20px 20px 0 0">' : '';
  return '' +
'<div data-preview style="display:none;max-height:0;max-width:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:transparent;opacity:0">' + esc_(d.preview || d.title) + '</div>' +
'<div style="display:none;max-height:0;overflow:hidden;mso-hide:all">' + '&#847;&zwnj;&nbsp;'.repeat(90) + '</div>' +
'<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F4F6FB;font-family:' + font + '">' +
'<tr><td align="center" style="padding:16px 8px">' +
'<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px">' +
'<tr><td style="background:#FFFFFF;border-radius:20px;box-shadow:0 1px 2px rgba(10,18,38,0.06),0 8px 24px -8px rgba(10,18,38,0.12)">' +
(whole ? '<a href="' + esc_(d.link) + '" style="display:block;text-decoration:none;color:inherit">' : '') + head +
'<div style="padding:24px 20px">' +
'<div class="e-title" style="font-size:24px;line-height:1.25;font-weight:700;color:#0A1226;letter-spacing:-0.02em">' + esc_(d.title) + '</div>' +
(d.when && d.title === k.label ? '' : '<div style="margin-top:8px;font-size:15px;color:#3B4660">' +
'<span style="display:inline-block;width:8px;height:8px;border-radius:4px;background:' + k.dot + ';margin-right:8px;vertical-align:1px"></span>' +
(d.when ? k.label + (d.when.back && d.time ? ' <span data-reason style="display:inline-block;margin-left:6px;padding:2px 10px;border-radius:999px;background:#FEF3E2;color:#92400E;font-size:13px;font-weight:600;vertical-align:1px">' + esc_(d.time) + '</span>' : '') : d.title === k.label ? esc_(d.time || '') : k.label + (d.time ? ' &middot; ' + esc_(d.time) : '')) + '</div>') +
(d.when ? whenBlock_(d.when, font) : '') +
(d.note && !d.when?.back ? '<div style="margin-top:16px;padding:12px 16px;border-radius:12px;background:#EAF0FF;color:#1D4ED8;font-size:16px;font-weight:600">' + esc_(d.note) + '</div>' : '') +
(d.message ? '<div style="margin-top:16px;font-size:16px;line-height:1.6;color:#0A1226">' + richText_(d.message) + '</div>' : '') +
(d.meetingId || d.passcode
  ? table('margin-top:20px;background:#F4F6FB;border-radius:14px', '<tr><td style="padding:10px 16px">' + table('', code('Meeting ID', d.meetingId) + code('Passcode', d.passcode)) + '</td></tr>')
  : '') +
(d.button && d.link
  ? table('margin-top:24px', '<tr><td align="center" style="border-radius:999px;background:#2563EB">' +
    '<span style="display:block;padding:15px 24px;color:#FFFFFF;font-size:16px;font-weight:600;border-radius:999px">' + d.button + '</span></td></tr>') +
    ''
  : '') +
(d.items && d.items.length
  ? table('margin-top:20px', d.items.map(item).join(''))
  : '') +
(d.checklist
  ? '<div style="margin-top:24px;font-size:15px;font-weight:600;color:#0A1226">Before the test</div>' +
    table('margin-top:8px', d.checklist.map(c => '<tr><td width="24" valign="top" style="padding:4px 0;color:#16A34A;font-weight:700">&#10003;</td><td style="padding:4px 0;font-size:15px;color:#3B4660">' + esc_(c) + '</td></tr>').join(''))
  : '') +
(d.tip ? '<div style="margin-top:24px;padding-top:20px;border-top:1px solid #E6E9F0;font-size:15px;line-height:1.5;color:#3B4660"><span style="color:#B5660A;font-weight:600">Tip</span>&nbsp; ' + esc_(d.tip) + '</div>' : '') +
'</div>' + (whole ? '</a>' : '') + '</td></tr>' +
'<tr><td align="center" style="padding:16px 4px 0;font-size:13px;color:#5B6478">' +
'<a href="https://www.rimonsielts.com/" style="color:#3B4660;text-decoration:none;font-weight:600">Website</a>&nbsp;&nbsp;&middot;&nbsp;&nbsp;' +
'<a href="https://wa.me/+8801873405061" style="color:#3B4660;text-decoration:none;font-weight:600">WhatsApp</a>&nbsp;&nbsp;&middot;&nbsp;&nbsp;' +
'<a href="https://www.facebook.com/RimonsIELTS" style="color:#3B4660;text-decoration:none;font-weight:600">Facebook</a>&nbsp;&nbsp;&middot;&nbsp;&nbsp;' +
'<a href="https://www.youtube.com/@RimonsIELTS" style="color:#3B4660;text-decoration:none;font-weight:600">YouTube</a>' +
'<div style="margin-top:8px">&copy; ' + new Date().getFullYear() + ' Rimons IELTS</div>' +
'</td></tr></table></td></tr></table>';
}

module.exports = { checkEmails, parseInvite, sampleEmail, buildMail };
