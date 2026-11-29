import { DatabaseSync } from 'node:sqlite';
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

// The server supplies a filename on private persistent storage outside the web root.
export function createStore(filename) {
  const db = new DatabaseSync(filename, { enableForeignKeyConstraints: true, timeout: 5000 });
  // WAL keeps reads working during a write and survives a crash mid-write.
  db.exec('PRAGMA journal_mode = WAL');
  const sql = statement => db.prepare(statement);
  function transaction(action, write = true) {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  try {
    transaction(() => db.exec(`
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
      -- One Owner, so one Google grant. Only ciphertext is stored; the key is a server secret.
      CREATE TABLE IF NOT EXISTS google_grant (
        id INTEGER PRIMARY KEY CHECK (id = 1), email TEXT NOT NULL, sealed TEXT NOT NULL
      ) STRICT;
      -- Browser sessions by SHA-256 of the cookie value, so a copied file holds no usable cookie.
      CREATE TABLE IF NOT EXISTS sessions (
        hash TEXT PRIMARY KEY, created INTEGER NOT NULL, last_seen INTEGER NOT NULL
      ) STRICT;
    `));
  } catch (error) {
    db.close();
    throw error;
  }

  function batch(name) {
    return sql('SELECT id, name, emails FROM batches WHERE name_key = ?').get(batchKey(name));
  }
  function requireBatch(name) {
    const row = batch(name);
    if (!row) throw new Error('That batch no longer exists.');
    return row;
  }
  function saveBatch(oldName, name, text) {
    name = String(name ?? '').trim();
    if (!name) throw new Error('Give the batch a name.');
    const { emails } = mail.checkEmails(text);
    if (!emails.length) throw new Error('No email addresses found. Nothing was saved.');
    return transaction(() => {
      const old = oldName ? requireBatch(oldName) : null;
      const same = batch(name);
      if (same && same.id !== old?.id) throw new Error('There is already a batch called ' + same.name + '. Pick another name.');
      const roster = JSON.stringify(emails);
      if (old) {
        sql('UPDATE batches SET name = ?, name_key = ?, emails = ? WHERE id = ?').run(name, batchKey(name), roster, old.id);
      } else {
        sql('INSERT INTO batches (name, name_key, emails, created) VALUES (?, ?, ?, ?)').run(name, batchKey(name), roster, dhakaNow().slice(0, 10));
      }
      return { name, count: emails.length };
    });
  }
  // Retire the identity and remove the roster; history can still reference this id.
  function deleteBatch(name) {
    sql("UPDATE batches SET name_key = NULL, emails = '[]' WHERE name_key = ?").run(batchKey(name));
  }
  function recordClass(name, history) {
    if (typeof history?.ID !== 'string' || !history.ID.trim()) throw new Error('A class operation ID is required.');
    transaction(() => {
      const roster = batch(name);
      if (!roster) {
        // A retried operation may still carry the name used before a rename or deletion.
        if (sql('SELECT 1 FROM classes WHERE ID = ?').get(history.ID)) return;
        throw new Error('That batch no longer exists.');
      }
      const fields = ['Type', 'Title', 'Start', 'Planned min', 'Actual min', 'Attended', 'Meeting ID', 'Link', 'Sent at', 'Students', 'Passcode', 'Note'];
      const row = { ...history, 'Sent at': history['Sent at'] ?? dhakaNow(), Students: history.Students ?? JSON.parse(roster.emails).length };
      sql(`INSERT INTO classes (ID, batch_id, Type, Title, Start, "Planned min", "Actual min", Attended,
        "Meeting ID", Link, "Sent at", Students, Passcode, Note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(ID) DO NOTHING`).run(history.ID, roster.id, ...fields.map(key => String(row[key] ?? '')));
    });
  }
  function classes(name) {
    return sql(`SELECT c.*, b.name AS Batch FROM classes c JOIN batches b ON b.id = c.batch_id
      WHERE b.name_key = ? ORDER BY c.rowid`).all(batchKey(name)).map(({ batch_id, ...history }) => history);
  }
  function setActual(id, minutes, attended) {
    sql('UPDATE classes SET "Actual min" = ?, Attended = ? WHERE ID = ?').run(String(minutes ?? ''), String(attended ?? ''), id);
  }
  function pageBatches() {
    return transaction(() => {
      const now = Date.now();
      const batches = sql('SELECT id, name, json_array_length(emails) AS count, created FROM batches WHERE name_key IS NOT NULL').all();
      const history = sql(`SELECT batch_id, c.ID, Type, Title, Start, "Planned min", "Actual min", Link, "Sent at"
        FROM classes c JOIN batches b ON c.batch_id = b.id WHERE b.name_key IS NOT NULL`).all();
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
    }, false);
  }
  // A class time is kind + clock time + length. Templates are the teacher's saved ones.
  function saveTemplate({ kind, title, time, minutes } = {}) {
    title = String(title ?? '').trim();
    if (!['live', 'test'].includes(kind)) throw new Error('Templates are for live classes and tests.');
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('Pick a valid time.');
    if (!Number.isSafeInteger(minutes) || minutes < 15 || minutes > 300) throw new Error('Pick a length between 15 minutes and 5 hours.');
    if (title.length > 256 || /[\r\n]/.test(title)) throw new Error('Use a shorter, one-line title.');
    sql('INSERT INTO templates (kind, title, time, minutes) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING').run(kind, title, time, minutes);
    return sql('SELECT id FROM templates WHERE kind = ? AND title = ? AND time = ? AND minutes = ?').get(kind, title, time, minutes).id;
  }
  function batchDetail(name) {
    return transaction(() => {
      const b = requireBatch(name), now = Date.now();
      const rows = classes(b.name).sort((a, b) => classTime(b).localeCompare(classTime(a)));
      return { name: b.name, emails: JSON.parse(b.emails), stats: stats(rows, now), classes: rows.map(c => ({
        type: c.Type, title: c.Title, when: when(classTime(c)), planned: Number(c['Planned min']) || 0,
        actual: Number(c['Actual min']) || 0, attended: Number(c.Attended) || 0, students: Number(c.Students) || 0,
        ended: ended(c, now), note: c.Type === 'noclass' ? c.Note : '',
      })) };
    }, false);
  }
  function getOperation(id) {
    const row = sql('SELECT id, fingerprint, state, data FROM operations WHERE id = ?').get(id);
    return row ? { ...row, data: JSON.parse(row.data) } : null;
  }
  function saveOperation(id, fingerprint, state, data) {
    sql(`INSERT INTO operations (id, fingerprint, state, data) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET fingerprint = excluded.fingerprint, state = excluded.state, data = excluded.data`)
      .run(id, fingerprint, state, journalJson(data));
  }
  return {
    saveBatch, deleteBatch, saveTemplate,
    templates: () => sql('SELECT id, kind, title, time, minutes FROM templates ORDER BY id').all().map(t => ({ ...t })),
    deleteTemplate: id => { sql('DELETE FROM templates WHERE id = ?').run(Number(id)); }, classes, recordClass, setActual, pageBatches, batchDetail, getOperation, saveOperation,
    batchId: name => batch(name)?.id ?? null,
    batchName: id => sql('SELECT name FROM batches WHERE id = ? AND name_key IS NOT NULL').get(id)?.name ?? null,
    recipients: name => JSON.parse(batch(name)?.emails ?? '[]'),
    close: () => db.close(),
    grant: () => { const g = sql('SELECT email, sealed FROM google_grant WHERE id = 1').get(); return g ? { ...g } : null; },
    saveGrant: (email, sealed) => { sql(`INSERT INTO google_grant (id, email, sealed) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET email = excluded.email, sealed = excluded.sealed`).run(email, sealed); },
    // Ending the grant ends every session in the same step.
    clearGrant: () => transaction(() => { sql('DELETE FROM google_grant').run(); sql('DELETE FROM sessions').run(); }),
    addSession: (hash, now) => { sql('INSERT INTO sessions (hash, created, last_seen) VALUES (?, ?, ?)').run(hash, now, now); },
    session: hash => { const r = sql('SELECT created, last_seen FROM sessions WHERE hash = ?').get(hash); return r ? { ...r } : null; },
    touchSession: (hash, now) => { sql('UPDATE sessions SET last_seen = ? WHERE hash = ?').run(now, hash); },
    dropSession: hash => { sql('DELETE FROM sessions WHERE hash = ?').run(hash); },
    healthy: () => sql('SELECT 1 AS ok').get().ok === 1,
    pragmas: () => Object.fromEntries(['journal_mode', 'busy_timeout', 'foreign_keys'].map(p => [p, Object.values(sql('PRAGMA ' + p).get())[0]])),
  };
}
