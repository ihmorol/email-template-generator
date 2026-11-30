import { pathToFileURL } from 'node:url';
import mail from './mail.cjs';

const batchKey = name => String(name ?? '').trim().toLowerCase();
const dhakaNow = () => new Date(Date.now() + 360 * 60000).toISOString().slice(0, 16).replace('T', ' ');
const startFormat = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const localTime = s => Date.parse(s.replace(' ', 'T') + ':00+06:00');
const classTime = c => c.Start || c['Sent at'].replace(' ', 'T');
const ended = (c, now) => !c.Start || localTime(c.Start) + (Number(c['Planned min']) || 60) * 60000 < now;
const whenFormat = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Dhaka', weekday: 'short', month: 'short',
  day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true });
function when(s) {
  const time = localTime(s);
  if (!Number.isFinite(time)) return '';
  const p = Object.fromEntries(whenFormat.formatToParts(time).map(({ type, value }) => [type, value]));
  return `${p.weekday}, ${p.day} ${p.month}, ${p.hour}:${p.minute} ${p.dayPeriod}`;
}
function stats(rows, now) {
  const totals = { classes: 0, live: 0, recorded: 0, minutes: 0 };
  for (const c of rows) {
    if ((c.Type !== 'live' && c.Type !== 'recorded') || !ended(c, now)) continue;
    totals.classes++;
    totals[c.Type]++;
    totals.minutes += Number(c['Actual min']) || Number(c['Planned min']) || 0;
  }
  return totals;
}

// Class times this batch has used: the last one first, then the most used. Three per kind.
function slots(rows) {
  const found = new Map();
  rows.forEach((c, order) => {
    if ((c.Type !== 'live' && c.Type !== 'test') || !startFormat.test(c.Start)) return;
    const slot = { type: c.Type, time: c.Start.slice(11), minutes: Number(c['Planned min']) || 60 };
    const key = slot.type + slot.time + '|' + slot.minutes;
    const seen = found.get(key) ?? { ...slot, uses: 0 };
    seen.uses++; seen.order = order;
    found.set(key, seen);
  });
  return ['live', 'test'].flatMap(type => {
    const list = [...found.values()].filter(s => s.type === type).sort((a, b) => b.order - a.order);
    return [list[0], ...list.slice(1).sort((a, b) => b.uses - a.uses || b.order - a.order)].filter(Boolean).slice(0, 3);
  }).map(({ order, ...slot }) => slot);
}

// Callers construct a metadata snapshot, not a request/provider response. Reject
// accidental inclusion of binary bodies, credentials and resumable upload sessions.
const privateField = /^(?:files?|attachments?|filedata|filebytes|bannerbytes|raw|base64|authorization|cookie|clientsecret|(?:access|refresh|id)?tokens?|upload(?:url|uri|session)|starturl)$/i;
const privateValue = /data:[\w.+/;=-]*;base64,|[?&](?:amp;)?(?:upload_id|access_token|refresh_token)=|https?:\/\/(?:[\w-]+\.)*googleapis\.com\/upload\//i;
function journalJson(data) {
  return JSON.stringify(data, function (key, value) {
    const original = this[key]; // Buffer.toJSON would otherwise disguise bytes as an ordinary array.
    const proto = original && typeof original === 'object' ? Object.getPrototypeOf(original) : null;
    if ((proto && proto !== Object.prototype && !Array.isArray(original)) || privateField.test(key.replace(/[-_]/g, '')) ||
        (typeof value === 'string' && privateValue.test(value))) throw new Error('Operation data must contain only non-sensitive JSON metadata.');
    return value;
  });
}

// `location` is a libSQL/Turso URL (with its token) in production, or a private file path outside
// the web root (or ':memory:') when running locally and in tests.
// Browser sessions by SHA-256 of the cookie value, so a copied database holds no usable cookie.
const SESSIONS = `CREATE TABLE IF NOT EXISTS sessions (
        hash TEXT PRIMARY KEY, email TEXT NOT NULL, created INTEGER NOT NULL, last_seen INTEGER NOT NULL
      ) STRICT;`;

export async function createStore(location, authToken) {
  const remote = /^(?:libsql|https?|wss?):\/\//.test(location);
  const url = remote || location === ':memory:' ? location : pathToFileURL(location).href;
  // A local file waits up to five seconds for a busy writer.
  // Turso over plain HTTPS (no native code, suits serverless); the native SQLite driver only for a local file.
  const { createClient } = await import(remote ? '@libsql/client/web' : '@libsql/client/sqlite3');
  const db = createClient(remote ? { url, authToken } : { url, timeout: 5000 });
  const one = async (c, sql, ...args) => { const row = (await c.execute({ sql, args })).rows[0]; return row ? { ...row } : null; };
  const all = async (c, sql, ...args) => (await c.execute({ sql, args })).rows.map(row => ({ ...row }));
  const run = (c, sql, ...args) => c.execute({ sql, args });
  async function transaction(action, mode = 'write') {
    const tx = await db.transaction(mode);
    try {
      const result = await action(tx);
      await tx.commit();
      return result;
    } finally {
      tx.close(); // Rolls back unless committed.
    }
  }

  try {
    // WAL keeps reads working during a write and survives a crash mid-write. Turso manages its own journal.
    if (!remote && location !== ':memory:') await db.execute('PRAGMA journal_mode = WAL');
    await db.executeMultiple(`
      CREATE TABLE IF NOT EXISTS batches (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        name_key TEXT UNIQUE,
        emails TEXT NOT NULL CHECK (json_type(emails) = 'array'),
        created TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS classes (
        ID TEXT PRIMARY KEY,
        batch_id INTEGER NOT NULL REFERENCES batches(id),
        Type TEXT NOT NULL, Title TEXT NOT NULL, Start TEXT NOT NULL,
        "Planned min" TEXT NOT NULL, "Actual min" TEXT NOT NULL, Attended TEXT NOT NULL,
        "Meeting ID" TEXT NOT NULL, Link TEXT NOT NULL, "Sent at" TEXT NOT NULL,
        Students TEXT NOT NULL, Passcode TEXT NOT NULL, Note TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS class_batch ON classes(batch_id);
      CREATE TABLE IF NOT EXISTS templates (
        id INTEGER PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, time TEXT NOT NULL, minutes INTEGER NOT NULL,
        UNIQUE (kind, title, time, minutes)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS operations (
        id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, state TEXT NOT NULL,
        data TEXT NOT NULL CHECK (json_valid(data))
      ) STRICT;
      -- One Google grant per allowed account. Only ciphertext is stored; the key is a server secret.
      CREATE TABLE IF NOT EXISTS google_grants (
        email TEXT PRIMARY KEY, sealed TEXT NOT NULL
      ) STRICT;
      ${SESSIONS}
      -- Google sign-in attempts between the redirect and the callback, by SHA-256 of the state value.
      CREATE TABLE IF NOT EXISTS sign_ins (
        hash TEXT PRIMARY KEY, data TEXT NOT NULL CHECK (json_valid(data)), expires INTEGER NOT NULL,
        used INTEGER NOT NULL DEFAULT 0
      ) STRICT;
    `);
    // Before 2.3 there was one grant and sessions did not name their account. Keep the grant;
    // old sessions end (sign in once more).
    if (await one(db, "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'google_grant'")) {
      await db.batch(['INSERT OR IGNORE INTO google_grants (email, sealed) SELECT email, sealed FROM google_grant',
        'DROP TABLE IF EXISTS google_grant'], 'write');
    }
    if (!await one(db, "SELECT 1 AS found FROM pragma_table_info('sessions') WHERE name = 'email'")) {
      await db.batch(['DROP TABLE IF EXISTS sessions', SESSIONS], 'write');
    }
    // A draft record exists so a retried request never makes a second meeting or draft. After 30 days no retry
    // is coming, so it goes, with the email copy it holds (links and passcodes). Class history is kept apart.
    const monthAgo = new Date(Date.now() + 360 * 60000 - 30 * 864e5).toISOString().slice(0, 16).replace('T', ' '); // Dhaka time
    await run(db, "DELETE FROM operations WHERE json_extract(data, '$.created') < ?", monthAgo);
  } catch (error) {
    db.close();
    throw error;
  }

  const batch = (name, c = db) => one(c, 'SELECT id, name, emails FROM batches WHERE name_key = ?', batchKey(name));
  async function requireBatch(name, c) {
    const row = await batch(name, c);
    if (!row) throw new Error('That batch no longer exists.');
    return row;
  }
  async function saveBatch(oldName, name, text) {
    name = String(name ?? '').trim();
    if (!name) throw new Error('Give the batch a name.');
    const { emails } = mail.checkEmails(text);
    if (!emails.length) throw new Error('No email addresses found. Nothing was saved.');
    return transaction(async tx => {
      const old = oldName ? await requireBatch(oldName, tx) : null;
      const same = await batch(name, tx);
      if (same && same.id !== old?.id) throw new Error('There is already a batch called ' + same.name + '. Pick another name.');
      const roster = JSON.stringify(emails);
      if (old) {
        await run(tx, 'UPDATE batches SET name = ?, name_key = ?, emails = ? WHERE id = ?', name, batchKey(name), roster, old.id);
      } else {
        await run(tx, 'INSERT INTO batches (name, name_key, emails, created) VALUES (?, ?, ?, ?)', name, batchKey(name), roster, dhakaNow().slice(0, 10));
      }
      return { name, count: emails.length };
    });
  }
  // Deleting takes the batch out of every list but keeps its row: the student emails and its class history stay
  // in the database (nothing is lost), and the name is free for a new batch.
  async function deleteBatch(name) {
    await run(db, 'UPDATE batches SET name_key = NULL WHERE name_key = ?', batchKey(name));
  }
  async function recordClass(name, history) {
    if (typeof history?.ID !== 'string' || !history.ID.trim()) throw new Error('A class operation ID is required.');
    await transaction(async tx => {
      const roster = await batch(name, tx);
      if (!roster) {
        // A retried operation may still carry the name used before a rename or deletion.
        if (await one(tx, 'SELECT 1 AS found FROM classes WHERE ID = ?', history.ID)) return;
        throw new Error('That batch no longer exists.');
      }
      const fields = ['Type', 'Title', 'Start', 'Planned min', 'Actual min', 'Attended', 'Meeting ID', 'Link', 'Sent at', 'Students', 'Passcode', 'Note'];
      const row = { ...history, 'Sent at': history['Sent at'] ?? dhakaNow(), Students: history.Students ?? JSON.parse(roster.emails).length };
      await run(tx, `INSERT INTO classes (ID, batch_id, Type, Title, Start, "Planned min", "Actual min", Attended,
        "Meeting ID", Link, "Sent at", Students, Passcode, Note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(ID) DO NOTHING`, history.ID, roster.id, ...fields.map(key => String(row[key] ?? '')));
    });
  }
  async function classes(name, c = db) {
    return (await all(c, `SELECT c.*, b.name AS Batch FROM classes c JOIN batches b ON b.id = c.batch_id
      WHERE b.name_key = ? ORDER BY c.rowid`, batchKey(name))).map(({ batch_id, ...history }) => history);
  }
  async function setActual(id, minutes, attended) {
    await run(db, 'UPDATE classes SET "Actual min" = ?, Attended = ? WHERE ID = ?', String(minutes ?? ''), String(attended ?? ''), String(id));
  }
  function pageBatches() {
    return transaction(async tx => {
      const now = Date.now();
      const batches = await all(tx, 'SELECT id, name, json_array_length(emails) AS count, created FROM batches WHERE name_key IS NOT NULL');
      const history = await all(tx, `SELECT batch_id, c.ID, Type, Title, Start, "Planned min", "Actual min", Link, "Sent at"
        FROM classes c JOIN batches b ON c.batch_id = b.id WHERE b.name_key IS NOT NULL ORDER BY c.rowid`);
      const byBatch = Map.groupBy(history, c => c.batch_id);
      return batches.map(({ id, name, count, created }) => {
        const rows = byBatch.get(id) ?? [];
        const upcoming = [];
        let recent = created;
        for (const c of rows) {
          if (c['Sent at'] > recent) recent = c['Sent at'];
          if ((c.Type === 'live' || c.Type === 'test') && c.Link && startFormat.test(c.Start) && !ended(c, now)) {
            upcoming.push({ id: c.ID, type: c.Type, title: c.Title, start: c.Start });
          }
        }
        upcoming.sort((a, b) => a.start.localeCompare(b.start));
        return { name, count, stats: stats(rows, now), recent, slots: slots(rows), upcoming };
      }).sort((a, b) => b.recent.localeCompare(a.recent) || b.name.localeCompare(a.name, undefined, { numeric: true }));
    }, 'read');
  }
  // A class time is kind + clock time + length. Templates are the teacher's saved ones.
  async function saveTemplate({ kind, title, time, minutes } = {}) {
    title = String(title ?? '').trim();
    if (!['live', 'test'].includes(kind)) throw new Error('Templates are for live classes and tests.');
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('Pick a valid time.');
    if (!Number.isSafeInteger(minutes) || minutes < 15 || minutes > 300) throw new Error('Pick a length between 15 minutes and 5 hours.');
    if (title.length > 256 || /[\r\n]/.test(title)) throw new Error('Use a shorter, one-line title.');
    await run(db, 'INSERT INTO templates (kind, title, time, minutes) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', kind, title, time, minutes);
    return (await one(db, 'SELECT id FROM templates WHERE kind = ? AND title = ? AND time = ? AND minutes = ?', kind, title, time, minutes)).id;
  }
  function batchDetail(name) {
    return transaction(async tx => {
      const b = await requireBatch(name, tx), now = Date.now();
      const rows = (await classes(b.name, tx)).sort((a, b) => classTime(b).localeCompare(classTime(a)));
      return { name: b.name, emails: JSON.parse(b.emails), stats: stats(rows, now), classes: rows.map(c => ({
        type: c.Type, title: c.Title, when: when(classTime(c)), planned: Number(c['Planned min']) || 0,
        actual: Number(c['Actual min']) || 0, attended: Number(c.Attended) || 0, students: Number(c.Students) || 0,
        ended: ended(c, now), note: c.Type === 'noclass' ? c.Note : '',
      })) };
    }, 'read');
  }
  async function getOperation(id) {
    const row = await one(db, 'SELECT id, fingerprint, state, data FROM operations WHERE id = ?', String(id));
    return row ? { ...row, data: JSON.parse(row.data) } : null;
  }
  async function saveOperation(id, fingerprint, state, data) {
    await run(db, `INSERT INTO operations (id, fingerprint, state, data) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET fingerprint = excluded.fingerprint, state = excluded.state, data = excluded.data`,
      id, fingerprint, state, journalJson(data));
  }
  // A sign-in attempt is claimed once, by its matching state, so a replayed callback finds it used.
  // A wrong state leaves it untouched. Expired and excess attempts are pruned as new ones arrive.
  async function saveSignIn(hash, data, expires) {
    await run(db, 'DELETE FROM sign_ins WHERE expires <= ? OR hash NOT IN (SELECT hash FROM sign_ins ORDER BY expires DESC LIMIT 511)', Date.now());
    await run(db, 'INSERT INTO sign_ins (hash, data, expires) VALUES (?, ?, ?)', hash, JSON.stringify(data), expires);
  }
  async function claimSignIn(hash, state) {
    const row = await one(db, `UPDATE sign_ins SET used = 1 WHERE hash = ? AND used = 0 AND expires > ?
      AND json_extract(data, '$.state') = ? RETURNING data`, String(hash ?? ''), Date.now(), String(state ?? ''));
    return row ? JSON.parse(row.data) : null;
  }
  return {
    saveBatch, deleteBatch, saveTemplate,
    templates: () => all(db, 'SELECT id, kind, title, time, minutes FROM templates ORDER BY id'),
    deleteTemplate: async id => { await run(db, 'DELETE FROM templates WHERE id = ?', Number(id) || 0); },
    classes: name => classes(name), recordClass, setActual, pageBatches, batchDetail, getOperation, saveOperation, saveSignIn, claimSignIn,
    // Still there (not cancelled by a newer sign-in or a sign-out) and not expired.
    signInPending: async hash => !!await one(db, 'SELECT 1 AS found FROM sign_ins WHERE hash = ? AND expires > ?', String(hash ?? ''), Date.now()),
    dropSignIn: async hash => { if (hash) await run(db, 'DELETE FROM sign_ins WHERE hash = ?', String(hash)); },
    batchId: async name => (await batch(name))?.id ?? null,
    batchName: async id => (await one(db, 'SELECT name FROM batches WHERE id = ? AND name_key IS NOT NULL', Number(id) || 0))?.name ?? null,
    recipients: async name => JSON.parse((await batch(name))?.emails ?? '[]'),
    close: () => db.close(),
    grants: () => all(db, 'SELECT email, sealed FROM google_grants ORDER BY email'),
    grant: email => one(db, 'SELECT email, sealed FROM google_grants WHERE email = ?', String(email ?? '')),
    saveGrant: async (email, sealed) => { await run(db, `INSERT INTO google_grants (email, sealed) VALUES (?, ?)
      ON CONFLICT(email) DO UPDATE SET sealed = excluded.sealed`, email, sealed); },
    // Ending an account's grant ends that account's sessions in the same step.
    clearGrant: email => transaction(async tx => {
      await run(tx, 'DELETE FROM google_grants WHERE email = ?', String(email ?? ''));
      await run(tx, 'DELETE FROM sessions WHERE email = ?', String(email ?? ''));
    }),
    addSession: async (hash, email, now) => { await run(db, 'INSERT INTO sessions (hash, email, created, last_seen) VALUES (?, ?, ?, ?)', hash, email, now, now); },
    session: hash => one(db, 'SELECT email, created, last_seen FROM sessions WHERE hash = ?', String(hash)),
    touchSession: async (hash, now) => { await run(db, 'UPDATE sessions SET last_seen = ? WHERE hash = ?', now, hash); },
    dropSession: async hash => { await run(db, 'DELETE FROM sessions WHERE hash = ?', String(hash)); },
    healthy: async () => (await one(db, 'SELECT 1 AS ok'))?.ok === 1,
    pragmas: async () => Object.fromEntries(await Promise.all(['journal_mode', 'busy_timeout', 'foreign_keys']
      .map(async p => [p, Object.values(await one(db, 'PRAGMA ' + p))[0]]))),
  };
}
