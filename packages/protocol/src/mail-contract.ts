import { defineErrors, type InputOf } from 'result-rpc';
import { z } from 'zod';
import { wire } from './json-wire.js';

// Workspace Mailboxes & Contacts (default-deny inbound & outbound mail allowlist).
// Purely tenant-agnostic: inbound domain and transport (AWS SES / Resend / Cloudflare bridge) come from deployment config.

export const MAIL_DIRECTIONS = ['receive', 'send', 'both'] as const;
export type MailDirection = (typeof MAIL_DIRECTIONS)[number];
export const MAIL_SCOPES = ['account', 'project'] as const;
export type MailScope = (typeof MAIL_SCOPES)[number];
export const MAIL_FOLDERS = ['inbox', 'sent'] as const;
export type MailFolder = (typeof MAIL_FOLDERS)[number];

export const MAX_ADDRESSES_PER_WORKSPACE = 20;
export const MAX_MESSAGES_PER_WORKSPACE = 500;
export const MAX_BLOCKED_PER_WORKSPACE = 100;
export const MAX_SEND_PER_HOUR = 30;
export const MAX_RAW_MAIL_BYTES = 10 * 1024 * 1024;
export const MAX_INLINE_BODY_CHARS = 256 * 1024;
/** What an account answers the platform that hands it a message: why it refused it, null for one it took. */
export const PlatformMailReplySchema = z.object({ rejected: z.string().nullable() });

const CONTACT_PATTERN = /^(?:\*@(?:(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)|[^\s@<>(),;:"\\]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)$/iu;

/** True when `raw` is a valid exact email (`user@example.com`), domain wildcard (`*@example.com`), or subdomain wildcard (`*@*.example.com`). */
export function isValidContactPattern(raw: string): boolean {
  return CONTACT_PATTERN.test(raw.trim().toLowerCase());
}

/** Normalize a Contact pattern (`*@domain.tld`, `*@*.domain.tld`, or `user@domain.tld`). Throws on invalid syntax. */
export function normalizeContactPattern(raw: string): string {
  const clean = raw.trim().toLowerCase();
  if (!CONTACT_PATTERN.test(clean)) {
    throw new Error(`Invalid contact pattern "${raw}": use an exact email (user@example.com), domain wildcard (*@example.com), or subdomain wildcard (*@*.example.com)`);
  }
  return clean;
}

/** Extract bare lowercase `local@domain` from either `Name <user@host>` or `user@host`. */
export function bareEmailAddress(raw: string): string {
  const angle = /<([^>]+)>/u.exec(raw);
  return (angle ? angle[1]! : raw).trim().toLowerCase();
}

/** Split a recipient address into `{ baseLocal, tag, domain }` (supporting Gmail-style `local+tag@domain`). */
export function parseSubaddressedEmail(raw: string): { local: string; baseLocal: string; tag: string | null; domain: string } | null {
  const bare = bareEmailAddress(raw);
  const at = bare.lastIndexOf('@');
  if (at <= 0 || at === bare.length - 1) return null;
  const local = bare.slice(0, at);
  const domain = bare.slice(at + 1);
  const plus = local.indexOf('+');
  const baseLocal = plus === -1 ? local : local.slice(0, plus);
  const tag = plus === -1 ? null : (local.slice(plus + 1) || null);
  if (!baseLocal) return null;
  return { local, baseLocal, tag, domain };
}

/** Check whether `email` matches a Contact pattern (`*@domain` or exact email) for the given direction. */
export function matchesContactRule(
  email: string,
  rule: { pattern: string; direction: MailDirection },
  direction: 'receive' | 'send',
): boolean {
  if (rule.direction !== 'both' && rule.direction !== direction) return false;
  const bare = bareEmailAddress(email);
  const at = bare.lastIndexOf('@');
  if (at <= 0) return false;
  const domain = bare.slice(at + 1);
  const pattern = rule.pattern.trim().toLowerCase();
  if (pattern.startsWith('*@*.')) {
    const suffix = `.${pattern.slice(4)}`;
    return domain.endsWith(suffix) && domain.length > suffix.length;
  }
  if (pattern.startsWith('*@')) return domain === pattern.slice(2);
  return bare === pattern;
}

/** Extract a 4-8 digit verification code or verification/reset URL from plain text as a UI convenience. */
export function extractVerificationHints(text: string): { codes: string[]; links: string[] } {
  const codes = new Set<string>();
  const contextCode = /(?:code|otp|pin|passcode|verification|confirm)[^0-9]{0,24}\b(\d{4,8})\b/giu;
  for (const match of text.matchAll(contextCode)) {
    if (match[1]) codes.add(match[1]);
  }
  if (codes.size === 0) {
    const standalone = /^\s*(\d{6})\s*$/gmu;
    for (const match of text.matchAll(standalone)) {
      if (match[1]) codes.add(match[1]);
    }
  }
  const links = new Set<string>();
  for (const match of text.matchAll(/https?:\/\/[^\s<>()"']+/gu)) {
    const url = match[0].replace(/[.,;!?]+$/u, '');
    if (url.length <= 2048) links.add(url);
    if (links.size >= 8) break;
  }
  return { codes: [...codes].slice(0, 4), links: [...links] };
}

/** Said wherever mail is asked for on an install without a mail domain, where a mailbox does nothing. */
export const MAIL_NOT_SET_UP = 'Email is not set up on this GitSpace, so workspaces have no mailboxes. Whoever runs this install sets it up with a mail domain.';

/** The receiving servers whose `Authentication-Results` count: a server puts its own above every line the message came
 * with, so only the first line is read, and only from one of these. A sender can write any other.
 * `resend.com` joins them once every Cell install's runtime writes that line itself (inKibra/core#1678), or a marker no sender can write names the adapter. */
const RECEIVING_SERVERS: readonly string[] = ['mx.cloudflare.net', 'amazonses.com'];

/**
 * Reads the first RFC 8601 `Authentication-Results` line of a message from `from`: `authenticated` when it proves the
 * From address. DMARC does; DKIM does for a signature of the From address's domain, and SPF for an envelope sender of
 * it. A pass for another domain proves only that domain, which anyone has.
 */
export function parseAuthenticationResults(headerValue: string | null, from: string): { authenticated: boolean; summary: string } {
  const domain = bareEmailAddress(from).split('@').at(-1) ?? '';
  // Comments and quoted strings can hold what the sender wrote.
  const segments = (headerValue ?? '').toLowerCase().replace(/"[^"]*"/gu, '').replace(/\([^()]*\)/gu, '').split(';').map((part) => part.trim());
  const server = segments[0]?.split(/\s/u)[0] ?? '';
  if (!RECEIVING_SERVERS.includes(server) || !domain) return { authenticated: false, summary: 'Unverified' };
  // A server may write a result's properties as segments of their own.
  const results: { method: string; result: string; properties: string }[] = [];
  for (const segment of segments.slice(1)) {
    const start = /^(spf|dkim|dmarc)\s*=\s*([a-z]+)(.*)$/su.exec(segment);
    if (start) results.push({ method: start[1]!, result: start[2]!, properties: start[3]! });
    else if (results.length) results.at(-1)!.properties += ` ${segment}`;
  }
  const names: Readonly<Record<string, RegExp>> = { spf: /(?:smtp\.mailfrom|envelope-from)=(\S+)/u, dkim: /header\.(?:d|i)=(\S+)/u, dmarc: /header\.from=(\S+)/u };
  const proves = ({ method, result, properties }: (typeof results)[number]): boolean => {
    const named = names[method]!.exec(properties)?.[1]?.split('@').at(-1);
    if (result !== 'pass' || (named === undefined && method !== 'dmarc')) return false;
    return named === undefined || named === domain || domain.endsWith(`.${named}`) || named.endsWith(`.${domain}`);
  };
  const proving = [...new Set(results.filter(proves).map(({ method }) => method.toUpperCase()))];
  if (proving.length) return { authenticated: true, summary: `${proving.join(' + ')} pass` };
  return { authenticated: false, summary: results.map(({ method, result }) => `${method.toUpperCase()} ${result}${result === 'pass' ? ' for another domain' : ''}`).join(' · ') || 'Unverified' };
}

// ---- Wire codecs & RPC contracts -------------------------------------------------------------------------------

export const MailContactRuleCodec = wire.object({
  id: wire.string,
  scope: wire.enum(MAIL_SCOPES),
  projectId: wire.nullable(wire.string),
  pattern: wire.string,
  label: wire.string,
  direction: wire.enum(MAIL_DIRECTIONS),
  requireAuth: wire.boolean,
  createdAt: wire.string,
  createdBy: wire.nullable(wire.string),
});
export type MailContactRule = InputOf<typeof MailContactRuleCodec>;

export const MailAddressCodec = wire.object({
  id: wire.string,
  projectId: wire.string,
  workspaceId: wire.string,
  localPart: wire.string,
  address: wire.string,
  label: wire.string,
  state: wire.enum(['active', 'closed'] as const),
  createdAt: wire.string,
  closedAt: wire.nullable(wire.string),
});
export type MailAddress = InputOf<typeof MailAddressCodec>;

export const MailAttachmentCodec = wire.object({
  id: wire.string,
  filename: wire.string,
  mimeType: wire.string,
  size: wire.number,
  contentId: wire.nullable(wire.string),
  savedDriveUrl: wire.nullable(wire.string),
});
export type MailAttachment = InputOf<typeof MailAttachmentCodec>;

export const MailMessageSummaryCodec = wire.object({
  id: wire.string,
  folder: wire.enum(MAIL_FOLDERS),
  addressId: wire.string,
  tag: wire.nullable(wire.string),
  from: wire.string,
  fromName: wire.string,
  to: wire.string,
  subject: wire.string,
  snippet: wire.string,
  authSummary: wire.string,
  receivedAt: wire.string,
  unread: wire.boolean,
  attachments: wire.array(MailAttachmentCodec),
});
export type MailMessageSummary = InputOf<typeof MailMessageSummaryCodec>;

export const MailMessageDetailCodec = wire.object({
  id: wire.string,
  folder: wire.enum(MAIL_FOLDERS),
  addressId: wire.string,
  tag: wire.nullable(wire.string),
  from: wire.string,
  fromName: wire.string,
  to: wire.string,
  cc: wire.array(wire.string),
  subject: wire.string,
  authSummary: wire.string,
  authDetail: wire.nullable(wire.string),
  receivedAt: wire.string,
  unread: wire.boolean,
  text: wire.nullable(wire.string),
  html: wire.nullable(wire.string),
  raw: wire.nullable(wire.string),
  headers: wire.record(wire.string),
  extractedCodes: wire.array(wire.string),
  extractedLinks: wire.array(wire.string),
  attachments: wire.array(MailAttachmentCodec),
});
export type MailMessageDetail = InputOf<typeof MailMessageDetailCodec>;

export const MailBlockedEntryCodec = wire.object({
  id: wire.string,
  addressId: wire.nullable(wire.string),
  from: wire.string,
  to: wire.string,
  authSummary: wire.string,
  reason: wire.string,
  receivedAt: wire.string,
});
export type MailBlockedEntry = InputOf<typeof MailBlockedEntryCodec>;

export const MailConfigViewCodec = wire.object({
  /** The first of `inboundDomains`: where an address is made unless another is asked for. */
  inboundDomain: wire.nullable(wire.string),
  inboundDomains: wire.array(wire.string),
  inboundEnabled: wire.boolean,
  outboundEnabled: wire.boolean,
  inboundAdapter: wire.nullable(wire.string),
  outboundProvider: wire.nullable(wire.string),
});
export type MailConfigView = InputOf<typeof MailConfigViewCodec>;

export const mailRpcErrors = defineErrors('gitspace-mail', {
  MailUnavailable: { data: wire.object({ message: wire.string }), httpStatus: 503, retry: 'never' },
  MailForbidden: { data: wire.object({ message: wire.string }), httpStatus: 403, retry: 'never' },
  MailInvalidInput: { data: wire.object({ message: wire.string }), httpStatus: 400, retry: 'never' },
  MailNotFound: { data: wire.object({ message: wire.string }), httpStatus: 404, retry: 'never' },
  MailRecipientBlocked: { data: wire.object({ message: wire.string, blocked: wire.array(wire.string) }), httpStatus: 403, retry: 'never' },
  MailRateLimited: { data: wire.object({ message: wire.string }), httpStatus: 429, retry: 'transient' },
});

/** Zod schema for `space_mail` cloud agent tool arguments. */
export const SpaceMailToolArgsSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('contacts').describe('List who this workspace may exchange mail with: the team\'s and the project\'s contacts.') }),
  z.object({ op: z.literal('addresses').describe('List this workspace\'s minted email addresses, and the mail domains new ones can be on.') }),
  z.object({
    op: z.literal('create').describe('Mint a new email address for this workspace (supports automatic +tag aliases).'),
    label: z.string().max(40).optional().describe('Optional human-readable label (e.g. "primary", "member-2").'),
    domain: z.string().max(253).optional().describe('Mail domain to mint it on: one of the `domains` the addresses op returns. Default: the first.'),
  }),
  z.object({
    op: z.literal('list').describe('List messages in this workspace mailbox.'),
    folder: z.enum(MAIL_FOLDERS).optional().describe('Mailbox folder: "inbox" (default) or "sent".'),
    address: z.string().optional().describe('Filter to messages for one workspace email address.'),
    tag: z.string().optional().describe('Filter to messages delivered to a specific +tag alias (e.g. "otp").'),
    from: z.string().optional().describe('Substring filter on sender address or display name.'),
    subject: z.string().optional().describe('Substring filter on email subject.'),
    since: z.string().optional().describe('ISO-8601 timestamp; only return messages received at or after this time.'),
    limit: z.number().int().min(1).max(100).optional().describe('Maximum number of messages to return (default 25, max 100).'),
  }),
  z.object({
    op: z.literal('wait').describe('Wait for the next matching inbound email without polling.'),
    address: z.string().optional().describe('Match messages sent to this workspace email address.'),
    tag: z.string().optional().describe('Match messages delivered to this +tag alias (e.g. "otp").'),
    from: z.string().optional().describe('Substring match on sender address.'),
    subject: z.string().optional().describe('Substring match on email subject.'),
    since: z.string().optional().describe('ISO-8601 timestamp; match messages received at or after this time.'),
    timeoutSec: z.number().min(1).max(60).optional().describe('Maximum seconds to wait (1–60, default 30).'),
  }),
  z.object({
    op: z.literal('read').describe('Read one email\'s headers, text/HTML body, extracted codes/links, and attachments (untrusted external data).'),
    id: z.string().min(1).describe('Message ID returned by list or wait.'),
    includeRaw: z.boolean().optional().describe('Include raw RFC-5322 source from storage when true.'),
  }),
  z.object({
    op: z.literal('save_attachment').describe('Save one email attachment to this workspace\'s Drive.'),
    messageId: z.string().min(1).describe('Message ID containing the attachment.'),
    attachmentId: z.string().min(1).describe('Attachment ID from the message\'s attachments list.'),
    drivePath: z.string().optional().describe('Optional relative path inside workspace Drive (default "mail/<filename>").'),
  }),
  z.object({
    op: z.literal('send').describe('Send an email from a workspace address to allowlisted Send Contacts.'),
    from: z.string().optional().describe('Workspace sender address; defaults to the first active workspace address.'),
    to: z.union([z.string().min(1), z.array(z.string().min(1)).min(1).max(20)]).describe('One or more allowlisted recipient email addresses.'),
    cc: z.array(z.string().min(1)).max(20).optional().describe('Optional allowlisted CC recipient addresses.'),
    bcc: z.array(z.string().min(1)).max(20).optional().describe('Optional allowlisted BCC recipient addresses.'),
    subject: z.string().min(1).max(300).describe('Email subject line.'),
    text: z.string().max(MAX_INLINE_BODY_CHARS).optional().describe('Plain-text body (required unless html is provided).'),
    html: z.string().max(MAX_INLINE_BODY_CHARS).optional().describe('Optional HTML body.'),
    attachments: z.array(z.object({
      driveUrl: z.string().min(1).describe('Workspace Drive URI (e.g. drive://workspace/report.pdf).'),
      filename: z.string().max(180).optional().describe('Optional attachment filename override.'),
    })).max(10).optional().describe('Optional attachments read from workspace Drive.'),
  }),
]);
export type SpaceMailToolArgs = z.infer<typeof SpaceMailToolArgsSchema>;
