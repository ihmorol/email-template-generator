import { buildMime } from './mime.mjs';

export function isGmailId(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(value);
}

// Location is a bearer capability. Neither forward arbitrary Google URLs nor
// follow a redirect with the full message; never include this URL in an error.
export function validateUploadUrl(value, expectedDraftId) {
  const invalid = () => new Error('Gmail did not provide a valid draft upload session.');
  if (typeof value !== 'string' || value.length > 8192 || /[^\x21-\x7e]|[\\#]/.test(value)) throw invalid();
  let url;
  try { url = new URL(value); } catch { throw invalid(); }
  const match = /^\/(?:resumable\/)?upload\/gmail\/v1\/users\/me\/drafts\/([A-Za-z0-9_-]{1,256})$/.exec(url.pathname);
  if (!['https://gmail.googleapis.com', 'https://www.googleapis.com'].includes(url.origin) || url.username || url.password ||
      !match || (expectedDraftId !== undefined && match[1] !== expectedDraftId)) throw invalid();
  const params = url.searchParams;
  // Gmail's session parameters: upload_id always, session_crd too since late 2026. Anything else is refused.
  const once = k => params.getAll(k).length === 1 && params.get(k) !== '';
  if ([...params.keys()].some(k => !['upload_id', 'uploadType', 'session_crd'].includes(k)) || !once('upload_id') ||
      (params.has('session_crd') && !once('session_crd')) ||
      (params.has('uploadType') && (params.getAll('uploadType').length !== 1 || params.get('uploadType') !== 'resumable'))) throw invalid();
  return url.href;
}

export async function uploadAttachments(uploadUrl, message, files) {
  const target = validateUploadUrl(uploadUrl);
  if (!files?.length) throw new Error('Select at least one attachment.');
  const body = await buildMime(message, files);
  let response;
  try {
    response = await fetch(target, { method: 'PUT', headers: { 'Content-Type': 'message/rfc822' }, body,
      credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' });
  } catch {
    throw new Error('Gmail did not confirm the upload. Check the existing draft before trying again.');
  }
  if (!response.ok) throw new Error(`Gmail did not confirm the attachment upload (HTTP ${response.status}).`);
  const result = await response.json().catch(() => null);
  const draftId = new URL(target).pathname.split('/').at(-1);
  if (result?.id !== draftId || !isGmailId(result?.message?.id)) throw new Error('Gmail did not return the expected updated draft and message IDs.');
  return { messageId: result.message.id };
}
