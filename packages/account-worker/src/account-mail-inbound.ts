// Inbound email handler (`email(message, env)`), immediate archive GC (`retireWorkspaceMailbox`),
// and deployment mail transport config (`readMailConfig`) — kept free of heavy RPC contract imports
// so inbound email invocations stay fast and lightweight.
import {
  bareEmailAddress, MAX_RAW_MAIL_BYTES, parseAuthenticationResults, type MailConfigView, type PlatformMailReplySchema,
} from '@gitspace/protocol/mail-contract';
import { z } from 'zod';
import { accountObject, compactObjectName } from './account-objects.js';
import { accountHost } from './host.js';
import { notifyBrowsers } from './live-notices.js';
import { parseMimeEmail } from './mail-mime.js';
import { acrossRelease } from './release-worker.js';

export type InboundEmailMessage = {
  readonly from: string;
  readonly to: string;
  readonly headers: Headers;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  setReject(reason: string): void;
  forward(rcptTo: string): Promise<void>;
  reply(message: unknown): Promise<never>;
};

export function workspaceMailboxName(accountId: string, projectId: string, workspaceId: string): string {
  return compactObjectName(`${accountId}:${projectId}:${workspaceId}`, `mb.${accountId}.${projectId}.${workspaceId}`);
}

/** The domains workspaces receive mail at, as `INBOUND_MAIL_DOMAIN` lists them with commas between. An address is made on
 * the first unless another is asked for. None where the install receives no mail. */
export function inboundDomainsOf(env: Env): string[] {
  return [...new Set((env.INBOUND_MAIL_DOMAIN ?? '').split(',').map((domain) => domain.trim().toLowerCase()).filter(Boolean))];
}

/** The team's name as its addresses end before the `@` (`<workspace>.<team>@…`), for an account on GitSpace's platform:
 * its teams share one mail domain, and the platform hands each message to the team named there. Null where the install
 * has a mail domain of its own. */
export function mailTeamOf(env: Env): string | null {
  return accountHost(env).inbound ? env.TENANT_ID : null;
}

export function emailSenderOf(env: Env): { send(message: Record<string, unknown>): Promise<{ messageId: string }> } | null {
  const binding = (env as unknown as Record<string, unknown>).EMAIL as
    | { send?(message: Record<string, unknown>): Promise<{ messageId: string }> }
    | undefined;
  return binding && typeof binding.send === 'function'
    ? (binding as { send(message: Record<string, unknown>): Promise<{ messageId: string }> })
    : null;
}

export function readMailConfig(env: Env): MailConfigView {
  const inboundDomains = inboundDomainsOf(env), domain = inboundDomains[0] ?? null;
  const rawEnv = env as unknown as Record<string, unknown>;
  const hasBridge = typeof rawEnv.INBOUND_MAIL_BRIDGE_SECRET === 'string' && rawEnv.INBOUND_MAIL_BRIDGE_SECRET.length > 0;
  const hasResend = typeof rawEnv.RESEND_WEBHOOK_SECRET === 'string' && rawEnv.RESEND_WEBHOOK_SECRET.length > 0;
  const outboundEnabled = emailSenderOf(env) !== null;
  return {
    inboundDomain: domain,
    inboundDomains,
    inboundEnabled: domain !== null,
    outboundEnabled,
    inboundAdapter: hasBridge ? 'AWS SES / Cloudflare bridge' : hasResend ? 'Resend webhook' : (domain ? 'Configured' : null),
    outboundProvider: outboundEnabled ? 'send_email' : null,
  };
}

/** Tells open tabs that a workspace's mailbox changed. */
export async function mailChanged(env: Env, projectId: string, workspaceId: string): Promise<void> {
  await notifyBrowsers(env, [{ project: projectId, workspace: workspaceId, resource: 'mail', version: Date.now() }]);
}

/** Ends an archived or deleted workspace's mailbox: its addresses close, then its mail and files are deleted. Throws when
 * either fails, for its caller to try again; done twice, it changes nothing. An install without a mail domain has no
 * mailbox to end, so its archives start no mail object. */
export async function retireWorkspaceMailbox(env: Env, projectId: string, workspaceId: string): Promise<void> {
  if (!inboundDomainsOf(env).length) return;
  await acrossRelease(() => accountObject(env.MAILBOX_REGISTRY, env.ACCOUNT_ID).closeWorkspace(projectId, workspaceId));
  await acrossRelease(() => accountObject(env.WORKSPACE_MAILBOX, workspaceMailboxName(env.ACCOUNT_ID, projectId, workspaceId)).purgeWorkspace());
}

/** A message the platform received for this team (`POST /__platform/mail?from&to&size`, its body the raw message). */
export async function platformMail(request: Request, env: Env): Promise<Response> {
  const envelope = z.object({ from: z.string(), to: z.string().min(1), size: z.coerce.number().int().nonnegative() }).safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!envelope.success || !request.body) return Response.json({ error: 'A message names its sender, recipient and size' }, { status: 400 });
  let rejected: string | null = null;
  await handleInboundEmail({ from: envelope.data.from, to: envelope.data.to, raw: request.body, rawSize: envelope.data.size, setReject: reason => { rejected = reason; } }, env);
  return Response.json({ rejected } satisfies z.infer<typeof PlatformMailReplySchema>);
}

/** Takes one message: from `email(message, env)` on an install with its own mail domain, or `platformMail`. */
export async function handleInboundEmail(
  message: Pick<InboundEmailMessage, 'from' | 'to' | 'raw' | 'rawSize' | 'setReject'>,
  env: Env,
): Promise<void> {
  if (!inboundDomainsOf(env).length) {
    message.setReject('This GitSpace receives no mail');
    return;
  }
  if (message.rawSize > MAX_RAW_MAIL_BYTES) {
    message.setReject(`Message exceeds ${MAX_RAW_MAIL_BYTES} byte limit`);
    return;
  }

  const rawBytes = new Uint8Array(await new Response(message.raw).arrayBuffer());
  const parsed = parseMimeEmail(rawBytes, { from: message.from, to: message.to });
  const authHeader = parsed.authenticationResults;
  const auth = parseAuthenticationResults(authHeader, parsed.fromEmail || message.from);

  const registry = accountObject(env.MAILBOX_REGISTRY, env.ACCOUNT_ID);
  const resolution = await acrossRelease(async () => await registry.resolveInbound({
    to: message.to,
    from: parsed.fromEmail || message.from,
    authenticated: auth.authenticated,
    authSummary: auth.summary,
  }));

  if (resolution.status === 'unknown') {
    message.setReject('Unknown recipient');
    return;
  }
  if (resolution.status === 'closed') {
    message.setReject('Mailbox is closed');
    return;
  }

  const { projectId, workspaceId, id: addressId } = resolution.address;
  const mailbox = accountObject(env.WORKSPACE_MAILBOX, workspaceMailboxName(env.ACCOUNT_ID, projectId, workspaceId));

  if (resolution.status === 'blocked') {
    await acrossRelease(() => mailbox.recordBlocked({
      addressId,
      from: parsed.fromEmail || bareEmailAddress(message.from),
      to: bareEmailAddress(message.to),
      authSummary: auth.summary,
      reason: resolution.reason,
    }));
    await mailChanged(env, projectId, workspaceId);
    message.setReject(resolution.reason);
    return;
  }

  const msgId = `msg_${crypto.randomUUID().slice(0, 12)}`;
  let rawR2Key: string | null = null;
  if (env.BLOBS) {
    rawR2Key = `mail/${workspaceId}/${msgId}/raw.eml`;
    await env.BLOBS.put(rawR2Key, rawBytes, { httpMetadata: { contentType: 'message/rfc822' } });
  }

  const attachments: Array<{
    id: string;
    filename: string;
    mimeType: string;
    size: number;
    contentId: string | null;
    savedDriveUrl: string | null;
    r2Key: string;
  }> = [];
  for (let i = 0; i < parsed.attachments.length; i++) {
    const att = parsed.attachments[i]!;
    const attId = `att_${i + 1}`;
    const r2Key = `mail/${workspaceId}/${msgId}/att-${i + 1}`;
    if (env.BLOBS) {
      await env.BLOBS.put(r2Key, att.bytes, { httpMetadata: { contentType: att.mimeType } });
    }
    attachments.push({
      id: attId,
      filename: att.filename,
      mimeType: att.mimeType,
      size: att.bytes.byteLength,
      contentId: att.contentId,
      savedDriveUrl: null,
      r2Key,
    });
  }

  await acrossRelease(() => mailbox.storeMessage({
    id: msgId,
    providerMessageId: parsed.messageId,
    folder: 'inbox',
    addressId,
    tag: resolution.tag,
    from: parsed.fromEmail || bareEmailAddress(message.from),
    fromName: parsed.fromName,
    to: bareEmailAddress(message.to),
    cc: parsed.cc,
    subject: parsed.subject,
    authSummary: auth.summary,
    authDetail: authHeader,
    text: parsed.text,
    html: parsed.html,
    headers: parsed.headers,
    rawR2Key,
    attachments,
  }));
  await mailChanged(env, projectId, workspaceId);
}
