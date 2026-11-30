// Automatic titles and ready-made messages, built in the page (no AI): the same choices always give
// the same words. Pure functions, so tests run them in Node too.

const BRAND = 'Rimons IELTS';
const NAMES = { live: 'Live Class', test: 'Mock Test', recorded: 'Class Recording', resources: 'Class Resources', message: 'Notice' };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// "21:00" -> "9 PM", "19:45" -> "7:45 PM"
const clockText = hm => {
  const [h, m] = hm.split(':').map(Number);
  return ((h % 12) || 12) + (m ? ':' + String(m).padStart(2, '0') : '') + (h < 12 ? ' AM' : ' PM');
};
// "2026-12-01" -> "1 Dec"
const dayText = ymd => { const [, mo, d] = ymd.split('-').map(Number); return d + ' ' + MONTHS[mo - 1]; };
const batchText = names => names.length <= 2 ? names.join(' & ') : names[0] + ' + ' + (names.length - 1) + ' more';

// "Live Class · Batch 82 · 9 PM, 1 Dec [Rimons IELTS]": what it is first, the brand last in brackets.
// start: "YYYY-MM-DDTHH:MM" for a timed class; day: "YYYY-MM-DD" when only the date is known;
// topic: a message template's name instead of the kind.
const branded = text => text + ' [' + BRAND + ']';
export function autoTitle({ kind, batches = [], start = '', day = '', topic = '' }) {
  const when = start ? clockText(start.slice(11, 16)) + ', ' + dayText(start.slice(0, 10)) : day ? dayText(day) : '';
  return branded([topic || NAMES[kind] || 'Notice', batchText(batches.filter(Boolean)), when].filter(Boolean).join(' · '));
}

// Messages a busy teacher sends often. Words in [brackets] are the details to fill in; the page will
// not make the email while any are left.
export const TEMPLATES = [
  { id: 'time-changed', label: 'Class time changed', topic: 'Class Time Changed',
    text: 'Dear students,\n\nOur next class has moved to [day, date] at [time] (Bangladesh time). The Zoom link and passcode will come in a separate email before the class.\n\nSorry for the change, and thank you for understanding.' },
  { id: 'running-late', label: 'Starting late today', topic: 'Class Starts Late Today',
    text: 'Dear students,\n\nToday\'s class will start about [15] minutes late. Please use the same Zoom link and passcode from the class email, and join a few minutes before the new start time.\n\nThank you for your patience.' },
  { id: 'homework', label: 'Homework reminder', topic: 'Homework Reminder',
    text: 'Dear students,\n\nPlease finish [the homework] before our next class on [day]. Bring your answers so we can check them together.\n\nRegular practice is what moves your band score.' },
  { id: 'missed-class', label: 'Missed a class', topic: 'Catch Up On The Missed Class',
    text: 'Dear students,\n\nIf you missed our last class, please watch the recording before the next class so you can follow along. The recording is in your email.\n\nReply to this email if you have any questions.' },
  { id: 'fee-reminder', label: 'Fee reminder', topic: 'Course Fee Reminder',
    text: 'Dear students,\n\nThis is a friendly reminder that the course fee for [month] is due by [date]. If you have already paid, thank you, and please ignore this message.\n\nReply to this email if you need any help with the payment.' },
  { id: 'exam-tips', label: 'Before your IELTS exam', topic: 'Before Your IELTS Exam',
    text: 'Dear students,\n\nFor those taking the IELTS exam soon: sleep well the night before, reach the test centre early, and bring the same ID you registered with. Read every question carefully and manage your time in each section.\n\nBest of luck. You are well prepared.' },
  { id: 'no-internet', label: 'Connection problem', topic: 'Class Paused For A Connection Problem',
    text: 'Dear students,\n\nWe had a connection problem during today\'s class. We will continue [at time / in the next class]. The recording of what we covered will be shared by email.\n\nSorry for the trouble.' },
];

// A recording keeps the name it has in Zoom, unless that is Zoom's default ("… Zoom Meeting",
// "Personal Meeting Room"); then the automatic title. A class V2 named "Live Class …" becomes "Class Recording …".
export function recordingTitle(zoomName, fallback) {
  const name = String(zoomName ?? '').trim();
  if (!name || /zoom meeting$|personal meeting room/i.test(name)) return fallback;
  const old = name.match(/^Rimons IELTS Live Class\b(.*)$/); // how 2.4.0 named its meetings
  return old ? branded(NAMES.recorded + old[1]) : name.replace(/^Live Class\b/, NAMES.recorded);
}
