// What an agent proposes waits as a card in its conversation and on a page of its own. Whoever decides it on the page
// answers that card too: the workspace whose agent proposed it is told, or the project's base one for the project agent.
import { env } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import { CodemodeAllowSchema } from '@gitspace/protocol/codemode-unit';
import { automationValue } from '../src/project-automations.js';
import { SpaceAuthorityDO } from '../src/space-authority.js';
import { bakery, member } from './bakery.js';

afterEach(() => { vi.restoreAllMocks(); });

it('tells the workspace whose agent proposed an automation or its Space API what was decided on the page', async () => {
  const { projectId, spaceId } = await bakery(), call = await member(projectId, 'lead', 'mina');
  const automations = env.PROJECT_AUTOMATIONS.getByName(`${env.ACCOUNT_ID}:${projectId}`), space = env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${spaceId}`);
  const told = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeProposalDecided').mockResolvedValue(undefined);
  const draft = {
    name: 'Oven checks', trigger: { kind: 'schedule' as const, cron: '0 * * * *' }, conditions: [], enabled: true,
    action: { kind: 'codemode' as const, code: 'export async function onEvent(event, state, ctx) { await ctx.data.update("ovens", () => 1); return { state }; }', allow: CodemodeAllowSchema.parse({ models: 'none', github: 'none', data: { workspaceId: spaceId, write: ['ovens'] } }) },
  };
  const propose = async (own: boolean, automationId?: string) => automationValue(await automations.propose({
    projectId, automationId, draft, conversationId: 'c', asked: 'Check the ovens', reason: 'Every hour', ...(own ? { by: { workspaceId: spaceId, name: 'Ovens', automated: false } } : {}),
  }));
  /** What the last decision told, and whom. */
  const heard = () => { const [place, input] = told.mock.lastCall ?? []; told.mockClear(); return { place, input }; };

  const first = await propose(true);
  expect(await call('automations.approve', { projectId, automationId: first.id, revision: first.revision })).toMatchObject({ status: 'ok' });
  expect(heard()).toMatchObject({ place: { projectId, workspaceId: spaceId }, input: { card: `space-automation:${first.id}:`, approved: true, text: expect.stringContaining('"Oven checks" approved and switched on by'), starter: { principalId: call.principalId } } });
  // A change to it, edited before it is saved, and one of the project agent's that is dismissed.
  const change = await propose(true, first.id);
  expect(await call('automations.update', { projectId, automationId: change.id, draft: { ...draft, name: 'Oven checks, hourly' } })).toMatchObject({ status: 'ok' });
  expect(heard()).toMatchObject({ place: { workspaceId: spaceId }, input: { card: `space-automation:${change.id}:`, approved: true, text: expect.stringContaining('edited by') } });
  const dismissed = await propose(false);
  expect(await call('automations.delete', { projectId, automationId: dismissed.id })).toMatchObject({ status: 'ok' });
  expect(heard()).toMatchObject({ place: { workspaceId: projectId }, input: { card: `space-automation:${dismissed.id}:`, approved: false, text: expect.stringContaining('declined by') } });
  // Nobody waits for an automation that was no proposal.
  expect(await call('automations.delete', { projectId, automationId: first.id })).toMatchObject({ status: 'ok' });
  expect(told).not.toHaveBeenCalled();

  const api = { description: 'The ovens', allow: { models: 'none' as const, github: 'none' as const, data: { show: { '/ovens': ['ovens'] } } } };
  const proposal = async () => JSON.parse(await space.spaceApiPropose({ projectId, workspaceId: spaceId }, { draft: api, proposedBy: `workspace:${spaceId}`, reason: 'For the page' })).proposal;
  const { versionHash } = await proposal();
  expect(await call('spaceApi.approve', { projectId, spaceId, versionHash })).toMatchObject({ status: 'ok' });
  expect(heard()).toMatchObject({ place: { projectId, workspaceId: spaceId }, input: { card: 'space-api:', approved: true, text: expect.stringContaining(versionHash) } });
  await proposal();
  expect(await call('spaceApi.decline', { projectId, spaceId })).toMatchObject({ status: 'ok' });
  expect(heard()).toMatchObject({ input: { card: 'space-api:', approved: false, text: expect.stringContaining('declined by') } });
}, 60_000);
