import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  isValidContactPattern, matchesContactRule, parseAuthenticationResults, parseSubaddressedEmail,
} from '@gitspace/protocol/mail-contract';
import { handleInboundEmail, retireWorkspaceMailbox, workspaceMailboxName } from '../src/account-mail-inbound.js';
import { accountObject } from '../src/account-objects.js';
import { parseMimeEmail } from '../src/mail-mime.js';

function makeInbound(rawText: string, from: string, to: string) {
  let rejectReason: string | null = null;
  const bytes = new TextEncoder().encode(rawText);
  const msg = {
    from,
    to,
    headers: new Headers(),
    rawSize: bytes.byteLength,
    raw: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    setReject(reason: string) { rejectReason = reason; },
    async forward() {},
    async reply(): Promise<never> { throw new Error('unused'); },
  };
  return { msg, rejected: () => rejectReason };
}

describe('mail-contract helpers', () => {
  it('validates and matches exact, domain, and subdomain contact patterns safely', () => {
    expect(isValidContactPattern('noreply@example.com')).toBe(true);
    expect(isValidContactPattern('*@dev.example.com')).toBe(true);
    expect(isValidContactPattern('*@*.okta.com')).toBe(true);
    expect(isValidContactPattern('*@*')).toBe(false);
    expect(isValidContactPattern('*')).toBe(false);
    expect(isValidContactPattern('*@com')).toBe(false);

    const rule = (pattern: string) => ({ pattern, direction: 'both' as const });
    expect(matchesContactRule('NoReply@Example.com', rule('noreply@example.com'), 'receive')).toBe(true);
    expect(matchesContactRule('other@example.com', rule('noreply@example.com'), 'receive')).toBe(false);
    expect(matchesContactRule('auth@dev.example.com', rule('*@dev.example.com'), 'receive')).toBe(true);
    expect(matchesContactRule('auth@sub.dev.example.com', rule('*@dev.example.com'), 'receive')).toBe(false);
    expect(matchesContactRule('noreply@tenant.okta.com', rule('*@*.okta.com'), 'receive')).toBe(true);
    expect(matchesContactRule('noreply@okta.com', rule('*@*.okta.com'), 'receive')).toBe(false);
  });

  it('parses +tag aliases and Authentication-Results SPF/DKIM', () => {
    expect(parseSubaddressedEmail('Auth-e2e-7f2a+otp@inbox.example.com')).toEqual({
      local: 'auth-e2e-7f2a+otp',
      baseLocal: 'auth-e2e-7f2a',
      tag: 'otp',
      domain: 'inbox.example.com',
    });
    expect(parseSubaddressedEmail('auth-e2e-7f2a@inbox.example.com')?.tag).toBeNull();

    expect(parseAuthenticationResults('amazonses.com; spf=pass; dkim=pass; dmarc=pass').authenticated).toBe(true);
    expect(parseAuthenticationResults('amazonses.com; spf=fail; dkim=none').authenticated).toBe(false);
    expect(parseAuthenticationResults(null).authenticated).toBe(false);
  });
});

describe('parseMimeEmail', () => {
  it('parses multipart/mixed with nested multipart/alternative, RFC-2047 subject, and base64 attachment', () => {
    const raw = [
      'From: Example Auth <noreply@dev.example.com>',
      'To: auth-e2e+otp@inbox.example.com',
      'Subject: =?UTF-8?B?VmVyaWZ5IHlvdXIgYWNjb3VudA==?=',
      'Message-ID: <msg-123@dev.example.com>',
      'Authentication-Results: mx.example; spf=pass; dkim=pass',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="MIX"',
      '',
      '--MIX',
      'Content-Type: multipart/alternative; boundary="ALT"',
      '',
      '--ALT',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      'Your code is 482910=2E',
      '--ALT',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>Your code is <b>482910</b>.</p>',
      '--ALT--',
      '--MIX',
      'Content-Type: application/pdf; name="receipt.pdf"',
      'Content-Disposition: attachment; filename="receipt.pdf"',
      'Content-Transfer-Encoding: base64',
      '',
      btoa('%PDF-1.4 fake'),
      '--MIX--',
    ].join('\r\n');

    const parsed = parseMimeEmail(new TextEncoder().encode(raw));
    expect(parsed.fromEmail).toBe('noreply@dev.example.com');
    expect(parsed.fromName).toBe('Example Auth');
    expect(parsed.subject).toBe('Verify your account');
    expect(parsed.messageId).toBe('<msg-123@dev.example.com>');
    expect(parsed.text).toBe('Your code is 482910.');
    expect(parsed.html).toContain('<b>482910</b>');
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0]?.filename).toBe('receipt.pdf');
    expect(new TextDecoder().decode(parsed.attachments[0]!.bytes)).toBe('%PDF-1.4 fake');
  });
});

describe('MailboxRegistryDO + WorkspaceMailboxDO + handleInboundEmail lifecycle (real Miniflare DOs + R2)', () => {
  it('enforces default-deny contacts, SPF/DKIM, +tag delivery, instant waiter wakeup, and immediate archive GC', async () => {
    const mailEnv = { ...env, INBOUND_MAIL_DOMAIN: 'inbox.example.com' } as Env;
    const registry = accountObject(mailEnv.MAILBOX_REGISTRY, mailEnv.ACCOUNT_ID);
    const projectId = 'proj-mail-test';
    const workspaceId = 'ws-auth-e2e';
    const mb = accountObject(mailEnv.WORKSPACE_MAILBOX, workspaceMailboxName(mailEnv.ACCOUNT_ID, projectId, workspaceId));

    // 1. Mint primary + member-2 addresses
    const primary = await registry.createAddress({
      projectId,
      workspaceId,
      domain: 'inbox.example.com',
      label: 'primary',
    });
    const member2 = await registry.createAddress({
      projectId,
      workspaceId,
      domain: 'inbox.example.com',
      label: 'member-2',
    });
    expect(primary.address).toMatch(/@inbox\.example\.com$/);
    expect(member2.address).not.toBe(primary.address);

    // 2. Default-deny: unlisted sender is rejected and body is NOT stored (metadata-only blocked log)
    const blockedRaw = [
      'From: promo@marketing.example',
      `To: ${primary.address}`,
      'Subject: Buy now',
      'Authentication-Results: mx; spf=pass; dkim=pass',
      '',
      'SECRET UNTRUSTED BODY',
    ].join('\r\n');
    const blockedCall = makeInbound(blockedRaw, 'promo@marketing.example', primary.address);
    await handleInboundEmail(blockedCall.msg, mailEnv);
    expect(blockedCall.rejected()).toContain('not in Account or Project Contacts');

    expect(await mb.listMessages({ folder: 'inbox' })).toHaveLength(0);
    const blockedList = await mb.listBlocked();
    expect(blockedList).toHaveLength(1);
    expect(blockedList[0]!.from).toBe('promo@marketing.example');

    // 3. Add Project Contact with requireAuth: true
    await registry.upsertContact({
      scope: 'project',
      projectId,
      pattern: '*@dev.example.com',
      label: 'Dev Auth',
      direction: 'both',
      requireAuth: true,
      createdBy: 'u-admin',
    });

    // 4. Spoofed sender matching pattern but failing SPF/DKIM is rejected
    const spoofRaw = [
      'From: noreply@dev.example.com',
      `To: ${primary.address}`,
      'Subject: Spoofed OTP',
      'Authentication-Results: mx; spf=fail; dkim=none',
      '',
      '000000',
    ].join('\r\n');
    const spoofCall = makeInbound(spoofRaw, 'noreply@dev.example.com', primary.address);
    await handleInboundEmail(spoofCall.msg, mailEnv);
    expect(spoofCall.rejected()).toContain('SPF/DKIM');
    expect(await mb.listMessages({ folder: 'inbox' })).toHaveLength(0);

    // 5. Start a waiter on tag="otp", then deliver an authenticated +otp message -> wakes instantly
    const taggedTo = `${primary.localPart}+otp@inbox.example.com`;
    const waitPromise = mb.waitForMessage({ tag: 'otp' }, 5000);
    const goodRaw = [
      'From: Auth Service <noreply@dev.example.com>',
      `To: ${taggedTo}`,
      'Subject: Verify your account',
      'Message-ID: <otp-1@dev.example.com>',
      'Authentication-Results: amazonses.com; spf=pass; dkim=pass',
      '',
      'Your verification code is 482910.',
    ].join('\r\n');
    const goodCall = makeInbound(goodRaw, 'noreply@dev.example.com', taggedTo);
    await handleInboundEmail(goodCall.msg, mailEnv);
    expect(goodCall.rejected()).toBeNull();

    const waited = await waitPromise;
    expect(waited.matched?.subject).toBe('Verify your account');
    expect(waited.matched?.tag).toBe('otp');

    const detail = await mb.readMessage(waited.matched!.id, true);
    expect(detail?.extractedCodes).toContain('482910');
    expect(detail?.raw).toContain('482910');

    // 6. Outbound allowlist check: allowlisted passes, unlisted blocked
    const okOut = await registry.checkOutbound({
      projectId,
      workspaceId,
      recipients: ['qa@dev.example.com'],
    });
    expect(okOut.ok).toBe(true);
    const badOut = await registry.checkOutbound({
      projectId,
      workspaceId,
      recipients: ['random@outside.test'],
    });
    expect(badOut.ok).toBe(false);

    // 7. Immediate archive GC: closes addresses, purges DO SQLite rows & R2 blobs
    await retireWorkspaceMailbox(mailEnv, projectId, workspaceId);
    expect(await mb.listMessages({ folder: 'inbox' })).toHaveLength(0);
    expect(await mb.listBlocked()).toHaveLength(0);

    // 8. Inbound to closed address after archive is rejected immediately
    const afterArchive = makeInbound(goodRaw, 'noreply@dev.example.com', primary.address);
    await handleInboundEmail(afterArchive.msg, mailEnv);
    expect(afterArchive.rejected()).toBe('Mailbox is closed');
  });
});
