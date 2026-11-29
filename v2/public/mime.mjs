// Shared by Node draft creation and browser replacement: neither path loses body parts.
const CRLF = '\r\n';
const MAX_FILE_BYTES = 18 * 1024 * 1024; // total across the selection
const MAX_BODY_BYTES = 1024 * 1024;      // separate budget for the two bodies + banner
const MAX_FILES = 15;
const utf8 = new TextEncoder();
const unsafeHeader = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
const localPart = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i;
const domainLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function email(value) {
  const invalid = () => new TypeError('Use a single, valid email address.');
  if (typeof value !== 'string' || value.length > 254 || unsafeHeader.test(value)) throw invalid();
  const [local, domain, extra] = value.split('@');
  const labels = domain?.split('.');
  if (extra !== undefined || local.length > 64 || !localPart.test(local) || !labels || labels.length < 2 || !labels.every(s => domainLabel.test(s))) throw invalid();
  return value;
}

function header(value, max, field) {
  if (typeof value !== 'string' || !value || value.length > max || unsafeHeader.test(value) || !value.isWellFormed()) {
    throw new TypeError(`Invalid ${field}.`);
  }
  return value;
}

function base64(bytes) {
  // Callers pass bounded slices: never spread a user-sized file onto the stack.
  return btoa(String.fromCharCode(...bytes));
}

function subjectHeader(value) {
  header(value, 4096, 'email subject');
  if (/^[\x20-\x7e]{1,68}$/.test(value) && !value.includes('=?')) return value;
  // RFC 2047: fold *between* encoded words, never in a UTF-8 character.
  const words = [];
  let chunk = [];
  for (const char of value) {
    const bytes = utf8.encode(char);
    if (chunk.length + bytes.length > 42) { words.push(`=?UTF-8?B?${base64(chunk)}?=`); chunk = []; }
    chunk.push(...bytes);
  }
  words.push(`=?UTF-8?B?${base64(chunk)}?=`);
  return words.join(CRLF + ' ');
}

function checkBodySize(size, remaining) {
  if (size > remaining) throw new RangeError('The email bodies and banner must total 1 MiB or less.');
}

function bodyBytes(text, remaining) {
  if (typeof text !== 'string') throw new TypeError('A text and an HTML email body are required.');
  checkBodySize(text.length, remaining);
  const bytes = utf8.encode(text);
  checkBodySize(bytes.length, remaining);
  // MIME text uses CRLF, including *inside* the transfer encoding. Count first
  // so newline-heavy input cannot allocate an unbounded replacement string.
  let extra = 0;
  for (let i = 0; i < bytes.length; i++) {
    if ((bytes[i] === 10 && bytes[i - 1] !== 13) || (bytes[i] === 13 && bytes[i + 1] !== 10)) extra++;
  }
  if (!extra) return bytes;
  checkBodySize(bytes.length + extra, remaining);
  const canonical = new Uint8Array(bytes.length + extra);
  for (let i = 0, j = 0; i < bytes.length; i++) {
    if (bytes[i] === 10 && bytes[i - 1] !== 13) canonical[j++] = 13;
    canonical[j++] = bytes[i];
    if (bytes[i] === 13 && bytes[i + 1] !== 10) canonical[j++] = 10;
  }
  return canonical;
}

function leaf(type, bytes, extraHeaders = []) {
  const chunks = [[`Content-Type: ${type}`, 'Content-Transfer-Encoding: base64', ...extraHeaders, '', ''].join(CRLF)];
  const block = 57 * 256; // exact multiple of 76 base64 characters per wire line
  for (let i = 0; i < bytes.length; i += block) {
    if (i) chunks.push(CRLF);
    chunks.push(base64(bytes.subarray(i, i + block)).match(/.{1,76}/g).join(CRLF));
  }
  return new Blob(chunks);
}

function multipart(type, parts) {
  const boundary = '=_v2_' + crypto.randomUUID();
  const rootType = type === 'related' ? '; type="text/html"' : '';
  const chunks = [`Content-Type: multipart/${type}${rootType};${CRLF} boundary="${boundary}"${CRLF}${CRLF}`];
  for (const part of parts) chunks.push(`--${boundary}${CRLF}`, part, CRLF);
  chunks.push(`--${boundary}--`);
  return new Blob(chunks);
}

function filePartInfo(file) {
  const name = header(file?.name, 255, 'attachment filename');
  if (utf8.encode(name).length > 255 || /[/\\]/.test(name) || name === '.' || name === '..') throw new TypeError('Invalid attachment filename.');
  if (typeof file.arrayBuffer !== 'function') throw new TypeError('Select files from your device.');
  // RFC 2231 is a MIME parameter encoding (RFC 2047 encoded words are not).
  const parameter = /^[\x20-\x7e]+$/.test(name)
    ? `filename="${name.replaceAll('"', '\\"')}"`
    : `filename*=UTF-8''${encodeURIComponent(name).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`;
  const rawType = file.type || '';
  if (typeof rawType !== 'string' || rawType.length > 255 || unsafeHeader.test(rawType)) throw new TypeError('Invalid attachment media type.');
  // Files remain opaque leaves; never accept parameters, nested message or multipart headers from a file.
  const type = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(rawType) && !/^(multipart|message)\//i.test(rawType)
    ? rawType : 'application/octet-stream';
  return { file, size: file.size, type, disposition: `Content-Disposition: attachment;${CRLF} ${parameter}` };
}

export async function buildMime({owner, recipients, subject, text, html, bannerBytes}, files = []) {
  const from = email(owner);
  if (!Array.isArray(recipients) || !recipients.length || recipients.length > 499) throw new RangeError('Choose 1–499 BCC recipients.');
  const bcc = Array.from(recipients, email).join(',' + CRLF + ' ');
  const headers = [`Date: ${new Date().toUTCString().replace('GMT', '+0000')}`, `From: ${from}`, `To: ${from}`,
    `Bcc: ${bcc}`, `Subject: ${subjectHeader(subject)}`, 'MIME-Version: 1.0'];

  if (!files || !Number.isSafeInteger(files.length) || files.length < 0 || files.length > MAX_FILES) throw new RangeError('Choose at most 15 files.');
  // An embedded banner is optional: drafts now link it from a public address, because Gmail turns embedded
  // images into links to the sender's own mailbox, which recipients cannot open.
  const banner = bannerBytes == null ? null : bannerBytes instanceof ArrayBuffer ? new Uint8Array(bannerBytes) : bannerBytes;
  if (banner && (!(banner instanceof Uint8Array) || !banner.length)) throw new TypeError('The email needs banner image bytes.');
  const bannerSize = banner ? banner.length : 0;
  checkBodySize(bannerSize, MAX_BODY_BYTES);
  const plain = bodyBytes(text, MAX_BODY_BYTES - bannerSize);
  const rich = bodyBytes(html, MAX_BODY_BYTES - bannerSize - plain.length);
  // Snapshot FileList/array without modifying the selection, and check *all* sizes before reading files.
  const attachments = [];
  let fileBudget = MAX_FILE_BYTES;
  for (let i = 0; i < files.length; i++) {
    const info = filePartInfo(files[i]);
    if (!Number.isSafeInteger(info.size) || info.size < 0 || info.size > fileBudget) throw new RangeError('Selected files must total 18 MiB or less.');
    fileBudget -= info.size;
    attachments.push(info);
  }
  const htmlPart = leaf('text/html; charset=UTF-8', rich);
  const body = banner ? multipart('related', [htmlPart, leaf('image/jpeg', banner,
    ['Content-ID: <banner>', 'Content-Disposition: inline; filename="banner.jpg"'])]) : htmlPart;
  const alternative = multipart('alternative', [leaf('text/plain; charset=UTF-8', plain), body]);
  let entity = alternative;
  if (attachments.length) {
    const parts = [alternative];
    for (const { file, size, type, disposition } of attachments) {
      const buffer = await file.arrayBuffer();
      if (!(buffer instanceof ArrayBuffer) || buffer.byteLength !== size) throw new Error('An attachment changed. Please select it again.');
      parts.push(leaf(type, new Uint8Array(buffer), [disposition]));
    }
    entity = multipart('mixed', parts);
  }
  return new Blob([headers.join(CRLF), CRLF, entity, CRLF], { type: 'message/rfc822' });
}
