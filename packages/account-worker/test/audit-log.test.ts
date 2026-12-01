// The account audit log object: rows kept once per uid, filtered pages newest first with a cursor, an Admin's scope
// redacting other projects, and the year's retention.
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { AUDIT_RETENTION_MS, auditEntry, type AuditChange } from '@gitspace/protocol/audit';
import type { AuditFilter } from '@gitspace/protocol/rpc-contract';
import type { AuditScope } from '../src/audit-log.js';

const DAY = 24 * 60 * 60_000;
const NOW = Date.now();
const rows: ReadonlyArray<readonly [string, number, AuditChange]> = [
  ['a', NOW - 3 * DAY, { actor: 'maya', action: 'person.role', subject: 'theo', detail: { from: 'member', to: 'admin' } }],
  ['b', NOW - 2 * DAY, { actor: 'rina', action: 'project.member.add', subject: 'sam', detail: { projectId: 'crumb', roleId: 'engineer' } }],
  ['c', NOW - DAY, { actor: 'system', action: 'phase.move', subject: null, projectId: 'ledger', detail: { workspace: 'tax-rates-2027', to: 'ship' } }],
  ['d', NOW, { actor: 'maya', action: 'machine.sleep', subject: null, via: 'Claude Code', detail: { machine: 'build-01' } }],
];
const fresh = async () => {
  const log = env.AUDIT_LOG.getByName(crypto.randomUUID());
  expect(await log.append(rows.map(([uid, at, change]) => auditEntry(uid, at, change)))).toBe(rows.length);
  return log;
};
const all: AuditScope = { kind: 'all' };

describe('AccountAuditDO', () => {
  it('keeps the first row of each uid', async () => {
    const log = await fresh();
    expect(await log.append([auditEntry('a', NOW, { actor: 'rina', action: 'domain.add', subject: null, detail: { domain: 'crumbco.example' } }), auditEntry('e', NOW, { actor: 'rina', action: 'domain.remove', subject: null, detail: {} })])).toBe(1);
    const page = await log.list({ filter: {}, scope: all, cursor: null, limit: 10 });
    expect(page.rows.map((row) => [row.uid, row.action])).toEqual([['e', 'domain.remove'], ['d', 'machine.sleep'], ['c', 'phase.move'], ['b', 'project.member.add'], ['a', 'person.role']]);
  });

  const filters: ReadonlyArray<readonly [string, AuditFilter, string[]]> = [
    ['an actor', { actor: 'maya' }, ['d', 'a']],
    ['any person', { anyPerson: true }, ['d', 'b', 'a']],
    ['a group', { group: 'team' }, ['b', 'a']],
    ['a project', { projectId: 'crumb' }, ['b']],
    ['account-wide rows', { projectId: null }, ['d', 'a']],
    ['a time range', { from: new Date(NOW - 2.5 * DAY).toISOString(), to: new Date(NOW - 0.5 * DAY).toISOString() }, ['c', 'b']],
    ['text in the detail or the MCP client', { text: 'claude' }, ['d']],
  ];
  it.each(filters)('filters by %s', async (_name, filter, uids) => {
    const log = await fresh();
    expect((await log.list({ filter, scope: all, cursor: null, limit: 10 })).rows.map((row) => row.uid)).toEqual(uids);
  });

  it('pages newest first with a cursor', async () => {
    const log = await fresh();
    const first = await log.list({ filter: {}, scope: all, cursor: null, limit: 3 });
    expect(first.rows.map((row) => row.uid)).toEqual(['d', 'c', 'b']);
    const second = await log.list({ filter: {}, scope: all, cursor: first.cursor, limit: 3 });
    expect(second).toMatchObject({ rows: [expect.objectContaining({ uid: 'a' })], cursor: null });
  });

  it('redacts rows of projects outside an Admin\'s scope, and never matches who or what in them', async () => {
    const log = await fresh();
    const scope: AuditScope = { kind: 'projects', projectIds: ['crumb'] };
    const page = await log.list({ filter: {}, scope, cursor: null, limit: 10 });
    expect(page.rows.map((row) => [row.uid, row.redacted, row.actor, row.projectId])).toEqual([['d', false, 'maya', null], ['c', true, '', 'ledger'], ['b', false, 'rina', 'crumb'], ['a', false, 'maya', null]]);
    expect(page.rows.find((row) => row.uid === 'c')?.detail).toEqual({});
    expect((await log.list({ filter: { actor: 'system' }, scope, cursor: null, limit: 10 })).rows).toEqual([]);
    expect((await log.list({ filter: { text: 'tax-rates' }, scope, cursor: null, limit: 10 })).rows).toEqual([]);
  });

  it('prunes rows older than a year on its alarm', async () => {
    const log = await fresh();
    await log.append([auditEntry('old', NOW - AUDIT_RETENTION_MS - DAY, { actor: 'maya', action: 'domain.add', subject: null, detail: { domain: 'crumbco.example' } })]);
    expect(await runDurableObjectAlarm(log)).toBe(true);
    expect((await log.list({ filter: {}, scope: all, cursor: null, limit: 10 })).rows.map((row) => row.uid)).toEqual(['d', 'c', 'b', 'a']);
    expect(await runInDurableObject(log, (_instance, state) => state.storage.getAlarm())).toBeGreaterThan(Date.now());
  });
});
