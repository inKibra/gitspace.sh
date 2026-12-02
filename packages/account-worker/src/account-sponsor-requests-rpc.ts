// A sponsor's decisions on their bots' uses of their own secrets (TEAMS-DESIGN §10, approvals map §4j). A bot's use of
// a `sponsor`-delivered secret asks its sponsor (`secret-delivery.ts` `askSponsor`), who gets a `bot-secret` Needs-you
// row. Only the bot's current sponsor lists and decides; approving spends their passkey (`PROCEDURE_STEP_UP`,
// `secret.sponsor.approve`, target the request id; from an MCP client, a pending confirmation they confirm in a
// browser), denying takes a reason. The approval covers that one use. Each decision writes its own
// `secret.sponsor.approve|deny` row and resolves the row; neither names a value.
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import { SPONSOR_REQUEST_TTL_MS, sponsorDecisionRefusal, sponsorUseLine, type SponsorRequestView } from '@gitspace/protocol/bots';
import { decideSponsorRequestContract, listSponsorRequestsContract, type PersonView } from '@gitspace/protocol/rpc-contract';
import { accountObject } from './account-objects.js';
import type { AuditConfirmation } from './audit-batch.js';
import type { ProjectViewer } from './project-authority.js';
import type { SponsorRequestRecord } from './sponsor-requests.js';
import { appendAuditBestEffort } from './turn-starters.js';

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);
const nameOf = (person: PersonView | undefined, fallback: string): string => person?.displayName ?? person?.email ?? fallback;

export function sponsorRequestProcedures(env: Env, userId: string, viewer: ProjectViewer, deviceId: string, confirmation: AuditConfirmation | null) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const vault = accountObject(env.CREDENTIALS, userId);
  const secrets = accountObject(env.PROJECT_SECRETS, userId);

  /** The workspace's name, or the project's for its project space. */
  const workspaceName = async (request: SponsorRequestRecord): Promise<string> => {
    const authority = accountObject(env.PROJECT_AUTHORITY, `${userId}:${request.projectId}`);
    if (request.workspaceId === null) return (await authority.getProject())?.name ?? request.projectId;
    return (await authority.getWorkspace(request.workspaceId))?.name ?? request.workspaceId;
  };
  const view = async (request: SponsorRequestRecord, people: readonly PersonView[]): Promise<SponsorRequestView> => ({
    requestId: request.id, bot: { principalId: request.ownerPrincipal, name: nameOf(people.find((person) => person.principalId === request.ownerPrincipal), request.ownerPrincipal) },
    name: request.name, projectId: request.projectId, workspaceId: request.workspaceId, workspace: await workspaceName(request), use: request.use, runKey: request.runKey,
    state: request.state, requestedAt: new Date(request.requestedAt).toISOString(), expiresAt: new Date(request.requestedAt + SPONSOR_REQUEST_TTL_MS).toISOString(),
    decidedBy: request.decidedBy, reason: request.reason,
  });

  const list = server.implement(listSponsorRequestsContract).handler(async ({ errors }) => {
    try {
      const people = await vault.teamPeople();
      const bots = people.filter((person) => person.kind === 'bot' && person.bot?.sponsor?.principalId === viewer.principalId).map((person) => person.principalId);
      const open = bots.length === 0 ? [] : await secrets.openSponsorRequests(bots);
      return ok(await Promise.all(open.map((request) => view(request, people))));
    } catch (error) { return err(errors.OperationFailed({ operation: 'list sponsor requests', message: message(error) })); }
  });

  const decide = server.implement(decideSponsorRequestContract).handler(async ({ input, errors }) => {
    try {
      const request = await secrets.sponsorRequest(input.requestId);
      if (request === null) throw new Error('No such request to use a bot’s secret');
      const people = await vault.teamPeople();
      const bot = people.find((person) => person.principalId === request.ownerPrincipal && person.kind === 'bot');
      if (bot === undefined) throw new Error('That bot is no longer on this account');
      const refused = sponsorDecisionRefusal({ name: nameOf(bot, bot.principalId), sponsor: bot.bot?.sponsor ?? null }, viewer.principalId);
      if (refused !== null) throw new Error(refused);
      if (input.decision === 'approved' && confirmation === null) throw new Error('Approving a bot’s use of its secret needs your passkey');
      if (input.decision === 'denied' && input.reason === undefined) throw new Error(`Say why you deny ${request.name}: the use fails with your reason`);
      const reason = input.decision === 'denied' ? input.reason ?? null : null;
      const decided = await secrets.decideSponsorRequest({ id: request.id, decision: input.decision, by: viewer.principalId, confirmedWith: confirmation?.confirmedWith ?? null, reason });
      const shown = await view(decided, people);
      await appendAuditBestEffort(env, {
        actor: viewer.principalId, action: input.decision === 'approved' ? 'secret.sponsor.approve' : 'secret.sponsor.deny', subject: bot.principalId,
        projectId: decided.projectId, workspaceId: decided.workspaceId,
        detail: { name: decided.name, workspace: shown.workspace, use: sponsorUseLine(decided.use), requestId: decided.id, ...(reason === null ? {} : { reason }) },
        ...(confirmation ?? { via: null, viaDevice: deviceId }),
      });
      await vault.resolveAttention({ subjectKey: `sponsor:${decided.id}`, by: viewer.principalId, resolution: decided.state });
      return ok(shown);
    } catch (error) { return err(errors.OperationFailed({ operation: 'decide a bot’s use of its secret', message: message(error) })); }
  });

  return { list, decide };
}
