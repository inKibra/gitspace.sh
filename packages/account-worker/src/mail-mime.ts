// Lightweight zero-dependency RFC-5322 / MIME multipart parser for inbound emails in account-worker.
// Parses folded headers, RFC-2047 encoded words, quoted-printable & base64 bodies, nested multipart/*
// parts, text/plain, text/html, and binary attachments.

export interface ParsedAttachment {
  filename: string;
  mimeType: string;
  contentId: string | null;
  bytes: Uint8Array<ArrayBuffer>;
}

export interface ParsedMimeEmail {
  headers: Record<string, string>;
  authenticationResults: string | null;
  messageId: string | null;
  fromName: string;
  fromEmail: string;
  to: string[];
  cc: string[];
  subject: string;
  text: string | null;
  html: string | null;
  attachments: ParsedAttachment[];
}

const latin1 = new TextDecoder('latin1');
const utf8 = new TextDecoder('utf-8', { fatal: false });

function decodeBytes(bytes: Uint8Array, charset: string): string {
  try {
    return new TextDecoder(charset.trim().toLowerCase(), { fatal: false }).decode(bytes);
  } catch {
    return utf8.decode(bytes);
  }
}

function decodeBase64(text: string): Uint8Array<ArrayBuffer> {
  const clean = text.replace(/\s+/gu, '');
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeQuotedPrintable(text: string): Uint8Array<ArrayBuffer> {
  const unfolded = text.replace(/=\r?\n/gu, '');
  const bytes: number[] = [];
  for (let i = 0; i < unfolded.length; i++) {
    if (unfolded[i] === '=' && i + 2 < unfolded.length && /^[0-9a-fA-F]{2}$/u.test(unfolded.slice(i + 1, i + 3))) {
      bytes.push(parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(unfolded.charCodeAt(i) & 0xff);
    }
  }
  return new Uint8Array(bytes);
}

/** Decode RFC-2047 `=?charset?B|Q?text?=` encoded words in headers. */
export function decodeHeaderWords(value: string): string {
  return value
    .replace(/\?=\s+=\?/gu, '?==?')
    .replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/gu, (_full, charset: string, enc: string, body: string) => {
      try {
        if (enc.toUpperCase() === 'B') return decodeBytes(decodeBase64(body), charset);
        const q = body.replace(/_/gu, ' ');
        return decodeBytes(decodeQuotedPrintable(q), charset);
      } catch {
        return body;
      }
    });
}

function splitHeaderAndBody(raw: string): { head: string; body: string } {
  const crlf = raw.indexOf('\r\n\r\n');
  const lf = raw.indexOf('\n\n');
  if (crlf !== -1 && (lf === -1 || crlf < lf)) {
    return { head: raw.slice(0, crlf), body: raw.slice(crlf + 4) };
  }
  if (lf !== -1) return { head: raw.slice(0, lf), body: raw.slice(lf + 2) };
  return { head: raw, body: '' };
}

function parseHeaders(head: string): { map: Record<string, string>; all: Map<string, string[]> } {
  const unfolded = head.replace(/\r?\n[ \t]+/gu, ' ');
  const map: Record<string, string> = {};
  const all = new Map<string, string[]>();
  for (const line of unfolded.split(/\r?\n/u)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const val = decodeHeaderWords(line.slice(colon + 1).trim());
    if (!(name in map)) map[name] = val;
    const list = all.get(name) ?? [];
    list.push(val);
    all.set(name, list);
  }
  return { map, all };
}

function headerParam(header: string, param: string): string | null {
  const re = new RegExp(`(?:^|;)\\s*${param}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'iu');
  const m = re.exec(header);
  return m ? (m[1] ?? m[2] ?? '').trim() : null;
}

function parseFromHeader(raw: string, fallbackEmail: string): { name: string; email: string } {
  const trimmed = raw.trim();
  const angle = /^(.*)<([^>]+)>/u.exec(trimmed);
  if (angle) {
    const email = angle[2]!.trim().toLowerCase();
    const name = angle[1]!.trim().replace(/^"|"$/gu, '').trim() || email;
    return { name, email };
  }
  const email = (trimmed || fallbackEmail).toLowerCase();
  return { name: email, email };
}

function parseAddressList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((part) => {
      const angle = /<([^>]+)>/u.exec(part);
      return (angle ? angle[1]! : part).trim().toLowerCase();
    })
    .filter((entry) => entry.includes('@'));
}

function decodePartBytes(body: string, transferEncoding: string): Uint8Array<ArrayBuffer> {
  const enc = transferEncoding.trim().toLowerCase();
  if (enc === 'base64') {
    try { return decodeBase64(body); } catch { /* fallback below */ }
  }
  if (enc === 'quoted-printable') return decodeQuotedPrintable(body);
  const out = new Uint8Array(body.length);
  for (let i = 0; i < body.length; i++) out[i] = body.charCodeAt(i) & 0xff;
  return out;
}

function walkMimePart(
  rawPart: string,
  acc: { text: string[]; html: string[]; attachments: ParsedAttachment[] },
  depth = 0,
): void {
  if (depth > 8) return;
  const { head, body } = splitHeaderAndBody(rawPart);
  const { map } = parseHeaders(head);
  const contentType = map['content-type'] ?? 'text/plain; charset=utf-8';
  const mimeType = (contentType.split(';')[0] ?? 'text/plain').trim().toLowerCase();
  const transferEncoding = map['content-transfer-encoding'] ?? '7bit';
  const disposition = map['content-disposition'] ?? '';

  if (mimeType.startsWith('multipart/')) {
    const boundary = headerParam(contentType, 'boundary');
    if (!boundary) return;
    const marker = `--${boundary}`;
    const chunks = body.split(marker);
    for (let i = 1; i < chunks.length; i++) {
      let chunk = chunks[i]!;
      if (chunk.startsWith('--')) break;
      chunk = chunk.replace(/^\r?\n/u, '').replace(/\r?\n$/u, '');
      if (chunk.length > 0) walkMimePart(chunk, acc, depth + 1);
    }
    return;
  }

  const filename =
    headerParam(disposition, 'filename') ??
    headerParam(contentType, 'name');
  const isAttachment =
    /^attachment/iu.test(disposition.trim()) ||
    (filename !== null && mimeType !== 'text/plain' && mimeType !== 'text/html');
  const contentId = map['content-id'] ? map['content-id'].replace(/^<|>$/gu, '').trim() : null;
  const bytes = decodePartBytes(body, transferEncoding);

  if (isAttachment) {
    acc.attachments.push({
      filename: decodeHeaderWords(filename ?? `attachment-${acc.attachments.length + 1}`),
      mimeType,
      contentId,
      bytes,
    });
    return;
  }

  const charset = headerParam(contentType, 'charset') ?? 'utf-8';
  if (mimeType === 'text/plain') {
    acc.text.push(decodeBytes(bytes, charset));
  } else if (mimeType === 'text/html') {
    acc.html.push(decodeBytes(bytes, charset));
  } else if (bytes.byteLength > 0) {
    acc.attachments.push({
      filename: decodeHeaderWords(filename ?? `part-${acc.attachments.length + 1}`),
      mimeType,
      contentId,
      bytes,
    });
  }
}

export function parseMimeEmail(
  rawBytes: Uint8Array,
  envelope: { from?: string; to?: string } = {},
): ParsedMimeEmail {
  const raw = latin1.decode(rawBytes);
  const { head } = splitHeaderAndBody(raw);
  const { map, all } = parseHeaders(head);
  // The first line is the receiving server's; the ones below came with the message.
  const authResults = all.get('authentication-results')?.[0] ?? null;
  const from = parseFromHeader(map.from ?? '', envelope.from ?? '');
  const to = parseAddressList(map.to);
  if (to.length === 0 && envelope.to) to.push(envelope.to.toLowerCase());
  const cc = parseAddressList(map.cc);
  const acc = { text: [] as string[], html: [] as string[], attachments: [] as ParsedAttachment[] };
  walkMimePart(raw, acc, 0);

  return {
    headers: map,
    authenticationResults: authResults,
    messageId: map['message-id'] ? map['message-id'].trim() : null,
    fromName: from.name,
    fromEmail: from.email,
    to,
    cc,
    subject: map.subject ?? '(no subject)',
    text: acc.text.length ? acc.text.join('\n\n') : null,
    html: acc.html.length ? acc.html.join('\n') : null,
    attachments: acc.attachments,
  };
}
