import { env, runDurableObjectAlarm, runInDurableObject, SELF } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isValidContactPattern, MAIL_NOT_SET_UP, matchesContactRule, parseAuthenticationResults, parseSubaddressedEmail,
} from '@gitspace/protocol/mail-contract';
import { handleInboundEmail, retireWorkspaceMailbox, workspaceMailboxName } from '../src/account-mail-inbound.js';
import { executeSpaceMailTool } from '../src/account-mail-rpc.js';
import { accountObject } from '../src/account-objects.js';
import { parseMimeEmail } from '../src/mail-mime.js';
import { MailboxRegistryDO } from '../src/mailbox-registry.js';
import { client, project, rpc } from './assistant-fixtures.js';
import { index, workspaces } from './board-fixtures.js';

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

  });

  it('takes a sender as proven only from the receiving server, and only for the From address’s own domain', () => {
    const proven = (header: string | null, from = 'noreply@dev.example.com') => parseAuthenticationResults(header, from).authenticated;
    expect(proven('mx.cloudflare.net; dmarc=pass header.from=dev.example.com policy.dmarc=none')).toBe(true);
    expect(proven('mx.cloudflare.net; dkim=pass header.d=example.com header.s=s1 header.b=abc')).toBe(true);
    expect(proven('amazonses.com; spf=pass (spfCheck: ok) client-ip=192.0.2.1; envelope-from=x@dev.example.com; helo=mail')).toBe(true);
    // Anyone passes for a domain of their own, or writes a header of their own.
    expect(parseAuthenticationResults('mx.cloudflare.net; dkim=pass header.d=attacker.example; spf=pass smtp.mailfrom=attacker.example', 'noreply@dev.example.com'))
      .toEqual({ authenticated: false, summary: 'DKIM pass for another domain · SPF pass for another domain' });
    expect(proven('mail.attacker.example; dmarc=pass header.from=dev.example.com')).toBe(false);
    expect(proven('mx.cloudflare.net; spf=pass smtp.mailfrom="a; dkim=pass header.d=dev.example.com"@attacker.example')).toBe(false);
    expect(proven('mx.cloudflare.net; dkim=pass header.d=notexample.com', 'noreply@example.com')).toBe(false);
    expect(proven('mx.cloudflare.net; spf=fail smtp.mailfrom=dev.example.com; dkim=none')).toBe(false);
    expect(proven(null)).toBe(false);
    expect(proven('resend.com; dmarc=pass header.from=dev.example.com')).toBe(false);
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
      'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=marketing.example',
      '',
      'SECRET UNTRUSTED BODY',
    ].join('\r\n');
    const blockedCall = makeInbound(blockedRaw, 'promo@marketing.example', primary.address);
    await handleInboundEmail(blockedCall.msg, mailEnv);
    expect(blockedCall.rejected()).toContain('not in the team’s or the project’s contacts');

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
      'Authentication-Results: mx.cloudflare.net; spf=fail smtp.mailfrom=dev.example.com; dkim=pass header.d=attacker.example',
      'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=dev.example.com; dmarc=pass header.from=dev.example.com',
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
      'Authentication-Results: amazonses.com; spf=pass (spfCheck: domain of mail.example.com designates 192.0.2.1) client-ip=192.0.2.1; envelope-from=bounce@mail.example.com; dkim=pass header.i=@dev.example.com',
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

  it('does nothing on an install without a mail domain: no mail comes in, a wait does not wait, and no mail object starts', async () => {
    const untouched = { ...env, INBOUND_MAIL_DOMAIN: '', MAILBOX_REGISTRY: undefined, WORKSPACE_MAILBOX: undefined } as unknown as Env;
    const call = makeInbound('From: a@example.com\r\n\r\nhello', 'a@example.com', 'b@inbox.example.com');
    await handleInboundEmail(call.msg, untouched);
    expect(call.rejected()).toBe('This GitSpace receives no mail');
    await retireWorkspaceMailbox(untouched, 'project', 'workspace');
    for (const args of [{ op: 'wait' }, { op: 'addresses' }, { op: 'create' }]) {
      await expect(executeSpaceMailTool(untouched, { projectId: 'project', workspaceId: 'workspace' }, args)).rejects.toThrow(MAIL_NOT_SET_UP);
    }
  });

  it('ends an archived workspace’s mailbox however often it fails first, and forgets no file it could not delete', async () => {
    const domainWas = env.INBOUND_MAIL_DOMAIN;
    env.INBOUND_MAIL_DOMAIN = 'inbox.example.com';
    try {
      const maya = await client(['rpc.read', 'rpc.write']);
      const { projectId } = await project(maya.principalId);
      const workspaceId = (await workspaces(projectId, ['oven']))('oven');
      const registry = accountObject(env.MAILBOX_REGISTRY, env.ACCOUNT_ID);
      const mailbox = env.WORKSPACE_MAILBOX.getByName(workspaceMailboxName(env.ACCOUNT_ID, projectId, workspaceId));
      const { address, id: addressId } = await registry.createAddress({ projectId, workspaceId, domain: 'inbox.example.com' });
      const key = `mail-test/${crypto.randomUUID()}`;
      await env.BLOBS.put(key, 'Bake at noon');
      await mailbox.listMessages({});
      await runInDurableObject(mailbox, (_instance, state) => {
        state.storage.sql.exec("INSERT INTO mail_messages(id,folder,address_id,from_addr,from_name,to_addr,subject,snippet,auth_summary,raw_r2_key,received_at) VALUES('m-1','inbox',?,'sam@example.com','Sam',?,'Bake','Bake at noon','pass',?,?)", addressId, address, key, new Date().toISOString());
      });
      const definition = await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).getWorkspace(workspaceId);
      if (!definition) throw new Error('The fixture made no workspace');
      const space = env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspaceId}`);
      vi.spyOn(MailboxRegistryDO.prototype, 'closeWorkspace').mockRejectedValueOnce(new Error('unreachable'));
      const bucket = vi.spyOn(env.BLOBS, 'delete').mockRejectedValue(new Error('the bucket is away'));
      expect(await space.archiveWorkspace(definition)).toMatchObject({ lifecycle: 'archived' });
      const retry = async () => {
        await runInDurableObject(space, (_instance, state) => { state.storage.sql.exec("UPDATE runtime_alarms SET timestamp=1 WHERE owner='mailbox'"); });
        await runDurableObjectAlarm(space);
        return {
          messages: (await mailbox.listMessages({})).length, file: await env.BLOBS.head(key) !== null,
          waiting: await runInDurableObject(space, (_instance, state) => state.storage.sql.exec("SELECT owner FROM runtime_alarms WHERE owner='mailbox'").toArray().length),
        };
      };
      // Its addresses close at the first retry; the bucket is still away, so its mail stays listed with its file.
      expect(await retry()).toEqual({ messages: 1, file: true, waiting: 1 });
      bucket.mockRestore();
      expect(await retry()).toEqual({ messages: 0, file: false, waiting: 0 });
      expect((await registry.listAddresses(projectId, workspaceId)).filter((entry) => entry.state === 'active')).toEqual([]);
    } finally {
      env.INBOUND_MAIL_DOMAIN = domainWas;
      vi.restoreAllMocks();
    }
  });

  it('finds mail by its filters however much newer mail there is, and nothing for an address that is not the workspace’s', async () => {
    const mailEnv = { ...env, INBOUND_MAIL_DOMAIN: 'inbox.example.com' } as Env;
    const identity = { projectId: 'proj-mail-filters', workspaceId: 'ws-mail-filters' };
    const registry = accountObject(env.MAILBOX_REGISTRY, env.ACCOUNT_ID);
    const orders = await registry.createAddress({ ...identity, domain: 'inbox.example.com' });
    const noise = await registry.createAddress({ ...identity, domain: 'inbox.example.com' });
    const mailbox = env.WORKSPACE_MAILBOX.getByName(workspaceMailboxName(env.ACCOUNT_ID, identity.projectId, identity.workspaceId));
    await mailbox.listMessages({});
    await runInDurableObject(mailbox, (_instance, state) => {
      const insert = "INSERT INTO mail_messages(id,folder,address_id,tag,from_addr,from_name,to_addr,subject,snippet,auth_summary,received_at) VALUES(?,'inbox',?,?,?,'Sam',?,?,'…','pass',?)";
      state.storage.sql.exec(insert, 'wanted', orders.id, 'otp', 'oven@crumb.example', orders.address, 'Your oven code', '2026-12-24T09:00:00.000Z');
      for (let minute = 0; minute < 250; minute += 1) state.storage.sql.exec(insert, `noise-${minute}`, noise.id, null, 'menu@crumb.example', noise.address, 'The menu changed', new Date(Date.UTC(2026, 11, 24, 10, minute)).toISOString());
    });
    const tool = (args: Record<string, unknown>) => executeSpaceMailTool(mailEnv, identity, args);
    for (const filter of [{ address: orders.address }, { tag: 'otp' }, { from: 'oven@' }, { subject: 'OVEN CODE' }, { from: 'oven@', subject: 'code' }]) {
      expect(await tool({ op: 'list', limit: 1, ...filter }), JSON.stringify(filter)).toMatchObject({ messages: [{ id: 'wanted' }] });
      expect(await tool({ op: 'wait', timeoutSec: 1, ...filter }), JSON.stringify(filter)).toMatchObject({ matched: { id: 'wanted' } });
    }
    expect(await tool({ op: 'list', from: 'oven@', subject: 'menu' })).toEqual({ messages: [] });
    expect(await tool({ op: 'list', address: 'someone@inbox.example.com' })).toEqual({ messages: [] });
    expect(await tool({ op: 'wait', address: 'someone@inbox.example.com', timeoutSec: 30 })).toMatchObject({ timedOut: true, note: expect.stringContaining('not an address of this workspace') });
  });
});

describe('a team on GitSpace’s platform, whose teams share a mail domain', () => {
  const domainWas = env.INBOUND_MAIL_DOMAIN;
  afterEach(() => { env.INBOUND_MAIL_DOMAIN = domainWas; });

  it('gets an address that names it, and the mail the platform hands it there', async () => {
    env.INBOUND_MAIL_DOMAIN = 'mail.example';
    const maya = await client(['rpc.read', 'rpc.write']);
    const { projectId } = await project(maya.principalId);
    const workspaceId = (await workspaces(projectId, ['oven']))('oven');
    expect(await rpc(maya, 'mail.addresses.create', { projectId, workspaceId })).toMatchObject({ body: { status: 'ok' } });
    const registry = accountObject(env.MAILBOX_REGISTRY, env.ACCOUNT_ID);
    const address = (await registry.listAddresses(projectId, workspaceId))[0]?.address ?? '';
    expect(address).toMatch(new RegExp(`^[a-z0-9-]+\\.${env.TENANT_ID}@mail\\.example$`, 'u'));
    await registry.upsertContact({ scope: 'project', projectId, pattern: '*@example.com', label: 'Example', direction: 'receive', requireAuth: true, createdBy: null });

    const deliver = async (to: string, token = env.PLATFORM_TOKEN) => {
      const raw = `Authentication-Results: mx.cloudflare.net; dkim=pass header.d=example.com\r\nFrom: Sam <sam@example.com>\r\nTo: ${to}\r\nSubject: Rye\r\n\r\nTwo loaves, please.`;
      const search = new URLSearchParams({ from: 'sam@example.com', to, size: String(raw.length) });
      return SELF.fetch(`https://${env.TENANT_ID}.gitspace.sh/__platform/mail?${search}`, { method: 'POST', body: raw, headers: { authorization: `Bearer ${token}` } });
    };
    expect((await deliver(address, 'not-the-platform')).status).toBe(401);
    expect(await (await deliver(address.replace('@', '+rye@'))).json()).toEqual({ rejected: null });
    expect(await (await deliver(`nobody.${env.TENANT_ID}@mail.example`)).json()).toEqual({ rejected: 'Unknown recipient' });
    const mailbox = env.WORKSPACE_MAILBOX.getByName(workspaceMailboxName(env.ACCOUNT_ID, projectId, workspaceId));
    expect(await mailbox.listMessages({})).toMatchObject([{ subject: 'Rye', from: 'sam@example.com', tag: 'rye' }]);
  });

  it('keeps the part before the @ within 64 characters for the longest names', async () => {
    const registry = accountObject(env.MAILBOX_REGISTRY, env.ACCOUNT_ID), team = 't'.repeat(30);
    const { localPart } = await registry.createAddress({ projectId: 'proj-long', workspaceId: 'overnight-batches-for-the-storefront', domain: 'mail.example', team, label: 'the-second-shift-at-the-oven' });
    expect(localPart.length).toBeLessThanOrEqual(64);
    expect(localPart.endsWith(`.${team}`)).toBe(true);
  });
});

describe('who reaches a mailbox', () => {
  const domainWas = env.INBOUND_MAIL_DOMAIN;
  afterEach(() => { env.INBOUND_MAIL_DOMAIN = domainWas; });
  const mailbox = async () => {
    env.INBOUND_MAIL_DOMAIN = 'inbox.example.com';
    const maya = await client(['rpc.read', 'rpc.write']);
    const { projectId } = await project(maya.principalId);
    const id = await workspaces(projectId, ['oven']);
    return { maya, projectId, workspaceId: id('oven') };
  };
  const refusedAs = (kind: 'forbidden' | 'unavailable' | 'invalid-input') => ({ body: { status: 'error', error: { _tag: `gitspace-mail/-mail-${kind}` } } });

  it('a workspace is named with its own project, by a member of it', async () => {
    const { maya, projectId, workspaceId } = await mailbox();
    expect(await rpc(maya, 'mail.addresses.create', { projectId, workspaceId })).toMatchObject({ body: { status: 'ok' } });
    const other = await project(maya.principalId);
    expect(await rpc(maya, 'mail.addresses.create', { projectId: other.projectId, workspaceId })).toMatchObject(refusedAs('forbidden'));
    const sam = await client(['rpc.read', 'rpc.write']);
    expect(await rpc(sam, 'mail.messages.list', { projectId, workspaceId })).not.toMatchObject({ status: 200 });
  });

  it('a Viewer reads it and changes nothing; the project’s contacts are for a role with its settings', async () => {
    const { maya, projectId, workspaceId } = await mailbox();
    const contact = { scope: 'project', projectId, pattern: '*@example.com', label: 'Example', direction: 'both', requireAuth: true };
    const sam = await client(['rpc.read', 'rpc.write']);
    await index().putProjectMember({ projectId, principalId: sam.principalId, roleId: 'viewer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    expect(await rpc(sam, 'mail.addresses.list', { projectId, workspaceId })).toMatchObject({ body: { status: 'ok', value: { domain: 'inbox.example.com' } } });
    expect(await rpc(sam, 'mail.addresses.create', { projectId, workspaceId })).not.toMatchObject({ status: 200 });
    expect(await rpc(sam, 'mail.contacts.upsert', contact)).toMatchObject(refusedAs('forbidden'));
    expect(await rpc(maya, 'mail.contacts.upsert', contact)).toMatchObject({ body: { status: 'ok' } });
    expect(await rpc(maya, 'mail.contacts.upsert', { ...contact, scope: 'account' })).toMatchObject(refusedAs('forbidden'));
  });

  it('says plainly that mail is not set up when there is no mail domain', async () => {
    const { maya, projectId, workspaceId } = await mailbox();
    env.INBOUND_MAIL_DOMAIN = '';
    expect(await rpc(maya, 'mail.config', {})).toMatchObject({ body: { status: 'ok', value: { inboundDomain: null } } });
    expect(await rpc(maya, 'mail.messages.list', { projectId, workspaceId })).toMatchObject(refusedAs('unavailable'));
    expect(await rpc(maya, 'mail.contacts.list', { projectId })).toMatchObject(refusedAs('unavailable'));
  });

  it('makes an address on the domain asked for, the first unless one is, and on no other', async () => {
    const { maya, projectId, workspaceId } = await mailbox();
    env.INBOUND_MAIL_DOMAIN = 'inbox.example.com, Visitors.example,,inbox.example.com';
    expect(await rpc(maya, 'mail.config', {})).toMatchObject({ body: { value: { inboundDomain: 'inbox.example.com', inboundDomains: ['inbox.example.com', 'visitors.example'] } } });
    const create = (domain?: string) => rpc(maya, 'mail.addresses.create', { projectId, workspaceId, ...(domain === undefined ? {} : { domain }) });
    const made = (domain: string) => ({ body: { status: 'ok', value: { address: { address: expect.stringMatching(new RegExp(`@${domain}$`, 'u')) } } } });
    expect(await create()).toMatchObject(made('inbox.example.com'));
    expect(await create('visitors.example')).toMatchObject(made('visitors.example'));
    expect(await create('elsewhere.example')).toMatchObject(refusedAs('invalid-input'));

    const tool = (args: Record<string, unknown>) => executeSpaceMailTool(env, { projectId, workspaceId }, args);
    expect(await tool({ op: 'create', domain: 'visitors.example' })).toMatchObject({ address: { address: expect.stringContaining('@visitors.example') } });
    await expect(tool({ op: 'create', domain: 'elsewhere.example' })).rejects.toThrow('Choose from: inbox.example.com, visitors.example');
    expect(await tool({ op: 'addresses' })).toMatchObject({ domains: ['inbox.example.com', 'visitors.example'], addresses: [{}, {}, {}] });
  });
});
