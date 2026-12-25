import { describe, expect, it, mock } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  isValidContactPattern, matchesContactRule, parseAuthenticationResults, parseSubaddressedEmail,
} from '@gitspace/protocol/mail-contract';
import { parseMimeEmail } from '../src/mail-mime.js';

// Provide lightweight runtime shims when running outside workerd/Miniflare.
mock.module('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
  WorkerEntrypoint: class WorkerEntrypoint {},
}));
mock.module('../src/storage-quarantine.js', () => ({
  BudgetedDurableObject: class BudgetedDurableObject {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));
mock.module('../src/release-worker.js', () => ({
  acrossRelease: <T>(fn: () => Promise<T>) => fn(),
}));

const { MailboxRegistryDO } = await import('../src/mailbox-registry.js');
const { WorkspaceMailboxDO } = await import('../src/workspace-mailbox.js');
const { handleInboundEmail, retireWorkspaceMailbox } = await import('../src/account-mail-inbound.js');

function makeSqlStorage() {
  const db = new Database(':memory:');
  return {
    exec<T extends Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      const trimmed = query.trim();
      if (/^(CREATE|DROP|ALTER|PRAGMA)\b/iu.test(trimmed)) {
        db.exec(query);
        return { rowsRead: 0, rowsWritten: 0, toArray: () => [] as T[], one: () => undefined as unknown as T, [Symbol.iterator]: () => [][Symbol.iterator]() };
      }
      const stmt = db.query(query);
      if (/^SELECT\b/iu.test(trimmed)) {
        const rows = stmt.all(...(bindings as never[])) as T[];
        return {
          rowsRead: rows.length,
          rowsWritten: 0,
          toArray: () => rows,
          one: () => rows[0]!,
          [Symbol.iterator]: () => rows[Symbol.iterator](),
        };
      }
      const res = stmt.run(...(bindings as never[]));
      return { rowsRead: 0, rowsWritten: res.changes ?? 1, toArray: () => [] as T[], one: () => undefined as unknown as T, [Symbol.iterator]: () => [][Symbol.iterator]() };
    },
  };
}

function makeFakeCtx() {
  const sql = makeSqlStorage();
  const kv = new Map<string, unknown>();
  return {
    id: { toString: () => 'test-do-id' },
    storage: {
      sql,
      get: async (k: string) => kv.get(k),
      put: async (k: string, v: unknown) => { kv.set(k, v); },
      delete: async (k: string) => kv.delete(k),
      list: async () => kv,
      transactionSync: <T>(fn: () => T) => fn(),
      getAlarm: async () => null,
      setAlarm: async () => {},
      deleteAlarm: async () => {},
    },
    blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => await fn(),
    waitUntil: (p: Promise<unknown>) => { void p; },
  } as unknown as DurableObjectState;
}

function makeFakeR2() {
  const map = new Map<string, Uint8Array>();
  return {
    map,
    async put(key: string, value: Uint8Array | ArrayBuffer | string) {
      const bytes = typeof value === 'string' ? new TextEncoder().encode(value)
        : value instanceof Uint8Array ? value : new Uint8Array(value);
      map.set(key, bytes);
      return { key, size: bytes.byteLength };
    },
    async get(key: string) {
      const bytes = map.get(key);
      if (!bytes) return null;
      return {
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        text: async () => new TextDecoder().decode(bytes),
      };
    },
    async delete(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) map.delete(k);
    },
  };
}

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

describe('MailboxRegistryDO + WorkspaceMailboxDO + handleInboundEmail lifecycle', () => {
  function setup() {
    const blobs = makeFakeR2();
    const registries = new Map<string, InstanceType<typeof MailboxRegistryDO>>();
    const mailboxes = new Map<string, InstanceType<typeof WorkspaceMailboxDO>>();
    const env = {
      ACCOUNT_ID: 'acc-1',
      INBOUND_MAIL_DOMAIN: 'inbox.example.com',
      BLOBS: blobs,
      MAILBOX_REGISTRY: {
        idFromName: (n: string) => n,
        get: (n: string) => {
          let inst = registries.get(n);
          if (!inst) {
            inst = new MailboxRegistryDO(makeFakeCtx(), env as unknown as Env);
            registries.set(n, inst);
          }
          return inst;
        },
      },
      WORKSPACE_MAILBOX: {
        idFromName: (n: string) => n,
        get: (n: string) => {
          let inst = mailboxes.get(n);
          if (!inst) {
            inst = new WorkspaceMailboxDO(makeFakeCtx(), env as unknown as Env);
            mailboxes.set(n, inst);
          }
          return inst;
        },
      },
    } as unknown as Env;
    const registry = env.MAILBOX_REGISTRY.get(env.MAILBOX_REGISTRY.idFromName('acc-1')) as unknown as InstanceType<typeof MailboxRegistryDO>;
    return { env, blobs, registry, mailboxes };
  }

  it('enforces default-deny contacts, SPF/DKIM, +tag delivery, instant waiter wakeup, and immediate archive GC', async () => {
    const { env, blobs, registry, mailboxes } = setup();

    // 1. Mint primary + member-2 addresses
    const primary = await registry.createAddress({
      projectId: 'proj-1',
      workspaceId: 'ws-auth-e2e',
      domain: 'inbox.example.com',
      label: 'primary',
    });
    const member2 = await registry.createAddress({
      projectId: 'proj-1',
      workspaceId: 'ws-auth-e2e',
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
    await handleInboundEmail(blockedCall.msg, env);
    expect(blockedCall.rejected()).toContain('not in Account or Project Contacts');

    const mb = [...mailboxes.values()][0]!;
    expect(await mb.listMessages({ folder: 'inbox' })).toHaveLength(0);
    const blockedList = await mb.listBlocked();
    expect(blockedList).toHaveLength(1);
    expect(blockedList[0]!.from).toBe('promo@marketing.example');
    expect(blobs.map.size).toBe(0);

    // 3. Add Project Contact with requireAuth: true
    await registry.upsertContact({
      scope: 'project',
      projectId: 'proj-1',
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
    await handleInboundEmail(spoofCall.msg, env);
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
    await handleInboundEmail(goodCall.msg, env);
    expect(goodCall.rejected()).toBeNull();

    const waited = await waitPromise;
    expect(waited.matched?.subject).toBe('Verify your account');
    expect(waited.matched?.tag).toBe('otp');
    expect(blobs.map.size).toBe(1);

    const detail = await mb.readMessage(waited.matched!.id, true);
    expect(detail?.extractedCodes).toContain('482910');
    expect(detail?.raw).toContain('482910');

    // 6. Outbound allowlist check: allowlisted passes, unlisted blocked
    const okOut = await registry.checkOutbound({
      projectId: 'proj-1',
      workspaceId: 'ws-auth-e2e',
      recipients: ['qa@dev.example.com'],
    });
    expect(okOut.ok).toBe(true);
    const badOut = await registry.checkOutbound({
      projectId: 'proj-1',
      workspaceId: 'ws-auth-e2e',
      recipients: ['random@outside.test'],
    });
    expect(badOut.ok).toBe(false);

    // 7. Immediate archive GC: closes addresses, purges DO SQLite rows & R2 blobs
    await retireWorkspaceMailbox(env, 'proj-1', 'ws-auth-e2e');
    expect(await mb.listMessages({ folder: 'inbox' })).toHaveLength(0);
    expect(await mb.listBlocked()).toHaveLength(0);
    expect(blobs.map.size).toBe(0);

    // 8. Inbound to closed address after archive is rejected immediately
    const afterArchive = makeInbound(goodRaw, 'noreply@dev.example.com', primary.address);
    await handleInboundEmail(afterArchive.msg, env);
    expect(afterArchive.rejected()).toBe('Mailbox is closed');
  });
});
