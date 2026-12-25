// Inbound email handler (`email(message, env)`), immediate archive GC (`retireWorkspaceMailbox`),
// and deployment mail transport config (`readMailConfig`) — kept free of heavy RPC contract imports
// so inbound email invocations stay fast and lightweight.
import {
  bareEmailAddress, MAX_RAW_MAIL_BYTES, parseAuthenticationResults, type MailConfigView,
} from '@gitspace/protocol/mail-contract';
import { accountObject, compactObjectName } from './account-objects.js';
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

export function inboundDomainOf(env: Env): string | null {
  const d = (env as unknown as Record<string, unknown>).INBOUND_MAIL_DOMAIN;
  return typeof d === 'string' && d.trim() ? d.trim().toLowerCase() : null;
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
  const domain = inboundDomainOf(env);
  const rawEnv = env as unknown as Record<string, unknown>;
  const hasBridge = typeof rawEnv.INBOUND_MAIL_BRIDGE_SECRET === 'string' && rawEnv.INBOUND_MAIL_BRIDGE_SECRET.length > 0;
  const hasResend = typeof rawEnv.RESEND_WEBHOOK_SECRET === 'string' && rawEnv.RESEND_WEBHOOK_SECRET.length > 0;
  const outboundEnabled = emailSenderOf(env) !== null;
  return {
    inboundDomain: domain,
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

/** Immediate archive/delete teardown: close all active workspace addresses and purge DO SQLite + R2 blobs. An install
 * without a mail domain has no mailbox to end, so its archives start no mail object. */
export async function retireWorkspaceMailbox(env: Env, projectId: string, workspaceId: string): Promise<void> {
  if (!inboundDomainOf(env)) return;
  try {
    await accountObject(env.MAILBOX_REGISTRY, env.ACCOUNT_ID).closeWorkspace(projectId, workspaceId);
  } catch (error) {
    console.warn('[mail-gc] closeWorkspace failed:', error instanceof Error ? error.message : String(error));
  }
  try {
    const mb = accountObject(env.WORKSPACE_MAILBOX, workspaceMailboxName(env.ACCOUNT_ID, projectId, workspaceId));
    await mb.purgeWorkspace();
  } catch (error) {
    console.warn('[mail-gc] purgeWorkspace failed:', error instanceof Error ? error.message : String(error));
  }
}

/** Cloudflare / Cell `email(message, env)` handler for account-worker. */
export async function handleInboundEmail(
  message: InboundEmailMessage,
  env: Env,
): Promise<void> {
  if (!inboundDomainOf(env)) {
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
