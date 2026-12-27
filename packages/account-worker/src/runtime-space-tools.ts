import { accountObject } from './account-objects.js';
import { spaceContext } from './space-context-move.js';
import { z } from 'zod';
import {
  appendJournalEntryInputSchema, attachRequirementEvidenceInputSchema, changeGuideAgentDraftSchema,
  endJournalPhaseInputSchema, goalAgentDraftSchema, markGuideSectionReadInputSchema, moveChangeGuideSectionInputSchema,
  putChangeGuideInputSchema, putChangeGuideSectionInputSchema, putGoalInputSchema, putRubricInputSchema, putWorkflowInputSchema,
  removeChangeGuideSectionInputSchema,
  reviewAnchorContextSchema, rubricAgentDraftSchema, startJournalPhaseInputSchema, workflowAgentDraftSchema,
} from '@gitspace/protocol';
import { guideVisualGaps } from '@gitspace/protocol/guide-walkthrough';
import { RuntimeIdentitySchema, RuntimeJsonSchema } from '@gitspace/protocol-runtime';
import { slackNotifyThreadMilestoneBestEffort } from './slack-app.js';
import { readInspectorContext } from './account-inspector-data.js';
import { guideState, reviewAnchorContextOf } from './cloud-repository.js';

export const runtimeSpaceToolNames: readonly string[] = ['space_goal', 'space_workflow', 'space_rubric', 'space_journal', 'space_guide', 'space_review'];

/** The space_* tools' cloud authority operations. Who wrote a record, its ids and its code are the host's to fill in. */
export async function invokeRuntimeSpaceTool(env: Env, identity: z.infer<typeof RuntimeIdentitySchema>, input: { tool: string; args: z.infer<typeof RuntimeJsonSchema>; conversationId: string; attemptId: string }): Promise<unknown> {
  if (!runtimeSpaceToolNames.includes(input.tool)) throw new Error('Unknown workspace authority tool');
  const { method, workspaceId, projectId, spaceId, context: rawContext, ...payload } = z.object({
    method: z.string().min(1), workspaceId: z.string().min(1).optional(), projectId: z.string().optional(),
    spaceId: z.string().optional(), context: z.unknown().optional(),
  }).passthrough().parse(input.args);
  if (projectId !== undefined && projectId !== identity.projectId) throw new Error('Workspace target must belong to the current project');
  if (spaceId !== undefined) throw new Error('Use workspaceId; spaceId is supplied by the host');
  const authority = accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${identity.projectId}`);
  const target = workspaceId ?? identity.workspaceId;
  const definitions = await authority.listWorkspaces();
  if (target !== identity.projectId && !definitions.some(workspace => workspace.id === target && workspace.projectId === identity.projectId)) throw new Error('Workspace does not exist in current project');
  const owned = { projectId: identity.projectId, spaceId: target };
  const context = spaceContext(env, env.ACCOUNT_ID, owned.projectId, owned.spaceId);
  const key = `${input.tool}.${method}`;
  if (key === 'space_workflow.waiveGate' || key === 'space_guide.approve' || key === 'space_rubric.judge') {
    throw new Error('This decision requires authenticated team administration; agents cannot claim human approval');
  }
  const reviewContext = rawContext === undefined ? undefined : reviewAnchorContextSchema.parse(rawContext);
  const actorId = `conversation:${input.conversationId}`;
  const publish = async <T extends { id?: string; revision?: number; sequence?: number }>(entity: string, value: T, operation: 'updated' | 'append' | 'created' = 'updated') => {
    await authority.appendEvent({ eventId: `runtime:${input.attemptId}:${key}`, scope: 'workspace', entity,
      entityId: value.id ?? target, revision: value.revision ?? value.sequence ?? Date.now(), operation, payload: { spaceId: target } });
    return value;
  };
  /** The workspace's code as a journal phase records it: its placement generation and its published branch HEAD, and
   * the workspace state (null without a cloud copy). */
  const phaseCode = async () => {
    const space = accountObject(env.SPACE_AUTHORITY, `${env.ACCOUNT_ID}:${target}`);
    const [placement, report, workspace] = await Promise.all([space.get(), space.workspaceReport(), space.runtimeWorkspaceStatePin({ projectId: identity.projectId, workspaceId: target })]);
    const headCommit = report?.code?.headCommit;
    if (!headCommit) throw new Error(`Workspace ${target} has no commit yet, so a journal phase cannot record its code`);
    return { repository: { generation: placement?.generation ?? 0, headCommit }, pin: workspace?.pin ?? null };
  };
  const args = { ...payload, ...owned };
  switch (key) {
    case 'space_goal.get': return context.getGoal(owned);
    case 'space_goal.put': return publish('goal', await context.putGoal(putGoalInputSchema.parse({ ...args, goal: { ...goalAgentDraftSchema.parse(payload.goal), updatedBy: actorId } })));
    case 'space_goal.attachEvidence': return publish('goal', await context.attachRequirementEvidence(attachRequirementEvidenceInputSchema.parse(args)));
    case 'space_workflow.get': return context.getWorkflow(owned);
    case 'space_workflow.put': return publish('workflow', await context.putWorkflow(putWorkflowInputSchema.parse({ ...args, workflow: { ...workflowAgentDraftSchema.parse(payload.workflow), updatedBy: actorId } })));
    case 'space_rubric.get': return context.getRubric(owned);
    case 'space_rubric.put': return publish('rubric', await context.putRubric(putRubricInputSchema.parse({ ...args, rubric: { ...rubricAgentDraftSchema.parse(payload.rubric), updatedBy: actorId } })));
    case 'space_journal.list': return context.listJournal(owned);
    case 'space_journal.transcript': {
      const trace = await context.getSyncedTrace(owned, z.object({ trace: z.string().min(1) }).parse(payload).trace);
      if (!trace) throw new Error('This workspace has no such transcript; space_journal list names the entries that have one');
      return trace;
    }
    case 'space_journal.startPhase': {
      const code = await phaseCode();
      return publish('journal', await context.startJournalPhase(startJournalPhaseInputSchema.parse({ ...args, phaseRunId: `phase:${input.attemptId}`, entryId: `start:${input.attemptId}`, createdBy: actorId, repository: code.repository }), code.pin), 'created');
    }
    case 'space_journal.endPhase': {
      const code = await phaseCode();
      return publish('journal', await context.endJournalPhase(endJournalPhaseInputSchema.parse({ ...args, entryId: `end:${input.attemptId}`, createdBy: actorId, repository: code.repository }), code.pin));
    }
    case 'space_journal.append': return publish('journal', await context.appendJournalEntry(appendJournalEntryInputSchema.parse({ ...args, id: `entry:${input.attemptId}`, createdBy: actorId })), 'append');
    case 'space_guide.get': return context.getChangeGuide(owned);
    case 'space_guide.put': {
      // What the revision lacks to show its change leads the result, so the writer adds it in the same turn.
      const guide = changeGuideAgentDraftSchema.parse(payload.guide);
      const parsed = putChangeGuideInputSchema.parse({ ...args, guide: { ...guide, createdBy: actorId } });
      // The guide's diffs are read from the workspace's cloud repository: its commits are there before it is stored.
      const space = accountObject(env.SPACE_AUTHORITY, `${env.ACCOUNT_ID}:${target}`);
      const workspace = { projectId: identity.projectId, workspaceId: target };
      await space.runtimeEnsureGuideCommits(workspace, { baseCommit: parsed.guide.baseCommit, headCommit: parsed.guide.headCommit });
      const pin = await space.runtimeWorkspaceStatePin(workspace);
      const state = pin && await guideState(env, await readInspectorContext(env, env.ACCOUNT_ID, target, identity.projectId), parsed.guide, pin);
      const stored = await publish('change-guide', await context.putChangeGuide(parsed, state));
      if (stored.revision === 1) {
        const ws = await accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${identity.projectId}`).getWorkspace(target).catch(() => null);
        void slackNotifyThreadMilestoneBestEffort(env, {
          kind: 'change-guide', projectId: identity.projectId, workspaceId: target,
          workspaceName: ws?.name ?? target, revision: stored.revision, title: stored.title,
        });
      }
      const toAdd = guideVisualGaps(guide);
      return toAdd.length > 0 ? { toAdd, ...stored } : stored;
    }
    case 'space_guide.putSection': {
      const parsed = putChangeGuideSectionInputSchema.parse({ ...args, createdBy: actorId });
      const stored = await publish('change-guide', await context.putChangeGuideSection(parsed));
      const toAdd = guideVisualGaps({ title: stored.title, sections: [parsed.section], walkthrough: stored.walkthrough });
      return toAdd.length > 0 ? { toAdd, ...stored } : stored;
    }
    case 'space_guide.removeSection': return publish('change-guide', await context.removeChangeGuideSection(removeChangeGuideSectionInputSchema.parse({ ...args, createdBy: actorId })));
    case 'space_guide.moveSection': return publish('change-guide', await context.moveChangeGuideSection(moveChangeGuideSectionInputSchema.parse({ ...args, createdBy: actorId })));
    case 'space_guide.markRead': return publish('change-guide', await context.markGuideSectionRead(markGuideSectionReadInputSchema.parse({ ...args, reviewerId: actorId })));
    // Omitted, the context is the workspace's current code: each repository's committed HEAD.
    case 'space_review.list': return context.listReviewThreads(owned, reviewContext ?? await reviewAnchorContextOf(env, env.ACCOUNT_ID, await readInspectorContext(env, env.ACCOUNT_ID, target, identity.projectId)));
    default: throw new Error('Unknown workspace authority operation');
  }
}
