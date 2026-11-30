import { execFile } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { existsSync } from 'node:fs';

// The bundled ffmpeg (ffmpeg-static, needed on serverless hosts), else one on the PATH.
const bundled = await import('ffmpeg-static').then(m => m.default, () => null);
const FFMPEG = bundled && existsSync(bundled) ? bundled : 'ffmpeg';

// One small JPEG from a recording, read with HTTP range requests (not the whole video).
// ponytail: the token is an ffmpeg argument, visible to other local users of the server; fine for a one-user host.
const ffmpegFrame = (url, token, seconds) => new Promise(resolve => execFile(FFMPEG, ['-v', 'error', '-ss', String(seconds),
  '-headers', 'Authorization: Bearer ' + token + '\r\n', '-i', url, '-frames:v', '1', '-vf', 'scale=240:-2', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1'],
  { encoding: 'buffer', timeout: 30_000, maxBuffer: 1 << 20, windowsHide: true }, (error, out) => resolve(error || !out.length ? null : out)));

// Server-side adapter. Keep credentials, grants and raw Zoom responses inside this module.
const TOKEN_URL = 'https://zoom.us/oauth/token';
const API = 'https://api.zoom.us/v2';
const SCOPES = {
  create: ['meeting:write:meeting:admin', 'meeting:write:admin'],
  recordings: ['cloud_recording:read:list_user_recordings:admin', 'recording:read:admin'],
  past: ['meeting:read:past_meeting:admin', 'meeting:read:admin'],
};
// Optional: lets V2 read a recording's plain passcode, so students must type it. Never reported as a problem.
const PASSCODE_SCOPES = ['cloud_recording:read:recording_settings:admin', 'cloud_recording:read:recording_settings', 'recording:read:admin'];
const DAY = 86_400_000;
const withParam = (link, key, value) => { const u = new URL(link); if (value) u.searchParams.set(key, value); else u.searchParams.delete(key); return u.href; };
const text = value => typeof value === 'string' ? value : '';
const hasScope = (grant, capability) => SCOPES[capability].some(scope => grant.scopes.has(scope));
const scopeProblem = capability => `The Zoom app needs the ${SCOPES[capability][0]} scope.`;
const hostProblem = 'Set ZOOM_HOST_EMAIL to the email or user ID of the Zoom host.';
const meetingId = value => (typeof value === 'string' || Number.isSafeInteger(value)) && /^\d{1,15}$/.test(value);

function attendeeLink(value) {
  const url = URL.parse(text(value));
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port ||
      !/(^|\.)zoom\.(us|com)$/.test(url.hostname) || url.pathname.startsWith('/s/') ||
      url.searchParams.has('zak') || url.searchParams.has('access_token')) return '';
  return url.href;
}

export function createZoom({ account, id, secret, host, fetchImpl = fetch, grabFrame = ffmpegFrame } = {}) {
  const videos = new Map(); // thumbnail id -> { url, minutes }, only for recordings this server listed
  let relisting = null;
  const configured = [account, id, secret].every(value => text(value).trim());
  const user = text(host).trim();
  const userPath = /^[\w+@.-]+$/.test(user) && !/^\.+$|^me$/i.test(user) ? `/users/${encodeURIComponent(user)}` : null;
  let cached, pending;

  async function request(url, init, operation) {
    let response;
    try {
      response = await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(10_000) });
    } catch {
      // Fetch exceptions and Zoom error bodies can contain URLs, headers, or credentials.
      throw new Error(`Zoom ${operation} could not be confirmed. Check the Zoom account before trying again.`);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw Object.assign(new Error(`Zoom ${operation} failed (HTTP ${response.status}).`), { status: response.status });
    }
    try {
      const body = await response.json();
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
      return body;
    } catch {
      throw new Error(`Zoom ${operation} returned an unreadable response.`);
    }
  }

  async function fetchGrant() {
    const issued = Date.now();
    const body = await request(TOKEN_URL, {
      method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}` },
      body: new URLSearchParams({ grant_type: 'account_credentials', account_id: account }),
    }, 'authentication');
    if (!/^\S+$/.test(text(body.access_token))) throw new Error('Zoom authentication returned no usable token.');
    const ttl = Number(body.expires_in) * 1000;
    const grant = { token: body.access_token, scopes: new Set(text(body.scope).split(/\s+/)),
      expires: Number.isFinite(ttl) ? issued + ttl - Math.min(60_000, ttl / 10) : issued };
    cached = grant;
    return grant;
  }

  async function grant() {
    if (!configured) throw new Error('Zoom credentials are not configured on the server.');
    if (cached && Date.now() < cached.expires) return cached;
    pending ??= fetchGrant().finally(() => { pending = undefined; });
    return pending;
  }

  async function authorized(capability) {
    if (capability !== 'past' && !userPath) throw new Error(hostProblem);
    const auth = await grant();
    if (!hasScope(auth, capability)) throw new Error(scopeProblem(capability));
    return auth;
  }

  async function api(auth, path, operation, payload) {
    const init = { method: 'GET', headers: { Authorization: `Bearer ${auth.token}` } };
    if (payload) {
      init.method = 'POST';
      init.headers['Content-Type'] = 'application/json';
      const json = new Blob([JSON.stringify(payload)]);
      init.headers['Content-Length'] = String(json.size);
      // A one-shot stream prevents Node fetch's automatic HTTP 421 replay on POST.
      init.body = json.stream();
      init.duplex = 'half';
    }
    try {
      return await request(API + path, init, operation);
    } catch (error) {
      // Refresh on the next caller's request, never by replaying an ambiguous write.
      if (error.status === 401 && cached === auth) cached = undefined;
      throw error;
    }
  }

  async function status() {
    if (!configured) return { connected: false };
    let auth;
    try { auth = await grant(); } catch (error) {
      return { connected: true, create: false, recordings: false, problem: error.message };
    }
    const notes = [];
    if (!userPath) notes.push(hostProblem);
    for (const capability of Object.keys(SCOPES)) {
      if (!hasScope(auth, capability)) notes.push(scopeProblem(capability));
    }
    return { connected: true, create: !!userPath && hasScope(auth, 'create'),
      recordings: !!userPath && hasScope(auth, 'recordings'), past: hasScope(auth, 'past'), problem: notes.join(' ') };
  }

  async function meeting(title, start, minutes) {
    let auth;
    try {
      // A round trip catches rollover values such as Feb 30 and 24:00 before any POST.
      const instant = Date.parse(`${text(start)}:00Z`);
      if (!text(title).trim() || !/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(text(start)) ||
          !Number.isFinite(instant) || new Date(instant).toISOString().slice(0, 16) !== start ||
          !Number.isSafeInteger(minutes) || minutes < 1) throw new Error('Zoom needs a title, local start time and positive duration.');
      auth = await authorized('create');
    } catch (error) {
      throw Object.assign(new Error(error.message), { notCreated: true });
    }
    let body;
    try {
      body = await api(auth, `${userPath}/meetings`, 'meeting creation', {
        topic: title, type: 2, start_time: `${start}:00`, timezone: 'Asia/Dhaka', duration: minutes,
        // Paid private classes: always a passcode, nobody in before the host, muted on entry. The account's own
        // waiting-room setting is left as it is (neither forced on nor switched off).
        password: String(randomInt(10_000_000, 100_000_000)),
        settings: { join_before_host: false, mute_upon_entry: true, private_meeting: true },
      });
    } catch (error) {
      if (error.status >= 400 && error.status < 500 && error.status !== 408) error.notCreated = true;
      throw error;
    }
    const join_url = attendeeLink(body.join_url);
    if (!meetingId(body.id) || !join_url) throw new Error('Zoom did not return usable joining details. Check Zoom before creating another meeting.');
    return { id: body.id, join_url, password: text(body.password) };
  }

  async function recordings() {
    if (!configured) return [];
    const auth = await authorized('recordings');
    const now = Date.now();
    const day = ms => new Date(ms).toISOString().slice(0, 10);
    const query = new URLSearchParams({ page_size: '30', from: day(now - 30 * DAY), to: day(now) });
    const body = await api(auth, `${userPath}/recordings?${query}`, 'recordings request');
    if (!Array.isArray(body.meetings)) throw new Error('Zoom returned an invalid recordings list.');
    const rows = [];
    const items = body.meetings.filter(item => attendeeLink(item?.share_url) && Number.isFinite(Date.parse(text(item?.start_time))));
    // Zoom's list gives the plain passcode only sometimes, and a coded one (recording_play_passcode) for the link.
    // With the optional permission, look the plain ones up, six at a time to stay within Zoom's rate limits.
    const plains = new Map(items.map(item => [item, text(item.password)]));
    if (PASSCODE_SCOPES.some(scope => auth.scopes.has(scope))) {
      const todo = items.filter(item => !plains.get(item) && text(item.uuid) && text(item.uuid).length <= 128);
      for (let i = 0; i < todo.length; i += 6) await Promise.all(todo.slice(i, i + 6).map(async item => {
        try {
          const settings = await api(auth, `/meetings/${encodeURIComponent(encodeURIComponent(item.uuid))}/recordings/settings`, 'recording passcode');
          plains.set(item, text(settings.password));
        } catch {} // still opens with the coded passcode below
      }));
    }
    for (const item of items) {
      const share = attendeeLink(item.share_url), time = Date.parse(text(item.start_time)), plain = plains.get(item);
      const coded = text(item.recording_play_passcode);
      // Plain passcode: shown in the email and kept out of the link, so students type it.
      // Coded only: put into the link, so the recording opens. Neither: flagged as unprotected.
      const link = plain ? withParam(share, 'pwd', '') : coded ? withParam(share, 'pwd', coded) : share;
      const video = (Array.isArray(item.recording_files) ? item.recording_files : []).find(f => f?.file_type === 'MP4'
        && /^[\w-]{1,128}$/.test(text(f.id)) && /^https:\/\/([\w-]+\.)*zoom\.us\//.test(text(f.download_url)));
      if (video) videos.set(video.id, { url: video.download_url, minutes: Number(item.duration) || 0 });
      rows.push({ title: text(item.topic) || 'Class recording', start: new Date(time + 6 * 3_600_000).toISOString().slice(0, 16),
        minutes: Number(item.duration) || 0, link, passcode: plain, protected: Boolean(plain || coded), ...(video && { thumb: video.id }) });
    }
    return rows.sort((a, b) => b.start.localeCompare(a.start));
  }

  async function past(id) {
    if (!configured || !meetingId(id)) return null;
    try {
      const auth = await authorized('past');
      const body = await api(auth, `/past_meetings/${id}`, 'past meeting request');
      const minutes = Number(body.duration);
      if (!Number.isFinite(minutes) || minutes <= 0) return null;
      const attended = body.participants_count;
      return { minutes, attended: Number.isSafeInteger(attended) && attended >= 0 ? attended : null };
    } catch {
      return null; // Missing scope, unfinished meeting or outage: retain planned duration.
    }
  }

  async function frame(fileId) {
    // A new server instance (serverless) has not listed the recordings yet: list them once, then look again.
    if (!videos.has(fileId)) await (relisting ??= recordings().catch(() => null).finally(() => { relisting = null; }));
    const video = videos.get(fileId);
    if (!video) return null;
    const auth = await authorized('recordings');
    return grabFrame(video.url, auth.token, Math.min(600, Math.max(5, Math.round(video.minutes * 6))));
  }

  return { status, meeting, recordings, past, frame };
}
