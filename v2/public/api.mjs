import { uploadAttachments } from './attachments.mjs';
import { autoTitle, recordingTitle, TEMPLATES } from './titles.mjs';

const expired = 'You are signed out. Sign in again to continue; choose any files again afterwards.';
async function checkResponse(response) {
  if (response.ok) return response;
  let message = `The request failed (${response.status}).`, extra = {};
  if (response.status === 401) message = expired;
  else {
    const body = await response.json().catch(() => null);
    if (typeof body?.error === 'string') message = body.error;
    if (body?.uncertain === true) extra = {uncertain: true, draftsUrl: body.draftsUrl};
  }
  throw Object.assign(new Error(message), {status: response.status}, extra);
}

export async function rpc(fn, args) {
  const response = await fetch('/v2/api/' + fn, {
    method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
    headers: {'Content-Type': 'application/json'}, body: JSON.stringify(args),
  });
  return (await checkResponse(response)).json();
}

export function fileMetadata(files) {
  if (files.length > 15 || files.reduce((n, f) => n + f.size, 0) > 18 * 1024 * 1024) {
    throw new Error('Choose up to 15 files, 18 MB in total.');
  }
  return files.map(({name, type, size}) => ({name, mime: type || '', size}));
}

// One retryable operation per unchanged form, never persisted or shared between tabs.
export function draftRequests({origin, rpc: post = rpc, fetch: get = fetch, upload}) {
  let pending = null, busy = false;
  function observe(form, files) {
    if (pending && (pending.key !== JSON.stringify(form) || files.length !== pending.files.length ||
        files.some((f, i) => f !== pending.files[i]))) pending = null;
  }
  async function run(form, selected) {
    if (busy) throw new Error('This draft is already being prepared.');
    const files = Object.freeze([...selected]);
    // Derive metadata from the same File handles we will pass to Gmail, before any await.
    form = {...form, files: fileMetadata(files)};
    observe(form, files);
    const key = JSON.stringify(form);
    const op = pending ??= {id: crypto.randomUUID(), key, files};
    busy = true;
    try {
      if (!op.messageId) {
        const {attachment, ...ready} = await post('prepareDraft', [op.id, JSON.parse(key)]);
        op.ready = ready;
        if (!attachment) { pending = null; return ready; } // Completed requests need no upload, even when files were selected.
        if (!files.length) throw new Error('The files for this draft are not available in this tab.');
        const {uploadUrl, owner, recipients, subject, text, html, bannerUrl} = attachment;
        // Drafts now link the banner from a public address; embed one only if the server still asks for it.
        let bannerBytes;
        if (bannerUrl !== undefined) {
          const banner = new URL(bannerUrl, origin);
          if (!bannerUrl || banner.origin !== origin || !/^https?:$/.test(banner.protocol) || banner.username || banner.password) {
            throw new Error('Invalid draft banner address.');
          }
          const response = await checkResponse(await get(banner.href, {mode: 'same-origin', credentials: 'same-origin', redirect: 'error'}));
          bannerBytes = new Uint8Array(await response.arrayBuffer());
        }
        const {messageId} = await upload(uploadUrl, {owner, recipients, subject, text, html, bannerBytes}, op.files);
        if (!messageId || typeof messageId !== 'string') throw new Error('Gmail did not confirm the attachment update.');
        op.messageId = messageId;
      }
      // A finish failure must not upload again, even if Gmail accepted the first PUT.
      const links = await post('finishDraft', [op.id, op.messageId]);
      pending = null;
      return {...op.ready, ...links};
    } catch (e) {
      // The server cannot settle an unconfirmed create; after the teacher checks, start afresh.
      if (e.uncertain) pending = null;
      throw e;
    } finally { busy = false; }
  }
  return {run, observe, get retryable() { return !!pending; }, get draftsUrl() { return pending?.ready?.draftsUrl; }, get id() { return pending?.id; }};
}

export function gmailLink(value, exact) {
  try {
    const url = new URL(value);
    if (url.origin !== 'https://mail.google.com' || url.username || url.password || url.pathname !== '/mail/') return '';
    if ([...url.searchParams].length !== 1 || !/^[^\s@]+@[^\s@]+$/.test(url.searchParams.get('authuser') || '')) return '';
    if (!(exact ? /^#drafts\?compose=[a-zA-Z0-9_-]+$/ : /^#drafts$/).test(url.hash)) return '';
    return url.href;
  } catch { return ''; }
}

// Reserve a tab inside the click gesture, not after the async draft operation. Sever
// its opener before writing anything; the user's Gmail tab must not control this app.
export function reserveGmailTab(open = () => window.open('about:blank', '_blank')) {
  let tab;
  try {
    tab = open();
    if (tab) {
      tab.opener = null;
      if (tab.opener !== null) throw new Error('Cannot detach tab.');
      tab.document.title = 'Preparing your Gmail draft';
      tab.document.body.textContent = 'Preparing your Gmail draft… This tab opens it when it is ready. Nothing is sent until you press Send in Gmail.';
      try { // Looks only; the words above are what matter.
        tab.document.body.style.cssText = 'margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;box-sizing:border-box;background:#F4F6FB;color:#3B4660;font:17px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;text-align:center';
      } catch {}
    }
  } catch { tab?.close(); tab = null; }
  return exactUrl => {
    try {
      if (!tab || tab.closed || tab.location.href !== 'about:blank') return false;
      const href = gmailLink(exactUrl, true);
      if (!href) { tab.close(); return false; }
      tab.location.replace(href);
      return true;
    } catch { return false; } // Closed, blocked or navigated away: the ready card still has the links.
  };
}

function startUI() {
  const drafts = draftRequests({origin: location.origin, upload: uploadAttachments});
  let drafting = false;
  let tpl = null, msgTouched = false; // the ready message in use, and whether its title was typed over
  let hold = ''; // why the email can be seen but not yet made into a draft ("Pick a batch …")
  let titleTouched = false, batches = [], zoomOn = false, recsOn = false, kind = 'live', paste = { live: false, recorded: false }, recs = null, kit = null, timer, seq = 0;
  const pasted = { live: '', recorded: '' };
  // Several batches: `picked` is the main batch, `also` the others (up to 9 more). Single is the default.
  let multi = false, also = [];
  const MAX_BATCHES = 10;
  let theme = 'light'; // the email's theme; every visit starts on light
  let res = [], links = [], off = '', backDay = '', remPick = '', lastReason = '', lenFor = '';
  let day = '', clock = '', stack = [], picked = '', detailName = '', detailEmails = [], editingName = '', lastCheck = { emails: [], skipped: [] }, checkTimer, checkSeq = 0;
  const $ = id => document.getElementById(id);
  $('signOut').addEventListener('click', async () => {
    const button = $('signOut'); button.disabled = true;
    try {
      const r = await fetch('/v2/auth/logout', {method: 'POST', credentials: 'same-origin', mode: 'same-origin'});
      if (r.status !== 401) await checkResponse(r);
      location.replace('/v2/');
    } catch (e) { say(e.message, false); button.disabled = false; }
  });
  $('navClass').addEventListener('click', () => go('class'));
  $('navNotice').addEventListener('click', () => go('notice'));
  $('navBatches').addEventListener('click', () => go('batches'));
  $('firstBatch').addEventListener('click', () => openEdit(''));
  $('pasteLive').addEventListener('click', () => usePaste(true));
  $('addLink').addEventListener('click', () => addLink());
  $('pasteRecording').addEventListener('click', () => usePaste(true));
  $('backToPick').addEventListener('click', () => usePaste(false));
  $('anotherEmail').addEventListener('click', () => hideReady());
  $('copyDesign').addEventListener('click', () => copyDesign());
  $('copySubject').addEventListener('click', () => copySubject());
  $('copyStudents').addEventListener('click', () => copyStudents());
  $('sendBtn').addEventListener('click', () => doSend());
  addEventListener('beforeunload', e => { if (drafting || res.length || editDirty()) { e.preventDefault(); e.returnValue = ''; } });
  $('newBatch').addEventListener('click', () => openEdit(''));
  $('closeSheet').addEventListener('click', () => guard(back));
  $('batchDraft').addEventListener('click', () => sendTo(detailName));
  $('editEmails').addEventListener('click', () => openEdit(detailName));
  $('copyDetail').addEventListener('click', () => copyEmails(detailEmails));
  $('saveBtn').addEventListener('click', () => doSave());
  $('copyBtn').addEventListener('click', () => copyEmails(lastCheck.emails));
  $('delBtn').addEventListener('click', () => askDelete(true));
  $('cancelDelete').addEventListener('click', () => askDelete(false));
  $('delYes').addEventListener('click', () => doDelete());
  // The kinds of email, grouped under the Class and Notice tabs. color = the dot and the active icon.
  const ICON = {
    live: '<path d="m16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5"/><rect x="2" y="6" width="14" height="12" rx="2"/>',
    recorded: '<circle cx="12" cy="12" r="10"/><path d="m10 8 6 4-6 4z"/>',
    reminder: '<path d="M10.268 21a2 2 0 0 0 3.464 0"/><path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326"/>',
    test: '<rect width="8" height="4" x="8" y="2" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="m9 14 2 2 4-4"/>',
    resources: '<path d="M12 7v14"/><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"/>',
    noclass: '<path d="M8 2v4"/><path d="M16 2v4"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M3 10h18"/><path d="m14 14-4 4"/><path d="m10 14 4 4"/>',
    message: '<path d="m3 11 18-5v12L3 14v-3z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/>',
  };
  const KIND = {
    live: { tab: 'class', label: 'Live class', color: '#16A34A' },
    recorded: { tab: 'class', label: 'Recording', color: '#B5660A' },
    reminder: { tab: 'class', label: 'Reminder', color: '#0D9488' },
    test: { tab: 'notice', label: 'Mock test', color: '#7C3AED' },
    resources: { tab: 'notice', label: 'Resources', color: '#2563EB' },
    noclass: { tab: 'notice', label: 'No class', color: '#64748B' },
    message: { tab: 'notice', label: 'Message', color: '#DB2777' },
  };
  const svg = (paths, cls) => '<svg class="ico' + (cls ? ' ' + cls : '') + '" viewBox="0 0 24 24" aria-hidden="true">' + paths + '</svg>';
  const kindDot = k => '<i class="dot" style="background:' + (Object.hasOwn(KIND, k) ? KIND[k] : KIND.live).color + '"></i>';

  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many || one + 's');
  const hoursShort = m => !m ? '0m' : m < 60 ? m + 'm' : Math.floor(m / 60) + 'h' + (m % 60 ? ' ' + (m % 60) + 'm' : '');
  // Shrinks any stat figure that still does not fit its column (never below 14px); last resort is its short form.
  function fitStats() {
    document.querySelectorAll('.stat .n').forEach(n => {
      n.style.fontSize = '';
      if (n.dataset.full) n.textContent = n.dataset.full;
      let f = parseFloat(getComputedStyle(n).fontSize);
      while (n.scrollWidth > n.clientWidth && f > 14) { f -= 1; n.style.fontSize = f + 'px'; }
      if (n.scrollWidth > n.clientWidth && n.dataset.short) n.textContent = n.dataset.short;
    });
  }
  addEventListener('resize', fitStats);
  const hours = m => !m ? '0 min' : m < 60 ? m + ' min' : Math.floor(m / 60) + ' h' + (m % 60 ? ' ' + (m % 60) + ' min' : '');
  const pref = k => 'classMailV2:' + k;
  const store = (k, v) => { try { v === undefined ? localStorage.removeItem(pref(k)) : localStorage.setItem(pref(k), v); } catch (e) {} };
  const read = k => { try { return localStorage.getItem(pref(k)) || ''; } catch (e) { return ''; } };

  // One message at a time, as a toast where the eye already is: no page jump. Successes fade after a few
  // seconds; errors stay until closed. Inside an open sheet the toast goes in the sheet, above its backdrop.
  function say(text, ok, action) {
    const host = document.querySelector('dialog[open]') || document.body;
    let box = host.querySelector(':scope > .toasts');
    if (!box) { box = document.createElement('div'); box.className = 'toasts'; box.setAttribute('aria-live', 'polite'); host.append(box); }
    const t = document.createElement('div');
    t.className = 'toast ' + (ok ? 'ok' : 'err'); t.setAttribute('role', ok ? 'status' : 'alert');
    const p = document.createElement('span'); p.className = 'toast-text'; p.textContent = text; t.append(p);
    if (action) { const b = document.createElement('button'); b.className = 'toast-act'; b.textContent = action.label; b.onclick = action.run; t.append(b); }
    const x = document.createElement('button'); x.className = 'toast-x'; x.setAttribute('aria-label', 'Close message');
    x.innerHTML = svg('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>'); x.onclick = () => t.remove(); t.append(x);
    document.querySelectorAll('.toasts').forEach(b => b.replaceChildren());
    box.append(t);
    if (ok) setTimeout(() => t.remove(), 4500);
  }
  const unsay = () => document.querySelectorAll('.toasts').forEach(b => b.replaceChildren());
  function call(fn, args, onOk, btn, onFail) {
    if (btn) { btn.disabled = true; btn.classList.add('busy'); }
    const done = () => { if (btn) { btn.disabled = false; btn.classList.remove('busy'); } };
    rpc(fn, args).then(r => { done(); onOk(r); }).catch(e => {
      done();
      if (onFail) onFail(e);
      if (!onFail || e.status === 401) say(e.message, false, e.status === 401 ? { label: 'Sign in again', run: () => location.reload() } : null);
    });
  }

  // ---- day and time pickers (device time = Bangladesh time) ----
  const pad = n => String(n).padStart(2, '0');
  const ymd = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MO = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const clock12 = t => { const [h, m] = t.split(':').map(Number); return ((h % 12) || 12) + ':' + pad(m) + (h < 12 ? ' AM' : ' PM'); };
  const CAL = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M16 2v4"/><path d="M8 2v4"/><path d="M3 10h18"/></svg>';

  const addDay = (v, n) => { const [y, m, d] = v.split('-').map(Number); return ymd(new Date(y, m - 1, d + n)); };
  // A row of day cards (two weeks from `from`, default today) plus Other for the phone's calendar.
  function dayCards(id, value, onPick, from) {
    const box = $(id); box.innerHTML = '';
    const today = ymd(new Date()), list = [];
    for (let i = 0; i < 14; i++) list.push(addDay(from || today, i));
    if (value && !list.includes(value)) list.push(value);
    list.forEach(v => {
      const [y, m, d] = v.split('-').map(Number);
      const l = document.createElement('label'); l.className = 'day';
      l.innerHTML = '<input type="radio"><span class="wd"></span><span class="dn"></span><span class="mo"></span>';
      const r = l.querySelector('input'); r.name = id; r.value = v; r.checked = v === value;
      r.setAttribute('aria-label', WD[new Date(y, m - 1, d).getDay()] + ' ' + d + ' ' + MO[m - 1]);
      r.onchange = () => onPick(v);
      l.querySelector('.wd').textContent = v === today ? 'Today' : WD[new Date(y, m - 1, d).getDay()];
      l.querySelector('.dn').textContent = d;
      l.querySelector('.mo').textContent = MO[m - 1];
      box.append(l);
    });
    const other = document.createElement('label'); other.className = 'day other';
    other.innerHTML = CAL + '<span class="mo">Other</span><input type="date" class="native" aria-label="Pick another date">';
    const inp = other.querySelector('input'); inp.min = list[0];
    inp.onchange = () => { if (inp.value) onPick(inp.value); };
    box.append(other);
    const sel = box.querySelector('input[type=radio]:checked');
    if (sel && $('readyCard').hidden) sel.parentElement.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  function renderDays() { dayCards('days', day, v => { day = v; renderDays(); syncWhen(); }); }

  // Length chips: classes and tests have different usual lengths. The last one picked is kept.
  const LENGTHS = { live: [[60, '1 h'], [90, '1.5 h'], [120, '2 h']], test: [[60, '1 h'], [120, '2 h'], [165, '2 h 45 min']] };
  function renderLengths() {
    const set = kind === 'test' ? 'test' : 'live';
    if (lenFor === set) return;
    lenFor = set;
    const keep = read('len2:' + set) || String(LENGTHS[set][set === 'test' ? 2 : 1][0]);
    const box = $('lenChips'); box.innerHTML = '';
    LENGTHS[set].forEach(([v, t]) => {
      const l = document.createElement('label');
      l.innerHTML = '<input type="radio" name="minutes"><span></span>';
      const r = l.querySelector('input'); r.value = v; r.checked = String(v) === keep;
        r.onchange = () => { store('len2:' + set, String(v)); syncWhen(); };
      l.querySelector('span').textContent = t;
      box.append(l);
    });
  }

  // Time is one field in three parts (hour : minutes AM/PM); each part opens the phone's own picker.
  function buildClock() {
    for (let h = 1; h <= 12; h++) $('hh').add(new Option(String(h), String(h)));
    for (let m = 0; m < 60; m += 5) $('mm').add(new Option(pad(m), pad(m)));
    useTime(STARTS[0]); // opens at the first usual start time, 7:45 PM
    ['hh', 'mm'].forEach(id => $(id).addEventListener('change', readClock));
    document.querySelectorAll('input[name=ap]').forEach(r => r.addEventListener('change', readClock));
  }
  function setClock(t) {
    const [h, m] = t.split(':').map(Number);
    $('hh').value = String((h % 12) || 12); $('mm').value = pad(m - (m % 5));
    document.querySelector('input[name=ap][value=' + (h < 12 ? 'AM' : 'PM') + ']').checked = true;
    clock = pad(h) + ':' + pad(m - (m % 5));
  }
  function readClock() {
    const h = (Number($('hh').value) % 12) + (document.querySelector('input[name=ap]:checked')?.value === 'PM' ? 12 : 0);
    clock = pad(h) + ':' + $('mm').value;
    syncWhen();
  }

  function syncWhen() {
    markQuick(); showEnds();
    const start = day && clock ? day + 'T' + clock : '';
    $('start').value = start;
    schedule(0);
  }
  function resetWhen() {
    day = ymd(new Date());
    useTime(clock); syncWhen(); // same time again, tomorrow if it has already passed today
  }

  // ---- sheet: a stack of {view, name}; x and Esc go back one step, the dimmed area closes it ----
  const sheet = $('sheet');
  function showSheet(view, title) {
    $('detail').hidden = view !== 'detail'; $('edit').hidden = view !== 'edit';
    $('sheetTitle').textContent = title; $('sheetBody').scrollTop = 0; $('discardAsk').hidden = true;
    if (!sheet.open) { sheet.classList.remove('closing'); sheet.showModal(); }
  }
  function openDetail(name) { stack.push({ view: 'detail', name }); renderDetail(name); }
  function openEdit(name) { stack.push({ view: 'edit', name }); renderEdit(name); }
  function back() {
    stack.pop();
    const top = stack[stack.length - 1];
    if (!top) return closeSheet();
    if (top.view === 'detail') renderDetail(top.name); else renderEdit(top.name);
  }
  function closeSheet() {
    stack = [];
    if (!sheet.open) return;
    sheet.classList.add('closing');
    setTimeout(() => { sheet.close(); sheet.classList.remove('closing'); }, matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 190);
  }
  let editLoaded = '', leaving = null;
  const editDirty = () => stack.at(-1)?.view === 'edit' && ($('bName').value.trim() !== editingName || $('bEmails').value !== editLoaded);
  function guard(leave) {
    if (!editDirty()) return leave();
    leaving = leave; $('discardAsk').hidden = false;
    $('discardAsk').scrollIntoView({ block: 'nearest', behavior: 'smooth' }); $('keepEditing').focus();
  }
  $('keepEditing').addEventListener('click', () => { $('discardAsk').hidden = true; leaving = null; $('bEmails').focus(); });
  $('discardYes').addEventListener('click', () => { $('discardAsk').hidden = true; const go = leaving; leaving = null; editLoaded = $('bEmails').value; editingName = $('bName').value.trim(); go?.(); });
  sheet.addEventListener('cancel', e => { e.preventDefault(); guard(back); });
  sheet.addEventListener('click', e => {
    if (e.target !== sheet) return;
    const r = sheet.getBoundingClientRect();
    if (e.clientY < r.top || e.clientY > r.bottom || e.clientX < r.left || e.clientX > r.right) guard(closeSheet);
  });

  // ---- screens ----
  // Class and Notice share one screen; each tab remembers the kind used last.
  function go(view) {
    const send = view !== 'batches';
    $('send').hidden = !send; $('batches').hidden = send;
    [['navClass', 'class'], ['navNotice', 'notice'], ['navBatches', 'batches']].forEach(([id, v]) => $(id).classList.toggle('on', v === view));
    unsay();
    if (send) {
      store('tab', view);
      if (KIND[kind].tab !== view) {
        if (!$('readyCard').hidden) hideReady();
        const k = read('kind:' + view);
        setKind(KIND[k] && KIND[k].tab === view ? k : view === 'class' ? 'live' : 'test');
      }
    }
    if (view === 'batches') renderBatchList();
    window.scrollTo(0, 0);
  }

  // ---- send ----
  function current() { return picked; }
  function minutes() { const r = document.querySelector('input[name=minutes]:checked'); return r ? r.value : '60'; }
  function chosenRec() { const r = document.querySelector('input[name=rec]:checked'); return r && recs ? recs[Number(r.value)] : null; }
  // live and recorded can come from Zoom or from a pasted invitation/link; the other kinds have no source.
  function source() {
    if (kind !== 'live' && kind !== 'recorded') return '';
    if (!zoomOn || paste[kind] || (kind === 'recorded' && !recsOn)) return 'paste';
    return 'zoom';
  }
  function testWhere() { const r = document.querySelector('input[name=where]:checked'); return zoomOn && r ? r.value : 'link'; }
  function reason() { const r = document.querySelector('input[name=reason]:checked'); return r ? r.value : ''; }
  const timed = () => kind === 'test' || (kind === 'live' && source() === 'zoom');
  const activeFiles = () => kind === 'resources' ? res : [];
  function form() {
    const src = source();
    return {
      batch: current(), also: multi ? also.slice() : [], type: kind, source: src, tip: $('tip').value,
      title: timed() ? $('zTitle').value : kind === 'resources' ? $('resTitle').value : kind === 'message' ? $('msgTitle').value : $('title').value,
      start: $('start').value, minutes: minutes(), invite: $('invite').value, rec: chosenRec(),
      where: testWhere(), testLink: $('testLink').value,
      classId: remPick,
      files: fileMetadata(activeFiles()), links: kind === 'resources' ? links.slice() : [],
      note: kind === 'resources' ? $('resNote').value : $('breakNote').value,
      from: off, back: backDay, reason: reason(),
      message: $('msgText').value, theme,
    };
  }

  function renderKinds() {
    const box = $('kinds'); box.innerHTML = '';
    Object.keys(KIND).filter(k => KIND[k].tab === KIND[kind].tab).forEach(k => {
      const b = document.createElement('button');
      b.className = k === kind ? 'on' : ''; b.style.setProperty('--k', KIND[k].color);
      b.setAttribute('aria-pressed', k === kind);
      b.innerHTML = svg(ICON[k]) + '<span></span>';
      b.querySelector('span').textContent = KIND[k].label;
      b.onclick = () => { if (k !== kind) { if (!$('readyCard').hidden) hideReady(); setKind(k); } };
      box.append(b);
    });
  }
  function setKind(k) {
    kind = k; store('kind:' + KIND[k].tab, k);
    // Show this kind's sample at once; the real preview replaces it when ready. The last kind's email never lingers.
    if ($('readyCard').hidden && !drafting) hidePreview();
    titleTouched = false; fillTitle();
    renderKinds(); applyMode();
  }
  function usePaste(on) { paste[kind] = on; applyMode(); }
  function applyMode() {
    const src = source();
    $('liveZoom').hidden = !timed();
    $('recPick').hidden = !(kind === 'recorded' && src === 'zoom');
    $('pasteBox').hidden = src !== 'paste';
    $('backToPick').hidden = !(zoomOn && (kind === 'live' || recsOn));
    $('backToPick').textContent = kind === 'live' ? 'Create the Zoom meeting from here instead' : 'Pick from Zoom recordings instead';
    $('titleWrap').hidden = !(kind === 'recorded' || (kind === 'live' && src === 'paste'));
    $('pasteLabel').textContent = kind === 'live' ? 'Zoom invitation' : 'Recording link';
    if (Object.hasOwn(pasted, kind)) $('invite').value = pasted[kind];
    $('invite').placeholder = kind === 'live'
      ? 'In Zoom: Meetings › your class › Copy invitation, then paste it here'
      : 'Paste the recording share link (and its passcode, if it has one)';
    $('zTitle').placeholder = kind === 'test' ? 'Such as Full mock test 3' : 'Such as Writing Task 2';
    $('title').placeholder = kind === 'live' ? 'Same as the Zoom meeting' : 'Same as the recording';
    $('pasteLive').hidden = kind !== 'live';
    $('whereRow').hidden = kind !== 'test';
    $('whereZoom').hidden = !zoomOn;
    $('testLink').hidden = testWhere() !== 'link';
    $('remBox').hidden = kind !== 'reminder';
    $('resBox').hidden = kind !== 'resources';
    $('breakBox').hidden = kind !== 'noclass';
    $('msgBox').hidden = kind !== 'message';
    $('tipWrap').hidden = kind === 'message';
    $('zoomNote').hidden = !$('zoomNote').textContent || !['live', 'recorded', 'test'].includes(kind);
    if (timed()) { renderLengths(); renderQuick(); syncWhen(); }
    if (kind === 'recorded' && src === 'zoom' && recs === null) loadRecs();
    if (kind === 'reminder') renderRem();
    if (kind === 'noclass') renderBreak();
    schedule(0);
  }

  // ---- reminder: pick one of the batch's upcoming classes; the email reuses its link ----
  function renderRem() {
    const b = batches.find(x => x.name === picked);
    const up = (b && b.upcoming) || [];
    if (!up.some(u => u.id === remPick)) remPick = up[0] ? up[0].id : '';
    const list = $('remList'); list.innerHTML = '';
    if (!up.length) {
      list.innerHTML = '<p class="empty">No upcoming class for this batch. Make the live class first, then remind them here</p>';
      const mk = document.createElement('button'); mk.className = 'link'; mk.textContent = 'Make a live class'; mk.onclick = () => setKind('live');
      list.append(mk);
      return;
    }
    up.forEach(u => {
      const l = document.createElement('label'); l.className = 'rec';
      l.innerHTML = '<input type="radio" name="rem">' + kindDot(u.type) + '<div><b></b><span></span></div>';
      const r = l.querySelector('input'); r.checked = u.id === remPick;
      r.onchange = () => { remPick = u.id; schedule(0); };
      l.querySelector('b').textContent = u.title;
      l.querySelector('div span').textContent = whenShort(u.start) + ' · ' + (u.type === 'test' ? 'Mock test' : 'Live class');
      list.append(l);
    });
  }

  // ---- no class: first day off and the day classes start again ----
  function renderBreak() {
    if (!off) off = ymd(new Date());
    if (!backDay || backDay <= off) backDay = addDay(off, 1);
    dayCards('offDays', off, v => { off = v; renderBreak(); schedule(0); });
    dayCards('backDays', backDay, v => { backDay = v; renderBreak(); schedule(0); }, addDay(off, 1));
  }
  // Reason is optional: tapping the chosen one again clears it.
  document.querySelectorAll('input[name=reason]').forEach(r => r.addEventListener('click', () => {
    if (lastReason === r.value) { r.checked = false; lastReason = ''; } else lastReason = r.value;
    schedule(0);
  }));

  // ---- resources: the selection is only File handles in this tab; preview receives metadata ----
  const fmtSize = b => !b ? '0 B' : b < 1048576 ? Math.max(1, Math.round(b / 1024)) + ' KB' : (b / 1048576).toFixed(b < 10485760 ? 1 : 0) + ' MB';
  const extOf = n => ((String(n).match(/\.([a-z0-9]{1,5})$/i) || [])[1] || 'file').toUpperCase().slice(0, 4);
  function addFiles(list) {
    if (drafting) return;
    const next = res.concat([...list]);
    $('files').value = '';
    try { fileMetadata(next); }
    catch (e) { $('fileNote').textContent = 'No files added. ' + e.message; return; }
    if (!$('readyCard').hidden) hideReady();
    $('fileNote').textContent = '';
    res = next; renderFiles(); schedule(0);
  }
  function removeFile(i) {
    if (drafting) return;
    res.splice(i, 1); $('fileNote').textContent = '';
    renderFiles(); schedule(0);
  }
  function addLink() {
    let u;
    try { u = new URL($('linkIn').value.trim()); } catch {}
    if (!u || !['https:', 'http:'].includes(u.protocol) || u.username || u.password) {
      $('linkNote').textContent = 'Enter a full https:// or http:// link.'; return;
    }
    links.push(u.href); $('linkNote').textContent = ''; $('linkIn').value = '';
    renderFiles(); schedule(0);
  }
  function renderFiles() {
    const box = $('fileList'); box.replaceChildren();
    const row = (badge, name, metaCls, meta, onRemove) => {
      const el = document.createElement('div'); el.className = 'file';
      el.innerHTML = '<span class="badge"></span><div class="main"><b></b><span class="meta"></span></div><button class="x" aria-label="Remove">' + svg('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>') + '</button>';
      el.querySelector('.badge').textContent = badge;
      el.querySelector('b').textContent = name;
      const m = el.querySelector('.meta'); m.className = 'meta ' + metaCls; m.textContent = meta;
      el.querySelector('.x').setAttribute('aria-label', 'Remove ' + name);
      el.querySelector('.x').onclick = onRemove;
      box.append(el);
    };
    res.forEach((f, i) => row(extOf(f.name), f.name, 'good', fmtSize(f.size) + ' · Selected in this tab', () => removeFile(i)));
    links.forEach((u, i) => row('LINK', u.replace(/^https?:\/\/(www\.)?/, ''), '', 'Link', () => { links.splice(i, 1); renderFiles(); schedule(0); }));
  }
  $('files').addEventListener('change', e => addFiles(e.target.files));
  ['dragenter', 'dragover'].forEach(ev => $('drop').addEventListener(ev, e => { e.preventDefault(); $('drop').classList.add('over'); }));
  ['dragleave', 'drop'].forEach(ev => $('drop').addEventListener(ev, () => $('drop').classList.remove('over')));
  $('drop').addEventListener('drop', e => { e.preventDefault(); addFiles(e.dataTransfer.files); });
  $('linkIn').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addLink(); } });

  // ---- recording picker: the form shows one chooser row; the full list opens in a pop-up ----
  const recSheet = $('recSheet');
  // Non-breaking spaces keep "10:00 PM" and "1 h 52 min" whole on narrow screens.
  const recMeta = x => (whenShort(x.start) + (x.minutes ? ' · ' + hours(x.minutes) : '')).replace(/(\d) (AM|PM|h|min)/g, '$1 $2').replace(/ (\d+ min)/, ' $1');
  function thumbFor(x) {
    const box = document.createElement('span'); box.className = 'thumb';
    // A recording shows the email banner's look (no text) until, or instead of, its own frame.
    box.innerHTML = x ? '<span class="art" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M9.5 7.5v9l7-4.5z"/></svg></span>' : svg(ICON.recorded);
    if (x?.thumb) {
      const img = document.createElement('img'); img.alt = ''; img.loading = 'lazy';
      img.onerror = () => img.remove();
      img.src = '/v2/thumb/' + encodeURIComponent(x.thumb) + '.jpg';
      box.append(img);
    }
    return box;
  }
  // What the chooser says depends only on the list state and the pick: nothing to remember.
  function renderChosen(note) {
    const x = chosenRec(), btn = $('recChoose');
    btn.classList.toggle('empty-pick', !x);
    $('recChosenThumb').replaceChildren(...thumbFor(x).childNodes);
    $('recChosenTitle').textContent = x ? x.title : 'Choose a recording';
    btn.setAttribute('aria-label', x ? 'Recording: ' + x.title + '. Change' : 'Choose a recording');
    $('recChosenMeta').textContent = x ? recMeta(x) : note || (recs && recs.length ? recs.length + ' recordings from the last 30 days' : 'From your Zoom cloud, last 30 days');
  }
  function openPicker() {
    if (recs === null) loadRecs();
    $('recSearch').value = ''; filterRecs();
    recSheet.classList.remove('closing'); recSheet.showModal();
    // On phones the keyboard would cover the list; focus the search only with a mouse or trackpad.
    if (matchMedia('(pointer: fine)').matches) $('recSearch').focus();
    else recSheet.querySelector('input[name=rec]:checked')?.closest('.rec').scrollIntoView({block: 'center'});
  }
  function closePicker() {
    if (!recSheet.open) return;
    recSheet.classList.add('closing');
    setTimeout(() => { recSheet.close(); recSheet.classList.remove('closing'); $('recChoose').focus(); }, matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 190);
  }
  function filterRecs() {
    const words = $('recSearch').value.toLowerCase().split(/s+/).filter(Boolean);
    let shown = 0;
    $('recList').querySelectorAll('.rec').forEach(row => {
      const hit = words.every(w => row.textContent.toLowerCase().includes(w));
      row.hidden = !hit; shown += hit;
    });
    $('recNone').hidden = !(recs && recs.length && !shown);
  }
  $('recChoose').addEventListener('click', openPicker);
  $('closeRecSheet').addEventListener('click', closePicker);
  $('recSearch').addEventListener('input', filterRecs);
  recSheet.addEventListener('cancel', e => { e.preventDefault(); closePicker(); });
  recSheet.addEventListener('click', e => {
    if (e.target !== recSheet) return;
    const r = recSheet.getBoundingClientRect();
    if (e.clientY < r.top || e.clientY > r.bottom || e.clientX < r.left || e.clientX > r.right) closePicker();
  });

  function loadRecs() {
    recs = [];
    $('recList').innerHTML = '<p class="empty">Loading your Zoom recordings…</p>';
    renderChosen('Loading your Zoom recordings…');
    call('recentRecordings', [], r => {
      recs = r;
      const list = $('recList'); list.innerHTML = '';
      if (!r.length) {
        list.innerHTML = '<p class="empty">No Zoom recordings from the last 30 days. Paste a recording link instead.</p>';
        return renderChosen('No Zoom recordings from the last 30 days. Paste a link instead.');
      }
      r.forEach((x, i) => {
        const l = document.createElement('label'); l.className = 'rec';
        l.innerHTML = '<input type="radio" name="rec"><div><b></b><span></span></div>';
        l.insertBefore(thumbFor(x), l.querySelector('div'));
        l.querySelector('input').value = i;
        l.querySelector('input').onchange = () => { renderChosen(); closePicker(); schedule(0); };
        l.querySelector('b').textContent = x.title;
        l.querySelector('div span').textContent = recMeta(x);
        if (x.protected === false) { const w = document.createElement('span'); w.className = 'lockwarn'; w.textContent = ' · No passcode'; l.querySelector('div span').append(w); }
        list.append(l);
      });
      renderChosen(); filterRecs();
    }, null, e => {
      recs = null; $('recList').innerHTML = '';
      const p = document.createElement('p'); p.className = 'empty'; p.textContent = (e.message || e) + ' Paste a link instead.'; $('recList').append(p);
      renderChosen((e.message || e) + ' Paste a link instead.');
    });
  }
  function whenShort(s) {
    if (!s) return '';
    const [y, mo, d, h, mi] = s.split(/[-T:]/).map(Number);
    const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(Date.UTC(y, mo - 1, d)).getUTCDay()];
    const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][mo - 1];
    return day + ', ' + d + ' ' + mon + ', ' + ((h % 12) || 12) + ':' + String(mi).padStart(2, '0') + (h < 12 ? ' AM' : ' PM');
  }

  // Titles fill themselves from the kind, batch and time ("Rimons IELTS Live Class · Batch 82 · 9 PM, 1 Dec")
  // until the teacher types their own; clearing the box brings the automatic one back.
  const TITLES = ['zTitle', 'title', 'resTitle'];
  function autoFor(k) {
    const batches = [picked, ...(multi ? also : [])], today = ymd(new Date());
    if (k === 'message') return autoTitle({ kind: k, batches, day: today, topic: tpl?.topic });
    if (k === 'resources') return autoTitle({ kind: k, batches, day: today });
    if (k === 'recorded') {
      const rec = source() === 'zoom' ? chosenRec() : null; // its own Zoom name wins over the automatic one
      return recordingTitle(rec?.title, autoTitle({ kind: k, batches, day: (rec?.start || '').slice(0, 10) }));
    }
    return autoTitle({ kind: k, batches, start: timed() ? $('start').value : '' });
  }
  function autoFill() {
    if (!titleTouched) { const t = autoFor(kind === 'message' ? 'live' : kind); TITLES.forEach(id => { $(id).value = t; }); }
    if (!msgTouched) $('msgTitle').value = autoFor('message');
  }
  function fillTitle() {
    autoFill();
    if (timed()) renderQuick();
  }

  // ---- time: a row of usual start times above an always-open time box. Tapping one fills the box;
  // the box stays editable. The highlighted button is whatever matches the box, so they never disagree. ----
  const STARTS = ['19:45', '21:45', '22:15'];
  const timeText = t => { const [h, m] = t.split(':').map(Number); return ((h % 12) || 12) + ':' + pad(m) + (h < 12 ? ' AM' : ' PM'); };
  function renderQuick() {
    const box = $('quick'); box.innerHTML = '';
    const type = kind === 'test' ? 'test' : 'live';
    const last = (batches.find(x => x.name === picked)?.slots || []).find(s => s.type === type)?.time;
    const times = STARTS.concat(last && !STARTS.includes(last) ? [last] : []);
    times.forEach((t, i) => {
      const l = document.createElement('label'); l.className = 'chip';
      l.innerHTML = '<input type="radio" name="slot"><span></span>';
      const r = l.querySelector('input'); r.value = t;
      r.onchange = () => { useTime(t); syncWhen(); };
      l.querySelector('span').textContent = timeText(t);
      if (i === 3) l.title = 'Last time used for this batch';
      box.append(l);
    });
    // The batch's own time is a fourth button only when the row has room for it on one line.
    if (box.children.length > 3 && (matchMedia('(max-width: 479px)').matches || box.scrollWidth > box.clientWidth)) box.lastElementChild.remove();
    markQuick();
  }
  // "Ends 10:30 PM" next to the length: no adding up in your head.
  function showEnds() {
    if (!clock) return;
    const [h, m] = clock.split(':').map(Number), end = h * 60 + m + Number(minutes());
    const t = pad(Math.floor(end / 60) % 24) + ':' + pad(end % 60);
    $('endsAt').innerHTML = 'Ends about <b></b>' + (end >= 1440 ? ' next day' : '');
    $('endsAt').querySelector('b').textContent = timeText(t);
  }
  function markQuick() { document.querySelectorAll('input[name=slot]').forEach(r => { r.checked = r.value === clock; }); }
  addEventListener('resize', () => { if (timed()) renderQuick(); });
  // A start time that has already passed today moves to tomorrow, so the form never opens in an error.
  function useTime(t) {
    const now = new Date(), today = ymd(now), [h, m] = t.split(':').map(Number);
    if (day <= today) day = now.getHours() * 60 + now.getMinutes() < h * 60 + m ? today : addDay(today, 1);
    setClock(t); renderDays();
  }
  function setLength(min) {
    let r = document.querySelector('input[name=minutes][value="' + min + '"]');
    if (!r) {
      const l = document.createElement('label');
      l.innerHTML = '<input type="radio" name="minutes"><span></span>';
      r = l.querySelector('input'); r.value = min; r.onchange = () => syncWhen();
      l.querySelector('span').textContent = hours(min);
      $('lenChips').append(l);
    }
    r.checked = true;
  }
  TITLES.forEach(id => $(id).addEventListener('input', () => {
    titleTouched = $(id).value.trim() !== '';
    TITLES.forEach(o => { if (o !== id) $(o).value = $(id).value; });
    if (!titleTouched) fillTitle();
  }));
  $('msgTitle').addEventListener('input', () => { msgTouched = $('msgTitle').value.trim() !== ''; if (!msgTouched) autoFill(); });

  // Ready-made messages: one tap fills the title and text; anything in [brackets] still needs filling in.

  function renderTemplates() {
    const box = $('msgTemplates'); box.innerHTML = '';
    TEMPLATES.forEach(t => {
      const l = document.createElement('label'); l.className = 'chip';
      l.innerHTML = '<input type="radio" name="tpl"><span></span>';
      const r = l.querySelector('input'); r.value = t.id; r.checked = tpl?.id === t.id;
      l.querySelector('span').textContent = t.label;
      r.onchange = () => useTemplate(t);
      box.append(l);
    });
  }
  function useTemplate(t) {
    const before = { tpl, text: $('msgText').value, title: $('msgTitle').value, touched: msgTouched };
    const own = before.text.trim() && before.text !== before.tpl?.text;
    tpl = t; msgTouched = false; $('msgText').value = t.text; autoFill(); schedule(0);
    const gap = t.text.indexOf('[');
    if (gap >= 0) { $('msgText').focus(); $('msgText').setSelectionRange(gap, t.text.indexOf(']', gap) + 1); }
    // Your own words are never lost to a tap: one step back.
    if (own) say('Your message was replaced by “' + t.label + '”.', true, { label: 'Undo', run: () => {
      tpl = before.tpl; msgTouched = before.touched; $('msgText').value = before.text; $('msgTitle').value = before.title;
      renderTemplates(); autoFill(); schedule(0); unsay();
    } });
  }
  $('msgText').addEventListener('input', () => { if (tpl && !$('msgText').value.trim()) { tpl = null; renderTemplates(); autoFill(); } });
  renderTemplates();

  // Zoom in plain words: not connected, connected with a problem, or fine (no note).
  function showZoomNote(z) {
    const n = $('zoomNote');
    n.className = 'znote' + (z.problem ? ' warn' : '');
    n.textContent = z.problem ? 'Zoom is not fully set up: ' + z.problem + ' Until then, paste the Zoom invitation.'
      : !z.connected ? 'Zoom is not connected yet, so paste the Zoom invitation or link. The setup guide shows how to connect it.' : '';
    n.hidden = !n.textContent || !['live', 'recorded', 'test'].includes(kind);
  }

  // ---- emergency copy: the whole designed email, the subject and the students, for pasting into Gmail by hand ----
  function showKit(k) { $('copyFilesHint').hidden = !activeFiles().length; kit = k; $('copyKit').hidden = !k; $('copyNote').textContent = ''; }
  function note(t, ok) { $('copyNote').textContent = t; $('copyNote').style.color = ok === false ? 'var(--err)' : ''; }
  function copyVia(el, done) {
    const range = document.createRange(); range.selectNodeContents(el);
    const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
    const ok = document.execCommand('copy'); sel.removeAllRanges(); el.remove();
    note(ok ? done : 'Copy did not work here. Long-press the email and copy it', ok);
  }
  function copyPlain(text, done) {
    const fallback = () => { const t = document.createElement('span'); t.textContent = text; t.style.cssText = 'position:fixed;left:-9999px;white-space:pre'; document.body.append(t); copyVia(t, done); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(() => note(done), fallback); else fallback();
  }
  function copyDesign() {
    if (!kit) return;
    const done = 'Design copied';
    const {text, html} = kit;
    const fallback = () => {
      // Legacy clipboard support without ever inserting email HTML into the app document.
      let copied = false;
      const onCopy = e => {
        if (!e.clipboardData) return;
        e.preventDefault(); e.clipboardData.setData('text/plain', text); e.clipboardData.setData('text/html', html); copied = true;
      };
      document.addEventListener('copy', onCopy);
      try { document.execCommand('copy'); } finally { document.removeEventListener('copy', onCopy); }
      if (copied) note(done); else copyPlain(text, 'Plain text copied. Rich design copying is unavailable here.');
    };
    if (navigator.clipboard?.write && window.ClipboardItem) {
      navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([kit.html], { type: 'text/html' }), 'text/plain': new Blob([kit.text], { type: 'text/plain' }) })])
        .then(() => note(done), fallback);
    } else fallback();
  }
  function copySubject() { if (kit) copyPlain(kit.subject, 'Subject copied'); }
  function copyStudents() { if (kit) copyPlain(kit.emails.join(', '), plural(kit.emails.length, 'email') + ' copied'); }

  // The exact account-specific Gmail web draft comes first on every device.
  function setGmailLink(el, href, exact) {
    const url = gmailLink(href, exact);
    if (url) el.href = url; else el.removeAttribute('href');
    el.hidden = !url;
  }
  function hideReady() { $('readyOpen').hidden = true; $('sendBtn').hidden = false; $('readyCard').hidden = true; $('themeSwitch').hidden = false; $('previewTitle').textContent = 'Email preview'; sampleShown = ''; schedule(0); window.scrollTo({ top: 0, behavior: 'smooth' }); }
  function showReady(r, opened) {
    const card = $('readyCard');
    // What happened, in one sentence: no separate checklist.
    const extras = [r.zoom && 'a new Zoom meeting and link', r.files && plural(r.files, 'file') + ' attached'].filter(Boolean);
    $('lockTip').hidden = kind !== 'recorded';
    $('readyText').textContent = 'Saved in your Gmail drafts for ' + plural(r.count, 'student') + (extras.length ? ', with ' + extras.join(' and ') : '') + '. Nothing was sent.';
    $('readyOpenLabel').textContent = opened ? 'Open the draft again' : 'Open the draft in Gmail';
    setGmailLink($('readyWeb'), r.draftsUrl, false);
    $('checkDrafts').hidden = true;
    // The main action stays in the bar fixed at the bottom, so it is always in reach.
    setGmailLink($('readyOpen'), r.draftUrl, true);
    $('sendBtn').hidden = true; $('progress').hidden = true; $('sendBar').hidden = !gmailLink(r.draftUrl, true);
    $('previewTitle').textContent = 'The email waiting in Gmail'; $('sampleTag').hidden = true;
    $('themeSwitch').hidden = true; // this draft is already saved in its theme
    $('subject').innerHTML = 'Subject <b></b>'; $('subject').querySelector('b').textContent = r.subject;
    setFrame($('frame'), r.html);
    showKit(r.copy);
    card.hidden = false;
    card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // Render email HTML only in the opaque, scriptless sandbox, never in the app DOM.
  function setFrame(frame, html) {
    const policy = "default-src 'none'; style-src 'unsafe-inline'; img-src " + location.origin + "/v2/assets/; base-uri 'none'; form-action 'none'";
    // Links in the preview open in a new tab, so the preview itself never changes.
    // Fit on load, and again whenever the email itself grows or shrinks afterwards (a late image or reflow),
    // so the box never ends up shorter than the email. The body's height does not depend on the frame's, so no loop.
    frame.onload = () => {
      fitFrame(frame);
      const body = frame.contentDocument?.body;
      if (body) new ResizeObserver(() => fitFrame(frame)).observe(body);
    };
    html = html.replace(/src="https?:\/\/[^"]*\/(?:v2|apps-script)\/assets\/(\w+)\.jpg"/g, 'src="/v2/assets/$1.jpg"');
    frame.srcdoc = '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + policy + '"><base target="_blank"><body style="margin:0">' + html + '</body>';
  }
  // The preview is as tall as the email, so only the page scrolls. Readable because the
  // sandbox allows same-origin; it still has no allow-scripts, so the email runs no code.
  function fitFrame(frame) {
    const doc = frame.contentDocument;
    if (!doc?.documentElement) return;
    // Shrink first: a document is never shorter than its frame, so measuring at the old height only ever grows.
    frame.style.height = '0px';
    frame.style.height = doc.documentElement.scrollHeight + 'px';
  }
  // Refit whenever the preview's width changes (window resize, a scrollbar appearing): the email reflows with
  // width, so its height changes too. Height-only changes are ignored, so fitting cannot loop.
  let fitWidth = 0;
  new ResizeObserver(([entry]) => {
    const w = Math.round(entry.contentRect.width);
    if (w !== fitWidth) { fitWidth = w; fitFrame($('frame')); }
  }).observe($('frame'));
  // Before the class is filled in, the preview shows a sample of the email so its look is always visible.
  const samples = {};
  let sampleShown = '';
  function showSample() {
    const k = kind, t = kind + ':' + theme;
    if (sampleShown === t) return;
    const put = html => {
      if (kind + ':' + theme !== t || !$('sendBar').hidden || !$('readyCard').hidden) return;
      sampleShown = t; $('sampleTag').hidden = false;
      $('subject').textContent = 'Fill in the form above to see the real email';
      setFrame($('frame'), html);
    };
    if (samples[t]) return put(samples[t]);
    // Not loaded yet: clear the frame so the last kind's email never shows under this kind.
    if (!$('sendBar').hidden || !$('readyCard').hidden) return;
    sampleShown = ''; $('subject').textContent = ''; setFrame($('frame'), '');
    call('sampleEmail', [k, theme], h => { samples[t] = h; put(h); }, null, () => {});
  }
  // Load every kind's sample once per theme, so switching shows the right email at once.
  const preloadSamples = () => Object.keys(KIND).forEach(k => {
    const t = k + ':' + theme, th = theme;
    if (!samples[t]) call('sampleEmail', [k, th], h => { samples[t] = h; }, null, () => {});
  });
  // Light | Dark beside the preview title: the preview and the Gmail draft use the chosen theme.
  document.querySelectorAll('input[name=theme]').forEach(r => r.addEventListener('change', () => {
    theme = r.value; preloadSamples(); schedule(0);
  }));
  function hidePreview() { $('sendBar').hidden = true; showKit(null); showSample(); }
  function schedule(delay) {
    if (drafting || !$('readyCard').hidden) return; // keep showing the email that is waiting in Gmail
    clearTimeout(timer); seq++;
    const state = t => { $('state').textContent = t; };
    const invalid = t => { hidePreview(); state(t); };
    autoFill();
    const f = form();
    drafts.observe(f, activeFiles());
    if (!drafts.retryable) $('checkDrafts').hidden = true;
    hold = '';
    if (!f.batch) {
      if (kind === 'reminder') return invalid(batches.length ? 'Pick a batch to choose its class' : 'Add a batch first');
      hold = batches.length ? 'Pick a batch to make the draft' : 'Add a batch to make the draft';
    }
    if (timed()) {
      if (new Date(f.start) < new Date()) return invalid('That time has already passed. Pick a later time');
      if (kind === 'test' && f.where === 'link' && !/https?:\/\//.test(f.testLink)) return invalid('Paste the test link to see the email');
    } else if (kind === 'recorded' && f.source === 'zoom') {
      if (!f.rec) return invalid(''); // the chooser itself says "Choose a recording"
    } else if (f.source === 'paste') {
      const text = f.invite.trim();
      if (!text) return invalid('');
      if (!/https?:\/\//.test(text)) return invalid('There is no link in this. Paste the whole invitation from Zoom.');
    } else if (kind === 'reminder') {
      if (!f.classId) return invalid('');
    } else if (kind === 'resources') {
      if (!f.files.length && !f.links.length) return invalid('Add a file or a link to see the email');
      if (!f.title.trim()) return invalid('Add a title to see the email');
    } else if (kind === 'noclass') {
      if (!f.from || !f.back) return invalid('');
    } else if (kind === 'message') {
      if (!f.title.trim() || !f.message.trim()) return invalid('Write a title and a message to see the email');
      if (/\[[^\]\n]*\]/.test(f.message)) hold ||= 'Fill in the parts in [brackets], then make the draft';
    }
    $('sendBtn').disabled = true;
    showKit(null);
    state('Making the preview…');
    timer = setTimeout(runPreview, delay);
  }
  function runPreview() {
    const my = ++seq;
    call('preview', [form()], p => {
      if (my !== seq) return;
      $('state').textContent = '';
      sampleShown = ''; $('sampleTag').hidden = true;
      $('subject').innerHTML = 'Subject <b></b>'; $('subject').querySelector('b').textContent = p.subject;
      setFrame($('frame'), p.html);
      showKit(p.copy);
      if (kind === 'recorded' && chosenRec()?.protected === false) $('state').textContent = 'This recording has no passcode, so anyone with the link can watch it. Turn on a passcode in Zoom (Recordings › Share) before sending.';
      if (hold) $('state').textContent = hold;
      $('sendLabel').textContent = drafts.retryable ? 'Try again' : 'Open in Gmail' + (p.count ? ' · ' + plural(p.count, 'student') : '');
      $('sendBtn').disabled = p.count === 0 || !!hold;
      $('sendBar').hidden = false;
      if (!drafting) $('progress').hidden = true; // a new form: the last attempt's steps no longer apply
    }, null, e => {
      if (my !== seq) return;
      hidePreview(); // never leave an earlier email on screen next to this error
      $('state').textContent = e.message || String(e);
    });
  }
  // ---- live steps: what is happening now, in plain words, read from the server ----
  function draftSteps(f, files) {
    const steps = [];
    if ((f.type === 'live' && f.source === 'zoom') || (f.type === 'test' && f.where !== 'link')) {
      steps.push({key: 'zoom', doing: 'Creating the Zoom meeting', ok: 'Zoom meeting and link ready'});
    }
    steps.push({key: 'gmail', doing: 'Saving the email to your Gmail drafts', ok: 'Saved in your Gmail drafts'});
    if (files.length) steps.push({key: 'files', doing: 'Attaching ' + plural(files.length, 'file'), ok: plural(files.length, 'file') + ' attached'});
    return steps;
  }
  function showSteps(list, steps, at, failed) {
    const i = at === 'waiting' ? 0 : steps.findIndex(x => x.key === at) < 0 ? steps.length : steps.findIndex(x => x.key === at);
    list.replaceChildren(...steps.map((x, n) => {
      const li = document.createElement('li');
      li.className = n < i ? 'ok' : n === i ? (failed ? 'bad' : 'doing') : '';
      li.textContent = n < i ? x.ok : n === i && failed ? x.doing + ': not finished' : x.doing + (n === i ? '…' : '');
      return li;
    }));
  }

  async function doSend() {
    const btn = $('sendBtn');
    if (drafting || btn.disabled || $('sendBar').hidden) return;
    const files = activeFiles().slice(), f = form();
    const openDraft = reserveGmailTab();
    drafting = true; clearTimeout(timer); ++seq;
    btn.disabled = true; btn.classList.add('busy'); $('sendLabel').textContent = 'Working on it…';
    $('state').textContent = 'Nothing will be sent. You send it yourself from Gmail.';
    const steps = draftSteps(f, files), list = $('progress');
    let at = 'waiting', live = true;
    $('sendBar').prepend(list); // while working, the steps ride in the sticky bar above the button
    showSteps(list, steps, at); list.hidden = false;
    const poll = setInterval(() => {
      if (drafts.id) rpc('draftStatus', [drafts.id]).then(st => { if (live && st !== at) showSteps(list, steps, at = st); }, () => {});
    }, 600);
    // Keep the reviewed form stable while prepare, direct-to-Gmail upload and finish run.
    const controls = document.querySelectorAll('.top, #send > .card');
    controls.forEach(el => { el.inert = true; });
    let ready;
    try {
      ready = await drafts.run(f, files);
    } catch (e) {
      live = false; clearInterval(poll);
      showSteps(list, steps, at, true);
      $('state').before(list); // after a failure they sit with the message, not over the form
      openDraft(); // No confirmed draft: close the waiting tab without navigating it.
      // Warn about a half-made draft only when Gmail did make one (an attachment step failed).
      const partial = drafts.draftsUrl ? ' The draft is in Gmail but may be missing its files. Check it before sending.' : '';
      $('state').textContent = e.message + partial;
      setGmailLink($('checkDrafts'), e.draftsUrl || drafts.draftsUrl, false);
      $('sendLabel').textContent = e.uncertain ? 'Make a new draft' : 'Try again';
      $('state').scrollIntoView({block: 'center', behavior: 'smooth'});
      return;
    } finally {
      live = false; clearInterval(poll);
      drafting = false; controls.forEach(el => { el.inert = false; });
      btn.disabled = false; btn.classList.remove('busy');
    }
    unsay(); $('state').textContent = '';
    list.hidden = true;
    ready.files = files.length;
    showReady(ready, openDraft(ready.draftUrl));
    ['invite', 'title', 'zTitle', 'tip', 'testLink', 'resTitle', 'resNote', 'linkIn', 'breakNote', 'msgTitle', 'msgText'].forEach(id => { $(id).value = ''; });
    pasted.live = pasted.recorded = '';
    titleTouched = false; msgTouched = false; tpl = null; renderTemplates();
    res = []; links = []; $('fileNote').textContent = ''; $('linkNote').textContent = ''; renderFiles();
    off = ''; backDay = ''; remPick = ''; lastReason = '';
    resetWhen();
    document.querySelectorAll('input[name=rec],input[name=reason]').forEach(r => { r.checked = false; });
    renderChosen();
    refresh();
  }
  function pickBatch(name) { picked = name; store('lastBatch', name); fillTitle(); if (kind === 'reminder') renderRem(); schedule(0); }
  // Ticking adds a batch; unticking removes it. The main batch can be unticked only while another stays.
  function toggleBatch(name, box) {
    if (box.checked) {
      if (also.length + 1 >= MAX_BATCHES) { box.checked = false; say('One email can go to up to ' + MAX_BATCHES + ' batches.', false); return; }
      also.push(name);
    } else if (name === picked) {
      if (!also.length) { box.checked = true; return; } // at least one batch stays chosen
      pickBatch(also.shift()); renderChips(); return;
    } else also = also.filter(n => n !== name);
    renderChips(); schedule(0);
  }
  function setMulti(on) {
    multi = on; if (!on) also = [];
    renderChips(); schedule(0); // renderChips sets the label and the link text from `multi`
  }
  $('multiToggle').addEventListener('click', () => setMulti(!multi));
  function sendTo(name) { closeSheet(); if (multi) setMulti(false); store('lastBatch', name); renderChips(name); fillTitle(); go(KIND[kind].tab); applyMode(); }

  // Batches arrive most recently used first. Send shows the top few; search finds the rest.
  const SHOW = 6;
  const norm = s => String(s).toLowerCase().replace(/\s+/g, '');
  const matching = q => batches.filter(b => norm(b.name).includes(norm(q)));

  function renderChips(pick) {
    const keep = pick || picked || read('lastBatch');
    picked = batches.some(x => x.name === keep) ? keep : (batches[0] ? batches[0].name : '');
    const q = $('batchSearch').value.trim();
    const found = q ? matching(q) : batches;
    let shown = found.slice(0, q ? 12 : SHOW);
    if (!q && picked && !shown.some(b => b.name === picked)) shown = [batches.find(b => b.name === picked), ...shown.slice(0, SHOW - 1)];
    also = also.filter(n => n !== picked && batches.some(b => b.name === n)); // drop deleted or renamed batches
    if (multi && !q) also.forEach(n => { if (!shown.some(b => b.name === n)) shown.push(batches.find(b => b.name === n)); });
    if (batches.length < 2 && multi) { multi = false; also = []; } // nothing to add with one batch
    $('multiToggle').hidden = batches.length < 2;
    $('multiToggle').textContent = multi ? 'Just one batch' : 'Add more batches';
    $('multiToggle').setAttribute('aria-pressed', String(multi));
    $('batchLabel').textContent = multi ? 'Batches' : 'Batch';
    const box = $('chips'); box.innerHTML = '';
    box.setAttribute('role', multi ? 'group' : 'radiogroup');
    shown.forEach(b => {
      const l = document.createElement('label'); l.className = 'chip';
      const r = document.createElement('input'); r.type = multi ? 'checkbox' : 'radio'; r.name = 'batch'; r.value = b.name;
      r.checked = b.name === picked || (multi && also.includes(b.name));
      r.onchange = () => multi ? toggleBatch(b.name, r) : pickBatch(b.name);
      const n = document.createElement('span'); n.textContent = b.name;
      const c = document.createElement('span'); c.className = 'count'; c.textContent = b.count;
      l.append(r, n, c); box.append(l);
    });
    const many = batches.length > SHOW;
    $('batchSearch').hidden = !many;
    $('batchSearch').placeholder = 'Search ' + batches.length + ' batches';
    const hint = $('chipsHint');
    hint.textContent = multi && !q ? (also.length ? (also.length + 1) + ' batches chosen. A student in two of them gets one copy.' : 'Tick the other batches for this email.')
      : q && !found.length ? 'No batch called "' + q + '"'
      : q && found.length > shown.length ? 'Showing ' + shown.length + ' of ' + found.length + '. Type more to narrow it down'
      : !q && many ? 'Your ' + SHOW + ' most recent batches. Search to find the other ' + (batches.length - SHOW)
      : '';
    hint.hidden = !hint.textContent;
    $('noBatch').hidden = batches.length > 0;
  }

  // ---- batches ----
  function renderBatchList() {
    const list = $('batchList'); list.innerHTML = '';
    $('batchTotal').textContent = batches.length > 1 ? plural(batches.length, 'batch', 'batches') + ', most recently used first' : '';
    $('listSearch').hidden = batches.length <= SHOW;
    $('listSearch').placeholder = 'Search ' + batches.length + ' batches';
    if (!batches.length) {
      list.innerHTML = '<p class="empty">No batches yet. Tap New batch and paste the student emails</p>';
      return;
    }
    const q = $('listSearch').value.trim();
    const found = q ? matching(q) : batches;
    if (!found.length) { const p = document.createElement('p'); p.className = 'empty'; p.textContent = 'No batch called "' + q + '"'; list.append(p); return; }
    found.forEach(b => {
      const row = document.createElement('div'); row.className = 'row';
      const open = document.createElement('button'); open.className = 'open';
      open.innerHTML = '<b></b><span class="meta"></span>';
      open.querySelector('b').textContent = b.name;
      open.querySelector('.meta').textContent = plural(b.count, 'student') + ' · ' + plural(b.stats.classes, 'class', 'classes');
      open.onclick = () => openDetail(b.name);
      const view = document.createElement('button'); view.className = 'secondary'; view.textContent = 'Details'; view.onclick = open.onclick;
      const edit = document.createElement('button'); edit.className = 'secondary'; edit.textContent = 'Edit'; edit.onclick = () => openEdit(b.name);
      row.append(open, view, edit); list.append(row);
    });
  }

  function renderDetail(name) {
    detailName = name;
    $('dCount').textContent = ''; $('dStats').innerHTML = ''; $('dClasses').innerHTML = '<p class="empty">Loading…</p>';
    showSheet('detail', name);
    call('batchDetail', [name], d => {
      detailName = d.name; detailEmails = d.emails;
      $('sheetTitle').textContent = d.name;
      $('dCount').textContent = plural(d.emails.length, 'student');
      const s = d.stats;
      $('dStats').innerHTML = '';
      [[s.classes, 'Classes', ''], [s.live, 'Live', 'live'], [s.recorded, 'Recorded', 'recorded'], [hoursShort(s.minutes), 'Total time', '']].forEach(([n, l, dot]) => {
        const el = document.createElement('div'); el.className = 'stat';
        el.innerHTML = '<div class="n"></div><div class="l">' + (dot ? '<i class="dot ' + dot + '"></i>' : '') + '<span></span></div>';
        el.querySelector('.n').textContent = n; el.querySelector('.l span').textContent = l;
        if (l === 'Total time') { el.querySelector('.n').dataset.full = n; el.querySelector('.n').dataset.short = Math.round(s.minutes / 60) + 'h'; }
        $('dStats').append(el);
      });
      fitStats();
      const list = $('dClasses'); list.innerHTML = '';
      if (!d.classes.length) { list.innerHTML = '<p class="empty">No draft history for this batch yet</p>'; return; }
      d.classes.forEach(c => {
        const row = document.createElement('div'); row.className = 'row';
        row.innerHTML = kindDot(c.type) + '<div class="main"><b></b><span class="meta"></span></div><div class="len"><b></b><span></span></div>';
        row.querySelector('.main b').textContent = c.title;
        const back = /^back (\d{4}-\d{2}-\d{2})$/.exec(c.note || '');
        // Name the kind only when the title does not already say it ("Live class" twice reads as a glitch).
        const label = (KIND[c.type] || KIND.live).label;
        row.querySelector('.main .meta').textContent = c.when.replace(/, 12:00 AM$/, '') + (c.title === label ? '' : ' · ' + label) + (back ?' · back ' + whenShort(back[1] + 'T00:00').replace(/, 12:00 AM$/, '') : '');
        if (!['live', 'recorded', 'test'].includes(c.type)) { list.append(row); return; }
        const len = c.actual || c.planned;
        row.querySelector('.len b').textContent = !c.ended ? 'Upcoming' : len ? hours(len) : '';
        row.querySelector('.len span').textContent = !c.ended ? (c.planned ? hours(c.planned) + ' planned' : '')
          : c.actual && c.attended ? c.attended + ' joined' : !c.actual && c.planned ? 'planned' : '';
        list.append(row);
      });
    });
  }

  function renderEdit(name) {
    editingName = name;
    $('bName').value = name; $('bEmails').value = ''; $('check').innerHTML = ''; editLoaded = '';
    $('delBtn').hidden = !name; $('copyBtn').hidden = !name; $('delAsk').hidden = true;
    showSheet('edit', name ? 'Edit ' + name : 'New batch');
    if (name) call('batchDetail', [name], d => { $('bEmails').value = editLoaded = d.emails.join('\n'); runCheck(); });
  }
  function runCheck() {
    clearTimeout(checkTimer);
    const text = $('bEmails').value;
    if (!text.trim()) { lastCheck = { emails: [], skipped: [] }; $('check').innerHTML = ''; return; }
    checkTimer = setTimeout(() => {
      const my = ++checkSeq;
      call('checkEmails', [text], r => {
        if (my !== checkSeq) return;
        lastCheck = r;
        const box = $('check'); box.innerHTML = '';
        const good = document.createElement('div'); good.className = 'good';
        good.textContent = r.emails.length ? plural(r.emails.length, 'email') + ' found' : 'No emails found yet';
        box.append(good);
        if (r.skipped.length) {
          const bad = document.createElement('div'); bad.className = 'bad';
          bad.innerHTML = '<div></div><code></code>';
          bad.firstChild.textContent = plural(r.skipped.length, 'address', 'addresses') + ' could not be read and will be left out. Fix them in the box:';
          bad.lastChild.textContent = r.skipped.join(', ');
          box.append(bad);
        }
      });
    }, 300);
  }
  function doSave() {
    const name = $('bName').value.trim();
    call('saveBatch', [editingName, name, $('bEmails').value], r => {
      // The box is only cleared after the server confirms the save.
      store('lastBatch', r.name);
      stack = [{ view: 'detail', name: r.name }];
      refresh(() => { renderDetail(r.name); say('Saved ' + r.name + ' with ' + plural(r.count, 'student'), true); });
    }, $('saveBtn'));
  }
  // Two steps on purpose: the first tap only asks.
  function askDelete(on) {
    $('delAsk').hidden = !on; $('delBtn').hidden = on;
    if (!on) return;
    const b = batches.find(x => x.name === editingName);
    $('delQ').textContent = 'Delete ' + editingName + '?' + ' It leaves your batches. Its ' + (b ? plural(b.count, 'student') + ' and ' : '') + 'class history are kept in the database.';
    $('delAsk').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
  function doDelete() {
    call('deleteBatch', [editingName], () => { closeSheet(); refresh(() => { go('batches'); say('Deleted ' + editingName, true); }); }, $('delYes'));
  }

  function copyEmails(list) {
    const text = list.join(', ');
    const fallback = () => {
      const t = document.createElement('textarea'); t.value = text; t.setAttribute('readonly', ''); t.style.position = 'fixed'; t.style.opacity = '0';
      document.body.append(t); t.select(); t.setSelectionRange(0, text.length);
      const ok = document.execCommand('copy'); t.remove();
      say(ok ? plural(list.length, 'email') + ' copied, separated by commas' : 'Copy did not work here. Open Edit emails and copy from the box', ok);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => say(plural(list.length, 'email') + ' copied, separated by commas', true), fallback);
    } else fallback();
  }

  // ---- load ----
  let first = true;
  function refresh(then) {
    call('pageData', [], r => {
      batches = r.batches;
      const z = r.zoom || {};
      zoomOn = Boolean(z.connected && z.create); recsOn = Boolean(z.connected && z.recordings);
      showZoomNote(z);
      fillTitle();
      renderChips();
      if (first) {
        first = false;
        const t = read('tab') === 'notice' ? 'notice' : 'class', k = read('kind:' + t);
        setKind(KIND[k] && KIND[k].tab === t ? k : t === 'class' ? 'live' : 'test');
        go(t);
        if (!batches.length) openEdit('');
      } else applyMode();
      if (!$('batches').hidden) renderBatchList();
      if (then) then();
    });
  }
  // Touching the form after a draft was made starts the next class email.
  ['input', 'change'].forEach(ev => $('send').addEventListener(ev, e => { if (!$('readyCard').hidden && !$('readyCard').contains(e.target)) hideReady(); }, true));
  // A Zoom invitation and a recording link are different things: each kind keeps its own pasted text.
  $('invite').addEventListener('input', () => { pasted[kind] = $('invite').value; schedule(500); });
  ['zTitle', 'title', 'tip', 'resTitle', 'resNote', 'breakNote', 'msgTitle', 'msgText', 'testLink'].forEach(id => $(id).addEventListener('input', () => schedule(600)));
  document.querySelectorAll('input[name=where]').forEach(r => r.addEventListener('change', () => { $('testLink').hidden = testWhere() !== 'link'; schedule(0); }));
  day = ymd(new Date()); renderDays(); buildClock(); syncWhen(); preloadSamples();
  $('bEmails').addEventListener('input', runCheck);
  $('batchSearch').addEventListener('input', () => renderChips());
  $('listSearch').addEventListener('input', renderBatchList);
  refresh();
}

if (typeof document !== 'undefined') startUI();
