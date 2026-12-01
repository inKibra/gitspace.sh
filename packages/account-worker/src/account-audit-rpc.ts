// The audit log for Owners and Admins (TEAMS-DESIGN §9; Teams step 4). The procedure policy has already checked
// `account.audit`; here the read scope (Q-A5): an Owner reads every row, an Admin account-wide rows and rows of projects
// they are in, and other projects' rows redacted. Names resolve at read: people from the vault's principals (removed
// people keep theirs), projects and project roles from the project index.
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import { AUDIT_EXPORT_MAX_ROWS, auditSentence, type AuditNames } from '@gitspace/protocol/audit';
import { exportAuditContract, listAuditContract, type AuditFilter, type AuditRow } from '@gitspace/protocol/rpc-contract';
import type { AccountRole } from '@gitspace/protocol/teams';
import { accountObject } from './account-objects.js';
import type { AuditLogRow, AuditScope } from './audit-log.js';

const LIST_LIMIT = 50;
/** Rows one export part reads from the log. */
const EXPORT_PAGE = 2_000;
/** Characters of body one export part stops after, keeping its answer under the RPC's 1 MiB limit. */
const EXPORT_PART_CHARACTERS = 512_000;
const CSV_COLUMNS = ['at', 'actor', 'via', 'group', 'action', 'projectId', 'workspaceId', 'subject', 'confirmedWith', 'text', 'outcome'] as const;

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** A CSV field, quoted when it holds a separator, quote or line break. */
function csvField(value: string): string {
  return /[",\r\n]/u.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

export function auditCloudProcedures(env: Env, userId: string, viewer: { principalId: string; accountRole: AccountRole }) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const log = accountObject(env.AUDIT_LOG, userId);
  const vault = accountObject(env.CREDENTIALS, userId);
  const index = accountObject(env.USER_PROJECTS, userId);

  /** The caller's scope and the names its rows use. The vault's outbox is forwarded first, so a change it holds is
   * read even when its forward failed. */
  const reader = async (): Promise<{ scope: AuditScope; names: AuditNames; projectName: (projectId: string) => string }> => {
    await vault.forwardAudit();
    const [people, projects, roles, visible] = await Promise.all([
      vault.teamPeople(), index.list(), index.projectRoles(), viewer.accountRole === 'owner' ? null : index.visibleProjects(viewer),
    ]);
    const personName = new Map(people.map((person) => [person.principalId, person.displayName ?? person.email ?? person.principalId]));
    const projectNames = new Map(projects.map((project) => [project.id, project.name]));
    const roleName = new Map(roles.map((role) => [role.roleId, role.name]));
    const projectName = (projectId: string) => projectNames.get(projectId) ?? projectId;
    return {
      scope: visible === null ? { kind: 'all' } : { kind: 'projects', projectIds: visible.map((project) => project.id) },
      names: { person: (id) => personName.get(id) ?? id, project: projectName, projectRole: (id) => roleName.get(id) ?? id },
      projectName,
    };
  };
  const row = (entry: AuditLogRow, names: AuditNames, projectName: (projectId: string) => string): AuditRow => {
    const at = new Date(entry.at).toISOString();
    if (entry.redacted) {
      return { id: entry.id, at, actorId: null, actor: '', via: null, group: entry.group, action: entry.action, projectId: entry.projectId, workspaceId: null, subject: null, confirmedWith: null,
        text: `Activity in ${projectName(entry.projectId ?? '')}, a project you’re not in`, redacted: true, outcome: entry.outcome };
    }
    const sentence = auditSentence(entry, names);
    // The log stores a passkey's credential id, `root` or `bootstrap` (`stepUpConfirmation`); a bootstrap confirmed nothing.
    const confirmedWith = entry.confirmedWith === null || entry.confirmedWith === 'bootstrap' ? null : entry.confirmedWith === 'root' ? 'recovery-key' : 'passkey';
    return { id: entry.id, at, actorId: entry.actor, actor: sentence.actor, via: entry.via, group: entry.group, action: entry.action, projectId: entry.projectId, workspaceId: entry.workspaceId,
      subject: entry.subject, confirmedWith, text: sentence.text, redacted: false, outcome: entry.outcome };
  };

  const list = server.implement(listAuditContract).handler(async ({ input, errors }) => {
    try {
      const { scope, names, projectName } = await reader();
      const page = await log.list({ filter: input.filter, scope, cursor: input.cursor ?? null, limit: input.limit ?? LIST_LIMIT });
      return ok({ entries: page.rows.map((entry) => row(entry, names, projectName)), cursor: page.cursor });
    } catch (error) { return err(errors.OperationFailed({ operation: 'read the audit log', message: message(error) })); }
  });
  const exportLog = server.implement(exportAuditContract).handler(async ({ input, errors }) => {
    try {
      const { scope, names, projectName } = await reader();
      const filter: AuditFilter = input.filter;
      const exported = input.cursor?.exported ?? 0;
      const page = await log.list({ filter, scope, cursor: input.cursor?.after ?? null, limit: Math.min(EXPORT_PAGE, Math.max(AUDIT_EXPORT_MAX_ROWS - exported, 0)) });
      const lines: string[] = input.format === 'csv' && input.cursor == null ? [CSV_COLUMNS.join(',')] : [];
      let included = 0;
      let characters = 0;
      for (const entry of page.rows) {
        if (characters >= EXPORT_PART_CHARACTERS) break;
        const exportedRow = row(entry, names, projectName);
        const line = input.format === 'json' ? JSON.stringify(exportedRow) : CSV_COLUMNS.map((column) => csvField(String(exportedRow[column] ?? ''))).join(',');
        lines.push(line);
        characters += line.length;
        included += 1;
      }
      const last = page.rows[included - 1];
      const sent = exported + included;
      const more = included < page.rows.length || page.cursor !== null;
      const truncated = more && sent >= AUDIT_EXPORT_MAX_ROWS
        ? (await log.list({ filter, scope, cursor: last?.id ?? null, limit: 1 })).rows.length > 0
        : false;
      const cursor = more && sent < AUDIT_EXPORT_MAX_ROWS && last ? { after: last.id, exported: sent } : null;
      const body = input.format === 'json' ? `[${lines.join(',')}]` : lines.join('\r\n');
      return ok({ format: input.format, body, rows: included, cursor, truncated });
    } catch (error) { return err(errors.OperationFailed({ operation: 'export the audit log', message: message(error) })); }
  });
  return { audit: { list, export: exportLog } };
}
