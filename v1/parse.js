// Reads whatever the teacher pastes — a Zoom invitation, a recording's share text, a WhatsApp-style message,
// a bullet list, a bare link — and returns the class details, so nobody has to fill in boxes.
// Loaded by index.html as a plain script; it sets globalThis.parseZoom / minutesOf / clockOf / clockText,
// which v1/parse.test.mjs also uses.
{
  // A month name or its abbreviation, and nothing longer: "Mark 8" and "decided 5" are not dates.
  const MONTH = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)(?:uary|ruary|ch|il|e|y|ust|t|tember|ober|ember)?\\b\\.?';
  const MONTHS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
  const WEEKDAY = /\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)\b\.?/i;
  const DAYS = 'sun mon tue wed thu fri sat'.split(' ');
  const URL_RE = /\b(?:https?:\/\/[^\s<>"']+|(?:[\w-]+\.)*(?:zoom\.us|zoom\.com|meet\.google\.com|teams\.microsoft\.com|teams\.live\.com|youtube\.com|youtu\.be|drive\.google\.com|vimeo\.com|fb\.watch)\/[^\s<>"']+)/gi;
  // A bullet line that is really a detail (time, code, link…) is not an "in this class" item.
  const DETAIL = /\b(meeting\s*id|passcode|password|pass\s*code|pwd|time|date|duration|length|link|join|zoom|https?:|topic|title|agenda|today|tomorrow|tonight)\b|^\W*$/i;
  const LABEL_LINE = /^\W*(meeting\s*id|id|pass\w*|pwd|pin|time|date|when|duration|length|link|zoom|meet|agenda|topics?|plan|note|tip|homework|reminder)\b/i;
  // Invitation boilerplate and greetings: never the class title.
  const GREETING = /inviting you|^\s*join (zoom|the meeting|microsoft teams|meeting|on your computer)|microsoft teams meeting|click here to join|^\s*(hi|hello|dear|assalamu|salam|good (morning|evening))\b/i;
  const BULLET = /^\s*(?:[-•*–·▪◦✓✔]|\d+[.)])\s+/;

  const dateText = d => d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  const addDays = (now, n) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + n);

  // → { date: Date, span: matched text } or null. Numbers are day-first (12/01/2027 is 12 January), as in Bangladesh.
  function findDate(t, now) {
    const make = (y, mo, d, span) => {
      if (mo < 0 || mo > 11 || d < 1 || d > 31) return null;
      let date = new Date(y ?? now.getFullYear(), mo, d);
      // No year given and the day is well past: it means next year (a "Jan 3" pasted in December).
      if (y == null && date < addDays(now, -60)) date = new Date(now.getFullYear() + 1, mo, d);
      return { date, span };
    };
    let m;
    if ((m = t.match(/\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/))) return make(+m[1], +m[2] - 1, +m[3], m[0]);
    // An optional weekday in front ("Sat 12 Dec", "Saturday, Dec 12") belongs to the same date.
    const DAY = '(?:(?:sun|mon|tue|wed|thu|fri|sat)[a-z]*\\.?,?\\s+)?';
    if ((m = t.match(new RegExp('\\b' + DAY + MONTH + '\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b,?(?:\\s*(\\d{4}))?', 'i'))))
      return make(m[3] ? +m[3] : null, MONTHS.indexOf(m[1].toLowerCase()), +m[2], m[0]);
    if ((m = t.match(new RegExp('\\b' + DAY + '(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?' + MONTH + ',?(?:\\s*(\\d{4}))?', 'i'))))
      return make(m[3] ? +m[3] : null, MONTHS.indexOf(m[2].toLowerCase()), +m[1], m[0]);
    if ((m = t.match(/\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})\b/))) {
      let [d, mo] = [+m[1], +m[2]];
      if (mo > 12 && d <= 12) [d, mo] = [mo, d];
      return make(+m[3] < 100 ? 2000 + +m[3] : +m[3], mo - 1, d, m[0]);
    }
    // Day/month without a year ("on 7/12", "07/12 8pm"), only where it reads as a date, not "Task 1/2".
    if ((m = t.match(/(?:\b(?:on|date|dated)\s+|^\s*|[,|·]\s*)(\d{1,2})\/(\d{1,2})\b(?![/\d])/im)) || (m = t.match(/\b(\d{2})\/(\d{2})\b(?![/\d])/)))
      return make(null, +m[2] - 1, +m[1], m[1] + '/' + m[2]);
    if ((m = t.match(/\bday after tomorrow\b/i))) return { date: addDays(now, 2), span: m[0] };
    if ((m = t.match(/\b(tomorrow|tmrw|tmr)\b/i))) return { date: addDays(now, 1), span: m[0] };
    if ((m = t.match(/\b(today|tonight)\b/i))) return { date: addDays(now, 0), span: m[0] };
    if ((m = t.match(WEEKDAY))) {
      const want = DAYS.indexOf(m[1].toLowerCase().slice(0, 3));
      return { date: addDays(now, (want - now.getDay() + 7) % 7), span: m[0] };
    }
    return null;
  }

  // One clock time → minutes after midnight. No AM/PM: 13–23 and 0 are 24-hour, a leading zero (08:00) is
  // morning, and a plain 1–11 is evening (classes run in the evening) unless the text says morning.
  function toMinutes(h, min, ap, raw, morning) {
    h = +h; min = +(min || 0);
    if (h > 23 || min > 59) return null;
    if (ap) { h = (h % 12) + (ap[0].toLowerCase() === 'p' ? 12 : 0); }
    else if (h >= 1 && h <= 11 && !/^0/.test(raw) && !morning) h += 12;
    return h * 60 + min;
  }

  // Spaces only, never a line break: a time at the end of a line must not swallow the next line.
  const T = '(\\d{1,2})(?:[:.](\\d{2}))?[ \\t]*([ap]\\.?[ \\t]?m\\.?)?';
  // → { start, end (or null), span } in minutes after midnight, or null.
  function findTime(t) {
    const morning = /\bmorning\b/i.test(t);
    // Every candidate is tried: in "Task 1 — 8 to 9:30" the first one ("1 — 8") is not a range.
    const ranges = new RegExp('(?<![\\d/.-])' + T + '[ \\t]*(-|–|—|to|till|until)[ \\t]*' + T + '(?![\\d/.-])', 'gi');
    for (let range; (range = ranges.exec(t)); ranges.lastIndex = range.index + 1) {  // overlapping: "1 — 8" then "8 to 9:30"
      const [, h1, m1, a1, sep, h2, m2, a2] = range;
      // The end needs minutes or AM/PM; a bare start hour needs a word ("8 to 9:30") or a shared AM/PM ("8-9:30 PM").
      if (!(m2 || a2) || !(m1 || a1 || a2 || /^[a-z]/i.test(sep))) continue;
      const end = toMinutes(h2, m2, a2, h2, morning);
      let start = toMinutes(h1, m1, a1 || a2, h1, morning);
      if (start != null && end != null && start > end && !a1) start -= 12 * 60;
      // A class lasts at most four hours, so "Task 2 - 8:30pm" is a title and a time, not 2:00–8:30.
      if (start != null && end != null && end > start && end - start <= 240) return { start, end, span: range[0] };
    }
    let m = t.match(new RegExp('(?<![\\d/.-])(\\d{1,2})(?:[:.](\\d{2}))?[ \\t]*([ap]\\.?[ \\t]?m\\.?)(?![a-z])', 'i'));
    if (m) return { start: toMinutes(m[1], m[2], m[3], m[1], morning), end: null, span: m[0] };
    m = t.match(/(?<![\d/.-])(\d{1,2})[:.](\d{2})(?![\d/.-])/);
    if (m) return { start: toMinutes(m[1], m[2], '', m[1], morning), end: null, span: m[0] };
    m = t.match(/\bat\s+(\d{1,2})\b(?!\s*(?:min|h\b|hr|hour|%))/i);
    if (m) return { start: toMinutes(m[1], 0, '', m[1], morning), end: null, span: m[0] };
    return null;
  }

  // "1 h 30 min", "1.5 hours", "90 mins", "1:30", "an hour", "half an hour" → minutes, or 0.
  function minutesOf(s) {
    s = String(s || '');
    let m;
    if ((m = s.match(/(\d+(?:\.\d+)?)\s*(?:h|hrs?|hours?)\b\.?(?:\s*(?:and\s*)?(\d{1,2})\s*(?:m|mins?|minutes?)\b)?/i))) return Math.round(+m[1] * 60) + +(m[2] || 0);
    if ((m = s.match(/(\d{1,3})\s*(?:m|mins?|minutes?)\b/i))) return +m[1];
    if ((m = s.match(/^\s*(\d{1,2}):(\d{2})\s*$/))) return +m[1] * 60 + +m[2];
    if (/\bhalf an hour\b/i.test(s)) return 30;
    if (/\ban hour and a half\b/i.test(s)) return 90;
    if (/\b(an|one) hour\b/i.test(s)) return 60;
    return 0;
  }
  const lengthText = m => !m ? '' : (m >= 60 ? Math.floor(m / 60) + ' h' : '') + (m >= 60 && m % 60 ? ' ' : '') + (m % 60 ? (m % 60) + ' min' : '');

  // → { minutes, span } or null.
  function findLength(t) {
    // A labelled length wins; an unlabelled one must look like a class length, not "join 5 minutes early".
    const labelled = t.match(/\b(?:duration|length|runs?|lasts?|for)\b\s*[:\-–]?\s*((?:an?|one|half|\d)[^\n,;]{0,24})/i);
    const fromLabel = labelled ? minutesOf(labelled[1]) : 0;
    if (fromLabel >= 10) return { minutes: fromLabel, span: labelled[0] };
    const hours = t.match(/\(?(\d+(?:\.\d+)?)\s*(?:h|hrs?|hours?)\b(?:\s*(?:and\s*)?\d{1,2}\s*(?:m|mins?|minutes?)\b)?\)?/i);
    if (hours) return { minutes: minutesOf(hours[0]), span: hours[0] };
    const mins = t.match(/\(?(\d{2,3})\s*(?:mins?|minutes?)\b\)?/i);
    if (mins && +mins[1] >= 20) return { minutes: +mins[1], span: mins[0] };
    return null;
  }

  const clockText = min => {
    const h = Math.floor(min / 60) % 24, m = min % 60;
    return ((h % 12) || 12) + ':' + String(m).padStart(2, '0') + (h < 12 ? ' AM' : ' PM');
  };
  // "8:00 PM", "8pm", "20:00" typed in the Time box → minutes after midnight, or null.
  const clockOf = s => { const r = findTime(String(s || '')); return r ? r.start : null; };

  function cleanLink(u) {
    u = u.replace(/[).,;:!?\]]+$/, '');
    return /^https?:\/\//i.test(u) ? u : 'https://' + u;
  }

  function parseZoom(text, now = new Date()) {
    text = String(text || '').replace(/\r\n?/g, '\n');
    // Zoom's dial-in section is all phone numbers and repeated codes: nothing in it is needed.
    const cut = text.search(/\n\s*(?:-{3,}|one tap mobile|dial by your location|join by sip|join by h\.323)/i);
    const body = cut > 0 ? text.slice(0, cut) : text;
    const urls = (text.match(URL_RE) || []).map(cleanLink);
    const score = u => /zoom\.(us|com)\/(j|w|rec|my|s)\/|meet\.google|teams\.|youtu|drive\.google|vimeo|fb\.watch/i.test(u) ? 2 : /zoom\.(us|com)\/u\//i.test(u) ? 0 : 1;
    const link = urls.sort((a, b) => score(b) - score(a))[0] || '';
    const plain = body.replace(URL_RE, ' ');

    const live = /zoom\.(us|com)\/(j|w|s|my)\/|meet\.google|teams\./i.test(link);
    const recorded = /\/rec\/|youtu|drive\.google|vimeo|fb\.watch/i.test(link) || (!live && /\b(recording|recorded|replay)\b/i.test(plain));

    const idMatch = plain.match(/\b(?:meeting\s*)?id\s*(?:no\.?|number)?\s*[:#\-–]?\s*(\d[\d \-]{7,14}\d)/i);
    let idText = (idMatch ? idMatch[1].replace(/\D/g, '') : '') || ((link.match(/zoom\.(?:us|com)\/(?:j|w|s)\/(\d{9,11})/i) || [])[1] || '');

    let passcode = '', passSpan = '';
    for (const m of plain.matchAll(/\b(?:access\s+)?(passcode|password|pass\s*code|pwd|pin|pass|code)\b\s*(is\b|[:=\-–])?\s*([^\s,;]+)/gi)) {
      const value = m[3].replace(/[.)]+$/, '');
      // "Passcode 482913" needs no colon; the everyday words "pass", "code" and "pin" do ("you will pass 2 tests").
      const named = /^(passcode|password|pass\s*code|pwd)$/i.test(m[1]);
      if ((m[2] || (named && /\d/.test(value))) && !/^(is|the|for|and|to)$/i.test(value)) { passcode = value; passSpan = m[0]; break; }
    }

    // When: prefer a labelled line (Zoom's "Time:" / "Date:"), else anywhere in the text.
    const whenLine = (plain.match(/^\s*(?:start\s*time|time|date|when|schedule)\s*[:\-–]\s*(.+)$/im) || [])[1] || plain;
    const date = findDate(whenLine, now) || findDate(plain, now);
    const noDate = s => date ? s.split(date.span).join(' ') : s;
    const time = findTime(noDate(whenLine)) || findTime(noDate(plain).replace(/\b(?:meeting\s*)?id\b[^\n]*/gi, ' '));
    const len = time?.end != null ? null : findLength(plain);
    const minutes = time?.end != null ? time.end - time.start : len?.minutes || 0;

    // Values with no labels, one after another ("…\n812 3456 7890\n482913" or "…, 482913"): once dates, times and
    // lengths are out, a lone 9–12 digit number is the meeting ID and a lone short code with a digit is the passcode.
    let bareId = '';
    const known = [date?.span, time?.span, len?.span].filter(Boolean);
    const bits = known.reduce((s, sp) => s.split(sp).join('\n'), plain).split(/\n|[|;·]|,\s+/).map(s => s.trim()).filter(Boolean);
    for (const b of bits) {
      const digits = b.replace(/[\s-]/g, '');
      if (!idText && /^\d[\d \-]{7,14}\d$/.test(b) && /^\d{9,12}$/.test(digits)) { idText = digits; bareId = b; }
      else if (!passcode && /^[\w@#$%&*!?.-]{4,12}$/.test(b) && /\d/.test(b) && !/^\d{9,}$/.test(digits) &&
        !/^(19|20)\d{2}$/.test(b) && !/^(batch|class|task|part|unit|lesson|module|section|room|b)[-_.]?\d+$/i.test(b)) { passcode = b; passSpan = b; }
    }
    // Grouped the way Zoom and Teams print it: 812 3456 7890, 987 654 3210, 123 456 789, 123 456 789 012.
    const groups = { 9: [3, 3, 3], 10: [3, 3, 4], 11: [3, 4, 4], 12: [3, 3, 3, 3] }[idText.length];
    let at = 0;
    const meetingId = groups ? groups.map(n => idText.slice(at, at += n)).join(' ') : '';

    // Title: a labelled one, else the first line that reads like a name once dates, times, codes and lengths
    // are taken out of it ("Reading class 12/12/2026 20:00 passcode-ab12" gives "Reading class").
    const spans = [date?.span, time?.span, passSpan, idMatch?.[0], bareId, len?.span].filter(Boolean).map(s => s.trim());
    const strip = l => {
      for (const sp of spans) l = l.split(sp).join(' ');
      return l
        .replace(/\b(bd|bst|bdt|dhaka|bangladesh)(\s+time)?\b/gi, ' ')                  // time zone words
        .replace(/\b(this\s+)?(morning|afternoon|evening|night)\b/gi, ' ')              // left over from "tomorrow morning 9.30"
        .replace(/\b(at|on|from|today|tonight|tomorrow)\b\s*(?=[,.\-–|·)]|$)/gi, ' ')
        .replace(/\b(at|on|from)\s+(?=(for|to|with|in|and)\b)/gi, ' ')                  // "Join us at 8pm for" → "Join us for"
        .replace(/\(\s*\)|\[\s*\]/g, ' ')                                                // "(Dec 5)" once the date is out
        .replace(/(\s*[|·•,\-–—]\s*){2,}/g, ' · ')                                      // "Mock |  | " → one separator
        .replace(/^[^\p{L}\p{N}]+|[\s,.\-–—|·:(]+$/gu, '').replace(/\s{2,}/g, ' ').trim();
    };
    const labelled = plain.match(/^\s*(?:topic|title|lesson|subject|session|module|course|class name)\s*[:\-–]\s*(.+)$/im);
    let title = labelled ? strip(labelled[1]) : plain.split('\n')
      .filter(l => !GREETING.test(l) && !BULLET.test(l) && !LABEL_LINE.test(l))
      .map(strip).find(l => /\p{L}.*\p{L}.*\p{L}/u.test(l) && l.length <= 140) || '';
    if (/zoom meeting$|personal meeting room/i.test(title)) title = '';

    // "In this class": a labelled list, bullet lines, and "we will …" sentences.
    const agenda = [];
    const add = s => {
      s = s.replace(/^[^\p{L}\p{N}]+/u, '').replace(/[.;,]+$/, '').trim();
      if (s.length >= 3 && agenda.length < 6 && !agenda.includes(s)) agenda.push(s[0].toUpperCase() + s.slice(1, 120));
    };
    const head = plain.match(/^\s*(?:agenda|topics|activities|today'?s (?:plan|activities|topics?|class)|in this class|plan|contents?|what we(?:'ll| will) (?:do|cover|learn))\s*[:\-–]\s*(.*)$/im);
    if (head && head[1]) head[1].split(/\s*[,;]\s*|\s+and\s+(?=[a-z])/i).forEach(add);
    for (const m of plain.matchAll(/^\s*(?:[-•*–·▪◦✓✔]|\d+[.)])\s+(.+)$/gm)) if (!DETAIL.test(m[1])) add(m[1]);
    for (const m of plain.matchAll(/\bwe(?:'ll| will| are going to)\s+(?!be\b|start\b|meet\b|see\b)([^.!\n]{3,})/gi)) add(m[1]);

    // A paste with no labels at all: plain text lines after the title are what the class covers.
    if (!agenda.length && title && !/^\s*\p{L}[\p{L} '’]{0,24}:/mu.test(plain)) {
      let afterTitle = false;
      for (const l of plain.split('\n')) {
        if (GREETING.test(l) || BULLET.test(l)) continue;
        const s = strip(l);
        if (!afterTitle) { afterTitle = s === title; continue; }
        if (/\p{L}{2,}\s+\p{L}{2,}/u.test(s)) add(s);
      }
    }

    const noteMatch = plain.match(/^\s*(note|tip|homework|remember|reminder|p\.?s\.?)\s*[:\-–]\s*(.+)$/im);
    const note = !noteMatch ? '' : /homework|reminder/i.test(noteMatch[1])
      ? noteMatch[1][0].toUpperCase() + noteMatch[1].slice(1).toLowerCase() + ': ' + noteMatch[2].trim() : noteMatch[2].trim();

    return {
      kind: link ? (recorded ? 'recorded' : 'live') : '',
      title,
      date: date ? dateText(date.date) : '',
      time: time ? clockText(time.start) : '',
      length: lengthText(minutes > 0 && minutes < 600 ? minutes : 0),
      link,
      meetingId: recorded ? '' : meetingId,
      passcode,
      agenda: agenda.join('\n'),
      note,
    };
  }

  Object.assign(globalThis, { parseZoom, minutesOf, clockOf, clockText });
}
