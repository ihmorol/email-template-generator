import { createHash } from 'node:crypto';
import mail from './mail.cjs';

const assets = new Set(['live', 'recorded', 'reminder', 'resources', 'noclass', 'notice', 'test']);
export function bannerPath(name) {
  if (!assets.has(name)) throw new Error('Unknown email banner.');
  return new URL(`../../apps-script/assets/${name}.jpg`, import.meta.url);
}

const uuid = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const automatic = f => (f.type === 'live' && f.source === 'zoom') || (f.type === 'test' && f.where !== 'link');
const gmailLinks = (email, id) => {
  const draftsUrl = 'https://mail.google.com/mail/?authuser=' + encodeURIComponent(email) + '#drafts';
  return { draftsUrl, draftUrl: draftsUrl + '?compose=' + encodeURIComponent(id) };
};

function validateForm(form) {
  if (!form || typeof form !== 'object' || Array.isArray(form) || typeof form.batch !== 'string') throw new Error('Pick a batch first.');
  // One email can go to several batches: form.batch is the main one, form.also the others (up to 10 in all).
  const also = form.also ?? [];
  if (!Array.isArray(also) || also.length > 9 || also.some(n => typeof n !== 'string' || n.length > 256)) throw new Error('Pick up to 10 batches.');
  const files = form.files ?? [];
  if (!Array.isArray(files) || files.length > 15 || (files.length && form.type !== 'resources')) throw new Error('Choose up to 15 files for a resource email.');
  let total = 0;
  for (const f of files) {
    if (!f || Object.keys(f).some(k => !['name', 'size', 'mime'].includes(k)) || typeof f.name !== 'string' || !f.name || f.name.length > 255 || typeof f.mime !== 'string' || f.mime.length > 127 || !Number.isSafeInteger(f.size) || f.size < 0) throw new Error('Select the resource files again.');
    total += f.size;
  }
  if (total > 18 * 1024 * 1024) throw new Error('Attachments must total 18 MiB or less.');
}

export function createWorkflow({store, zoom, gmail, origin, assetBase = origin + '/v2/assets/'}) {
  // ponytail: per-instance guard; the page sends one request per draft, and saved states stop a replay.
  // Two simultaneous requests on two serverless instances could both start; add a database claim if that is ever seen.
  const busy = new Set();
  async function exclusive(id, action) {
    if (typeof id !== 'string' || !uuid.test(id)) throw new Error('Invalid draft request.');
    if (busy.has(id)) throw new Error('This draft is already being prepared.');
    busy.add(id);
    try { return await action(); } finally { busy.delete(id); }
  }
  // The provider may or may not have acted. Retrying the same request cannot settle that, so the
  // page asks the teacher to look first and then offers a fresh draft.
  const unsure = (session, text, cause) => {
    if (cause) console.error('Unconfirmed:', cause.message); // ponytail: temporary until Phase 0 logging
    return Object.assign(new Error(text), {uncertain: true, draftsUrl: gmailLinks(session.email, '').draftsUrl});
  };
  const ZOOM_UNSURE = 'Zoom didn’t confirm the meeting. Look in your Zoom meetings: if it is there, paste its invitation instead. If not, press Make a new draft.';
  const GMAIL_UNSURE = 'Gmail didn’t confirm this draft. Look in Gmail Drafts: if the email is there, use it. If not, press Make a new draft.';
  const options = async form => ({classes: await store.classes(form.batch), bannerBase: assetBase});
  // The chosen batches in order, each once (by the store's own identity); every one must still exist.
  async function batchNames(form) {
    const seen = new Set(), names = [];
    for (const name of [form.batch, ...(form.also ?? [])]) {
      const id = name.trim() ? await store.batchId(name) : null;
      if (id == null) throw new Error(names.length ? `The batch "${name}" no longer exists. Reload the page.` : 'Pick a batch first.');
      if (seen.has(id)) continue;
      seen.add(id); names.push(name);
    }
    return names;
  }
  // Every student of the chosen batches, each address once.
  async function roster(names) {
    const seen = new Set(), to = [];
    for (const name of names) for (const email of await store.recipients(name)) {
      const key = email.toLowerCase();
      if (!seen.has(key)) { seen.add(key); to.push(email); }
    }
    if (!to.length) throw new Error('Add student emails to the batch first.');
    if (to.length > 499) throw new Error(`These batches have ${to.length} students. Gmail allows 499 in one email, so choose fewer batches.`);
    return to;
  }
  const kit = (m, to) => ({subject: m.subject, html: m.copyHtml, text: m.text, emails: to});
  function ready(op, email) {
    const d = op.data, m = d.mail;
    return {count: d.recipients.length, subject: m.subject, zoom: !!d.meeting, html: m.copyHtml, copy: kit(m, d.recipients), ...gmailLinks(email, d.messageId)};
  }
  async function complete(op, messageId) {
    const d = op.data, ids = d.batchIds ?? [d.batchId];
    // The class goes into every chosen batch's history, with that batch's own student count. The main batch keeps
    // the operation ID (reminders and stats look it up); the others get a suffix, since class IDs are unique.
    for (const [i, batchId] of ids.entries()) {
      const name = await store.batchName(batchId);
      if (name) await store.recordClass(name, {...d.mail.history, ID: i ? op.id + '#' + (i + 1) : op.id,
        Students: ids.length > 1 ? (await store.recipients(name)).length : d.recipients.length, 'Sent at': d.created});
    }
    d.messageId = messageId;
    await store.saveOperation(op.id, op.fingerprint, 'complete', d);
    op.state = 'complete';
  }
  async function prepare(id, form, session) {
    validateForm(form);
    const fingerprint = createHash('sha256').update(JSON.stringify(form)).digest('hex');
    let op = await store.getOperation(id);
    if (op && op.fingerprint !== fingerprint) throw new Error('The form changed. Start a new draft.');
    if (!op) {
      const names = await batchNames(form), recipients = await roster(names);
      const batchIds = await Promise.all(names.map(n => store.batchId(n)));
      // Validate everything before creating an external meeting or draft.
      await mail.buildMail(form, await options(form));
      op = {id, fingerprint, state: 'new', data: {batchId: batchIds[0], batchIds, recipients, created: new Date(Date.now() + 360 * 60000).toISOString().slice(0, 16).replace('T', ' ')}};
    }
    const d = op.data;
    const save = async state => { await store.saveOperation(id, fingerprint, state, d); op.state = state; };
    if (op.state === 'complete') return ready(op, session.email);
    if (op.state === 'creatingMeeting') throw unsure(session, ZOOM_UNSURE);
    if (op.state === 'creatingDraft') throw unsure(session, GMAIL_UNSURE);
    if (!d.mail) {
      d.mail = await mail.buildMail(form, {...await options(form), real: true, createMeeting: async (...args) => {
        if (d.meeting) return d.meeting;
        await save('creatingMeeting');
        try { d.meeting = await zoom.meeting(...args); } catch (e) {
          if (e.notCreated) { await save('new'); throw e; }
          throw unsure(session, ZOOM_UNSURE, e);
        }
        await save('meetingReady');
        return d.meeting;
      }});
      await save('built');
    }
    const m = d.mail;
    const payload = {owner: session.email, recipients: d.recipients, subject: m.subject, text: m.text, html: m.html};
    if (!d.draftId) {
      await save('creatingDraft');
      let draft;
      try { draft = await gmail.draft(session.accessToken, payload); } catch (e) {
        if (e.notCreated) { await save('built'); throw e; }
        throw unsure(session, GMAIL_UNSURE, e);
      }
      d.draftId = draft.id; d.messageId = draft.messageId;
      await save('draftReady');
    }
    if (form.files?.length) {
      // An attachment update replaces the message ID, not the draft ID. Recover if the browser lost the acknowledgement.
      if (op.state === 'awaitingFiles') {
        const current = await gmail.getMessageId(session.accessToken, d.draftId);
        if (current !== d.messageId) {
          throw new Error('This draft has changed in Gmail. Check its attachments in Drafts before trying again.');
        }
      }
      const {uploadUrl} = await gmail.beginAttachmentUpload(session.accessToken, d.draftId);
      await save('awaitingFiles');
      return {...ready(op, session.email), attachment: {...payload, uploadUrl}};
    }
    await complete(op, d.messageId);
    return ready(op, session.email);
  }
  // The saved operation state, in the words the page shows as steps. Read-only; safe to poll.
  const STEP = {creatingMeeting: 'zoom', meetingReady: 'gmail', built: 'gmail', creatingDraft: 'gmail', draftReady: 'files', awaitingFiles: 'files', complete: 'done'};
  return {
    async status(id) {
      if (typeof id !== 'string' || !uuid.test(id)) throw new Error('Invalid draft request.');
      return STEP[(await store.getOperation(id))?.state] ?? 'waiting';
    },
    async preview(form) {
      validateForm(form);
      // No batch picked yet: the email still shows as chosen, with nobody to send it to.
      const names = form.batch.trim() ? await batchNames(form) : [], to = names.length ? await roster(names) : [];
      const m = await mail.buildMail(names.length ? form : {...form, batch: 'No batch yet'}, await options(form));
      return {count: to.length, html: m.html, subject: m.subject, copy: automatic(form) || !to.length ? null : kit(m, to)};
    },
    prepareDraft: (id, form, session) => exclusive(id, () => prepare(id, form, session)),
    finishDraft: (id, messageId, session) => exclusive(id, async () => {
      const op = await store.getOperation(id);
      if (!op || !['awaitingFiles', 'complete'].includes(op.state)) throw new Error('No attachment draft is waiting.');
      if (op.state !== 'complete') {
        const current = await gmail.getMessageId(session.accessToken, op.data.draftId);
        if (current === op.data.messageId || current !== messageId) throw new Error('Gmail has not confirmed the attachment update. Check Drafts.');
        await complete(op, current);
      }
      return gmailLinks(session.email, op.data.messageId);
    }),
  };
}
