import { buildMime } from '../public/mime.mjs';
import { isGmailId, validateUploadUrl } from '../public/attachments.mjs';

const api = 'https://gmail.googleapis.com';
const drafts = '/gmail/v1/users/me/drafts';

function authorization(token) {
  if (typeof token !== 'string' || token.length > 8192 || !/^[a-z0-9._~+/\-]+=*$/i.test(token)) throw new TypeError('Invalid Gmail access token.');
  return { Authorization: `Bearer ${token}` };
}

function draftPath(id) {
  if (!isGmailId(id)) throw new TypeError('Invalid Gmail draft ID.');
  return `${drafts}/${id}`;
}

async function readDraft(response, expectedId) {
  const data = await response.json().catch(() => null);
  if (!isGmailId(data?.id) || !isGmailId(data?.message?.id) || (expectedId !== undefined && data.id !== expectedId)) {
    throw new Error('Gmail did not return the expected draft and message IDs.');
  }
  return { id: data.id, messageId: data.message.id };
}

export function createGmail({ fetchImpl = fetch, origin } = {}) {
  if (origin !== undefined && (!/^https?:\/\//.test(origin) || new URL(origin).origin !== origin)) throw new TypeError('Use an HTTP(S) application origin.');
  // Never retry a create or follow a redirect. A lost response can mean that
  // Gmail already created the draft; only a definitive refusal is safe to retry.
  async function request(url, init, creating = false) {
    let response;
    try {
      response = await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(30_000) });
    } catch {
      throw new Error('Gmail did not confirm the request. Check your connection and your drafts.');
    }
    if (!response.ok) {
      const error = new Error(`Gmail request failed (HTTP ${response.status}).`);
      if (creating && response.status >= 400 && response.status < 500 && response.status !== 408) error.notCreated = true;
      throw error;
    }
    return response;
  }
  return {
    async draft(accessToken, message) {
      let init;
      try {
        const headers = { ...authorization(accessToken), 'Content-Type': 'application/json' };
        const mime = await buildMime(message);
        const raw = Buffer.from(await mime.arrayBuffer()).toString('base64url');
        const json = new Blob([JSON.stringify({ message: { raw } })]);
        headers['Content-Length'] = String(json.size);
        // A replayable JSON string can make Node fetch repeat the POST on HTTP 421.
        init = { method: 'POST', headers, body: json.stream(), duplex: 'half' };
      } catch (error) {
        error.notCreated = true; // no HTTP request has been attempted
        throw error;
      }
      return readDraft(await request(api + drafts, init, true));
    },
    async beginAttachmentUpload(accessToken, draftId) {
      const path = draftPath(draftId);
      const headers = { ...authorization(accessToken), 'X-Upload-Content-Type': 'message/rfc822' };
      if (origin) headers.Origin = origin;
      const response = await request(`${api}/upload${path}?uploadType=resumable`, { method: 'PUT', headers });
      return { uploadUrl: validateUploadUrl(response.headers.get('Location'), draftId) };
    },
    async getMessageId(accessToken, draftId) {
      const url = `${api}${draftPath(draftId)}?format=minimal&fields=id,message(id)`;
      const response = await request(url, { method: 'GET', headers: authorization(accessToken) });
      return (await readDraft(response, draftId)).messageId;
    },
  };
}
