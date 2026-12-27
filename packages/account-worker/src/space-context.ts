import { WORKSPACE_WORDS_MAX } from '@gitspace/protocol/account-directory';
import { accountObject } from './account-objects.js';
import { ContextMove, type HandOver, type HandOverPage, type HandOverRequest } from './space-context-move.js';
import { attributedPrincipals, authorPrincipals } from './device-authority.js';
import {
  INSPECTOR_EVIDENCE_HISTORY_LIMIT,
  appendJournalEntryInputSchema,
  appendRubricJudgmentInputSchema,
  attachRequirementEvidenceInputSchema,
  changeGuideRevisionSummarySchema,
  changeGuideStateSchema,
  changeGuideViewSchema,
  endJournalPhaseInputSchema,
  evidenceReferenceSchema,
  goalRecordViewSchema,
  goalRequirementSchema,
  guideCaptureKind,
  inspectorIdentitySchema,
  inspectorOverviewSchema,
  journalEntryViewSchema,
  markGuideSectionReadInputSchema,
  moveChangeGuideSectionInputSchema,
  putChangeGuideInputSchema,
  putChangeGuideSectionInputSchema,
  putGoalInputSchema,
  putRubricInputSchema,
  putWorkflowInputSchema,
  removeChangeGuideSectionInputSchema,
  reviewAnchorContextSchema,
  reviewAnchorSchema,
  reviewMessageViewSchema,
  reviewThreadViewSchema,
  rubricJudgmentSchema,
  rubricViewSchema,
  setRequirementAcceptanceInputSchema,
  startJournalPhaseInputSchema,
  waiveWorkflowGateInputSchema,
  workflowGateWaiverSchema,
  workflowNodeSchema,
  workflowViewSchema,
  type AppendJournalEntryInput,
  type AppendRubricJudgmentInput,
  type AttachRequirementEvidenceInput,
  type ChangeGuideRevisionSummary,
  type ChangeGuideState,
  type ChangeGuideSection,
  type ChangeGuideView,
  type EndJournalPhaseInput,
  type EvidenceReference,
  type GoalRecordView,
  type InspectorIdentity,
  type InspectorOverview,
  type JournalDelta,
  type JournalEntryView,
  type JournalStateSnapshot,
  type MarkGuideSectionReadInput,
  type MoveChangeGuideSectionInput,
  type PutChangeGuideInput,
  type PutChangeGuideSectionInput,
  type PutGoalInput,
  type PutRubricInput,
  type PutWorkflowInput,
  type RemoveChangeGuideSectionInput,
  type GuideSectionPosition,
  type ReviewAnchorContext,
  type ReviewThreadView,
  type RubricJudgment,
  type RubricView,
  type SetRequirementAcceptanceInput,
  type StartJournalPhaseInput,
  type WaiveWorkflowGateInput,
  type WorkflowGateWaiver,
  type WorkflowNode,
  type WorkflowView,
} from '@gitspace/protocol/inspector-contract';
import { extractBlocks, mapBlockColours, validateMarkdownBlocks } from '@gitspace/protocol/gitspace-ui';
import { SYNCED_TRACES_LISTED, syncedTraceRecordSchema, syncedTraceSummarySchema, type SyncedTraceRecord, type SyncedTraceSummary } from '@gitspace/protocol/trace-sync';
import { BOARD_JOURNAL_ENTRIES, type WorkspaceStatePin } from '@gitspace/protocol-runtime';
import { z } from 'zod';
import { BudgetedDurableObject } from './storage-quarantine.js';
import { acrossRelease } from './release-worker.js';
import type { SearchWords } from './workspace-search.js';

/** How much of a trace's first prompt and last answer a listing carries. */
const TRACE_EXCERPT = 240;
export interface SyncedTraceListing { summary: SyncedTraceSummary; firstPrompt: string; lastAssistant: string }
interface MetaRow extends Record<string, SqlStorageValue> {
  project_id: string;
  space_id: string;
  revision: number;
}
interface GoalRow extends Record<string, SqlStorageValue> {
  goal_id: string;
  revision: number;
  title: string;
  summary: string;
  phase: GoalRecordView['phase'];
  created_at: string;
  updated_at: string;
  updated_by: string;
}
interface RequirementRow extends Record<string, SqlStorageValue> {
  requirement_id: string;
  ordinal: number;
  title: string;
  description: string;
  required: number;
  status: GoalRecordView['requirements'][number]['status'];
  workflow_node_id: string | null;
  criterion_id: string | null;
  acceptance_json: string | null;
}
interface EvidenceRow extends Record<string, SqlStorageValue> {
  value_json: string;
}
interface DocumentRow extends Record<string, SqlStorageValue> {
  document_id: string;
  revision: number;
  title: string;
  description: string;
  created_at: string;
  updated_at: string;
  updated_by: string;
}
interface JsonOrdinalRow extends Record<string, SqlStorageValue> {
  ordinal: number;
  value_json: string;
}
interface WaiverRow extends Record<string, SqlStorageValue> {
  waiver_id: string;
  reason: string;
  actor_id: string;
  actor_kind: 'human' | 'client';
  created_at: string;
}
interface JudgmentRow extends Record<string, SqlStorageValue> {
  value_json: string;
}
interface JournalRow extends Record<string, SqlStorageValue> {
  sequence: number;
  entry_id: string;
  kind: JournalEntryView['kind'];
  phase_run_id: string | null;
  phase: string;
  title: string;
  body: string;
  outcome: string | null;
  decisions_json: string;
  surprises_json: string;
  evidence_json: string;
  snapshot_json: string | null;
  delta_json: string | null;
  reverted_json: string | null;
  created_at: string;
  created_by: string;
  citations_json: string | null;
  section_id: string | null;
  supersedes: string | null;
}
interface GuideRow extends Record<string, SqlStorageValue> {
  revision: number;
  head_commit: string;
  base_ref: string;
  base_commit: string | null;
  title: string;
  created_at: string;
  created_by: string;
  intro: string | null;
  captures_json: string | null;
  map_json: string | null;
  walkthrough_json: string | null;
  state_version: number | null;
  state_commits: string | null;
}
interface ReviewerStateRow extends Record<string, SqlStorageValue> {
  reviewer_id: string;
  decision: ChangeGuideView['reviewerStates'][number]['decision'];
  note: string | null;
  updated_at: string;
}
interface ReadSectionRow extends Record<string, SqlStorageValue> {
  reviewer_id: string;
  section_id: string;
}
interface GuideRevisionRow extends Record<string, SqlStorageValue> {
  revision: number;
  head_commit: string;
  base_ref: string;
  base_commit: string | null;
  title: string;
  created_at: string;
  created_by: string;
  section_count: number;
  state_version: number | null;
  state_commits: string | null;
}
interface GuideReaderRow extends Record<string, SqlStorageValue> {
  revision: number;
  reviewer_id: string;
}
interface ThreadRow extends Record<string, SqlStorageValue> {
  thread_id: string;
  revision: number;
  anchor_json: string;
  decision: ReviewThreadView['decision'];
  resolved: number;
  created_at: string;
  updated_at: string;
}
interface MessageRow extends Record<string, SqlStorageValue> {
  value_json: string;
}

export class InspectorConflictError extends Error {
  readonly name = 'InspectorConflictError';

  constructor(readonly resource: string, readonly expected: number, readonly actual: number) {
    super(`${resource} revision conflict: expected ${expected}, actual ${actual}`);
  }
}

export class InspectorStateError extends Error {
  readonly name = 'InspectorStateError';
}

export class SpaceContextDO extends BudgetedDurableObject {
  private readonly move: ContextMove;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.move = new ContextMove(ctx, env);
    ctx.blockConcurrencyWhile(async () => this.migrate());
  }

  /** Takes over the record this workspace's old-named object holds (`space-context-move.ts`). */
  takeOver(input: InspectorIdentity): Promise<void> { return this.move.takeOver(inspectorIdentitySchema.parse(input)); }
  /** The old-named object's half of `takeOver`: from here on it answers no reads or writes itself. */
  handOver(input: HandOverRequest): HandOver { return this.move.handOver(input); }
  handOverRows(table: string, after: number): HandOverPage { return this.move.handOverRows(table, after); }

  private bootstrap(input: InspectorIdentity): InspectorIdentity {
    const identity = inspectorIdentitySchema.parse(input);
    const row = this.meta();
    if (row) {
      if (row.project_id !== identity.projectId || row.space_id !== identity.spaceId) throw new InspectorStateError('Inspector authority identity is immutable');
      return identity;
    }
    this.ctx.storage.sql.exec(
      'INSERT INTO inspector_meta (id, project_id, space_id, revision) VALUES (1, ?, ?, 0)',
      identity.projectId,
      identity.spaceId,
    );
    return identity;
  }

  /** What the Inspector shows a person, its stored people folded: guide reviewers by `attributedPrincipals`, requirement
   * acceptances and journal authors by `authorPrincipals` (an author can be an agent). */
  async getOverview(input: InspectorIdentity, reviewContext?: ReviewAnchorContext): Promise<InspectorOverview> {
    const [fold, author] = await Promise.all([attributedPrincipals(this.env), authorPrincipals(this.env)]);
    const identity = this.requireIdentity(input);
    const context = reviewContext === undefined ? undefined : reviewAnchorContextSchema.parse(reviewContext);
    const journal = this.listJournal(identity);
    const openPhase = this.openJournalPhase();
    const threads = this.readThreads(identity, context);
    const goal = this.readGoal(identity);
    return inspectorOverviewSchema.parse({
      ...identity,
      revision: this.meta()!.revision,
      goal: goal && { ...goal, requirements: goal.requirements.map((requirement) => requirement.acceptedBy ? { ...requirement, acceptedBy: author(requirement.acceptedBy) } : requirement) },
      workflow: this.readWorkflow(identity),
      rubric: this.readRubric(identity),
      journal: { entries: journal.length, openPhaseRunId: openPhase?.phase_run_id ?? null, recent: journal.slice(-25).reverse().map((entry) => ({ ...entry, createdBy: author(entry.createdBy) })) },
      changeGuide: this.readChangeGuide(identity, fold),
      review: { total: threads.length, unresolved: threads.filter((thread) => !thread.resolved).length },
    });
  }

  getGoal(input: InspectorIdentity): GoalRecordView | null {
    return this.readGoal(this.requireIdentity(input));
  }

  putGoal(input: PutGoalInput): GoalRecordView {
    const parsed = putGoalInputSchema.parse(withThemeColours(input));
    assertMarkdownBlocks([['goal.summary', parsed.goal.summary], ...parsed.goal.requirements.map((requirement, index): MarkdownField => [`goal.requirements[${index}].description`, requirement.description])]);
    const identity = this.requireIdentity(parsed);
    return this.ctx.storage.transactionSync(() => {
      const current = this.goalRow();
      this.assertRevision('goal', parsed.expectedRevision, current?.revision ?? 0);
      const revision = (current?.revision ?? 0) + 1;
      const timestamp = new Date().toISOString();
      if (current) {
        this.ctx.storage.sql.exec(
          'UPDATE inspector_goals SET goal_id = ?, revision = ?, title = ?, summary = ?, phase = ?, updated_at = ?, updated_by = ? WHERE id = 1',
          parsed.goal.id, revision, parsed.goal.title, parsed.goal.summary, parsed.goal.phase, timestamp, parsed.goal.updatedBy,
        );
      } else {
        this.ctx.storage.sql.exec(
          'INSERT INTO inspector_goals (id, goal_id, revision, title, summary, phase, created_at, updated_at, updated_by) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)',
          parsed.goal.id, revision, parsed.goal.title, parsed.goal.summary, parsed.goal.phase, timestamp, timestamp, parsed.goal.updatedBy,
        );
      }
      const recorded = new Map(this.ctx.storage.sql.exec<{ requirement_id: string; acceptance_json: string | null }>('SELECT requirement_id, acceptance_json FROM inspector_goal_requirements')
        .toArray().map((row) => [row.requirement_id, row.acceptance_json]));
      this.ctx.storage.sql.exec('DELETE FROM inspector_goal_requirements');
      this.ctx.storage.sql.exec('DELETE FROM inspector_requirement_evidence');
      for (const [ordinal, requirement] of parsed.goal.requirements.entries()) {
        const stored = recorded.get(requirement.id) ?? null;
        const acceptance = stored === null ? null : parseJson(requirementAcceptanceSchema, stored);
        if ((requirement.acceptedBy !== undefined && requirement.acceptedBy !== (acceptance?.acceptedBy ?? null))
          || (requirement.acceptedAt !== undefined && requirement.acceptedAt !== (acceptance?.acceptedAt ?? null))) {
          throw new InspectorStateError(`goal.requirements[${ordinal}]: only a person records a requirement's acceptance, through inspector.requirement.setAcceptance`);
        }
        this.ctx.storage.sql.exec(
          'INSERT INTO inspector_goal_requirements (requirement_id, ordinal, title, description, required, status, workflow_node_id, criterion_id, acceptance_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          requirement.id, ordinal, requirement.title, requirement.description, requirement.required ? 1 : 0, requirement.status, requirement.workflowNodeId, requirement.criterionId,
          acceptance !== null && acceptance.acceptedBy !== null && requirement.status !== 'accepted' ? REOPENED_ACCEPTANCE : stored,
        );
        for (const [evidenceOrdinal, evidence] of requirement.evidence.entries()) {
          this.ctx.storage.sql.exec(
            'INSERT INTO inspector_requirement_evidence (requirement_id, ordinal, value_json) VALUES (?, ?, ?)',
            requirement.id, evidenceOrdinal, JSON.stringify(evidence),
          );
        }
      }
      this.bump();
      this.ctx.waitUntil(Promise.resolve().then(() => this.reportGoal(identity)));
      return this.readGoal(identity)!;
    });
  }

  attachRequirementEvidence(input: AttachRequirementEvidenceInput): GoalRecordView {
    const parsed = attachRequirementEvidenceInputSchema.parse(input);
    const identity = this.requireIdentity(parsed);
    return this.ctx.storage.transactionSync(() => {
      const goal = this.goalRow();
      if (!goal) throw new InspectorStateError('Goal does not exist');
      this.assertRevision('goal', parsed.expectedRevision, goal.revision);
      const requirement = this.ctx.storage.sql.exec<RequirementRow>(
        'SELECT requirement_id, ordinal, title, description, required, status, workflow_node_id, criterion_id, acceptance_json FROM inspector_goal_requirements WHERE requirement_id = ?',
        parsed.requirementId,
      ).toArray()[0];
      if (!requirement) throw new InspectorStateError(`Requirement ${parsed.requirementId} does not exist`);
      const bounds = this.ctx.storage.sql.exec<{ count: number; first_ordinal: number | null; last_ordinal: number | null }>(
        'SELECT COUNT(*) AS count, MIN(ordinal) AS first_ordinal, MAX(ordinal) AS last_ordinal FROM inspector_requirement_evidence WHERE requirement_id = ?',
        parsed.requirementId,
      ).one();
      if (bounds.count >= INSPECTOR_EVIDENCE_HISTORY_LIMIT && bounds.first_ordinal !== null) {
        this.ctx.storage.sql.exec('DELETE FROM inspector_requirement_evidence WHERE requirement_id = ? AND ordinal = ?', parsed.requirementId, bounds.first_ordinal);
      }
      this.ctx.storage.sql.exec(
        'INSERT INTO inspector_requirement_evidence (requirement_id, ordinal, value_json) VALUES (?, ?, ?)',
        parsed.requirementId, (bounds.last_ordinal ?? -1) + 1, JSON.stringify(parsed.evidence),
      );
      const nextRevision = goal.revision + 1;
      const timestamp = new Date().toISOString();
      this.ctx.storage.sql.exec(
        'UPDATE inspector_goal_requirements SET status = ?, acceptance_json = CASE WHEN acceptance_json IS NULL THEN NULL ELSE ? END WHERE requirement_id = ?',
        'review', REOPENED_ACCEPTANCE, parsed.requirementId,
      );
      this.ctx.storage.sql.exec('UPDATE inspector_goals SET revision = ?, updated_at = ? WHERE id = 1', nextRevision, timestamp);
      this.bump();
      this.ctx.waitUntil(Promise.resolve().then(() => this.reportGoal(identity)));
      return this.readGoal(identity)!;
    });
  }

  /** A person accepts a requirement or reopens it; the caller has verified that `actorId` is a person's device. Reopening
   * returns the requirement to review when it has evidence, otherwise to missing. Each change is a journal decision. */
  setRequirementAcceptance(input: SetRequirementAcceptanceInput, actorId: string): { goal: GoalRecordView; entry: JournalEntryView } {
    const parsed = setRequirementAcceptanceInputSchema.parse(input);
    const identity = this.requireIdentity(parsed);
    return this.ctx.storage.transactionSync(() => {
      const goal = this.goalRow();
      if (!goal) throw new InspectorStateError('Goal does not exist');
      this.assertRevision('goal', parsed.expectedRevision, goal.revision);
      const requirement = this.ctx.storage.sql.exec<{ title: string }>('SELECT title FROM inspector_goal_requirements WHERE requirement_id = ?', parsed.requirementId).toArray()[0];
      if (!requirement) throw new InspectorStateError(`Requirement ${parsed.requirementId} does not exist`);
      const timestamp = new Date().toISOString();
      const evidenced = this.ctx.storage.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM inspector_requirement_evidence WHERE requirement_id = ?', parsed.requirementId).one().count > 0;
      this.ctx.storage.sql.exec(
        'UPDATE inspector_goal_requirements SET status = ?, acceptance_json = ? WHERE requirement_id = ?',
        parsed.accepted ? 'accepted' : evidenced ? 'review' : 'missing',
        parsed.accepted ? JSON.stringify({ acceptedBy: actorId, acceptedAt: timestamp }) : REOPENED_ACCEPTANCE,
        parsed.requirementId,
      );
      this.ctx.storage.sql.exec('UPDATE inspector_goals SET revision = revision + 1, updated_at = ?, updated_by = ? WHERE id = 1', timestamp, actorId);
      const entry = this.insertJournal(identity, {
        id: `acceptance:${crypto.randomUUID()}`,
        kind: 'decision',
        phaseRunId: null,
        phase: goal.phase,
        title: `${parsed.accepted ? 'Accepted' : 'Reopened'} ${requirement.title}`.slice(0, 512),
        body: '',
        outcome: null,
        decisions: [],
        surprises: [],
        evidence: [],
        snapshot: null,
        delta: null,
        reverted: null,
        createdBy: actorId,
      });
      this.bump();
      this.ctx.waitUntil(Promise.resolve().then(() => this.reportGoal(identity)));
      return { goal: this.readGoal(identity)!, entry };
    });
  }

  getWorkflow(input: InspectorIdentity): WorkflowView | null {
    return this.readWorkflow(this.requireIdentity(input));
  }

  putWorkflow(input: PutWorkflowInput): WorkflowView {
    const parsed = putWorkflowInputSchema.parse(input);
    const identity = this.requireIdentity(parsed);
    return this.ctx.storage.transactionSync(() => {
      const current = this.workflowRow();
      this.assertRevision('workflow', parsed.expectedRevision, current?.revision ?? 0);
      const revision = (current?.revision ?? 0) + 1;
      const timestamp = new Date().toISOString();
      if (current) {
        this.ctx.storage.sql.exec(
          'UPDATE inspector_workflows SET document_id = ?, revision = ?, title = ?, description = ?, updated_at = ?, updated_by = ? WHERE id = 1',
          parsed.workflow.id, revision, parsed.workflow.title, parsed.workflow.description, timestamp, parsed.workflow.updatedBy,
        );
      } else {
        this.ctx.storage.sql.exec(
          'INSERT INTO inspector_workflows (id, document_id, revision, title, description, created_at, updated_at, updated_by) VALUES (1, ?, ?, ?, ?, ?, ?, ?)',
          parsed.workflow.id, revision, parsed.workflow.title, parsed.workflow.description, timestamp, timestamp, parsed.workflow.updatedBy,
        );
      }
      this.ctx.storage.sql.exec('DELETE FROM inspector_workflow_nodes');
      this.ctx.storage.sql.exec('DELETE FROM inspector_workflow_edges');
      for (const [ordinal, node] of parsed.workflow.nodes.entries()) {
        const stored = node.kind === 'gate' ? { ...node, satisfied: false, passable: false, waivers: [] } : node;
        this.ctx.storage.sql.exec('INSERT INTO inspector_workflow_nodes (node_id, ordinal, kind, value_json) VALUES (?, ?, ?, ?)', node.id, ordinal, node.kind, JSON.stringify(stored));
      }
      for (const [ordinal, edge] of parsed.workflow.edges.entries()) {
        this.ctx.storage.sql.exec('INSERT INTO inspector_workflow_edges (edge_id, ordinal, value_json) VALUES (?, ?, ?)', edge.id, ordinal, JSON.stringify(edge));
      }
      this.bump();
      return this.readWorkflow(identity)!;
    });
  }

  waiveWorkflowGate(input: WaiveWorkflowGateInput): WorkflowView {
    const parsed = waiveWorkflowGateInputSchema.parse(input);
    const identity = this.requireIdentity(parsed);
    return this.ctx.storage.transactionSync(() => {
      const workflow = this.workflowRow();
      if (!workflow) throw new InspectorStateError('Workflow does not exist');
      this.assertRevision('workflow', parsed.expectedRevision, workflow.revision);
      const node = this.ctx.storage.sql.exec<{ kind: string }>('SELECT kind FROM inspector_workflow_nodes WHERE node_id = ?', parsed.gateId).toArray()[0];
      if (node?.kind !== 'gate') throw new InspectorStateError(`Workflow gate ${parsed.gateId} does not exist`);
      this.ctx.storage.sql.exec(
        'INSERT INTO inspector_workflow_gate_waivers (waiver_id, gate_id, reason, actor_id, actor_kind, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        parsed.waiverId, parsed.gateId, parsed.reason, parsed.actorId, parsed.actorKind, new Date().toISOString(),
      );
      this.ctx.storage.sql.exec('UPDATE inspector_workflows SET revision = revision + 1, updated_at = ?, updated_by = ? WHERE id = 1', new Date().toISOString(), parsed.actorId);
      this.bump();
      return this.readWorkflow(identity)!;
    });
  }

  getRubric(input: InspectorIdentity): RubricView | null {
    return this.readRubric(this.requireIdentity(input));
  }

  putRubric(input: PutRubricInput): RubricView {
    const parsed = putRubricInputSchema.parse(input);
    const identity = this.requireIdentity(parsed);
    return this.ctx.storage.transactionSync(() => {
      const current = this.rubricRow();
      this.assertRevision('rubric', parsed.expectedRevision, current?.revision ?? 0);
      const revision = (current?.revision ?? 0) + 1;
      const timestamp = new Date().toISOString();
      if (current) {
        this.ctx.storage.sql.exec(
          'UPDATE inspector_rubrics SET document_id = ?, revision = ?, title = ?, description = ?, updated_at = ?, updated_by = ? WHERE id = 1',
          parsed.rubric.id, revision, parsed.rubric.title, parsed.rubric.description, timestamp, parsed.rubric.updatedBy,
        );
      } else {
        this.ctx.storage.sql.exec(
          'INSERT INTO inspector_rubrics (id, document_id, revision, title, description, created_at, updated_at, updated_by) VALUES (1, ?, ?, ?, ?, ?, ?, ?)',
          parsed.rubric.id, revision, parsed.rubric.title, parsed.rubric.description, timestamp, timestamp, parsed.rubric.updatedBy,
        );
      }
      this.ctx.storage.sql.exec('DELETE FROM inspector_rubric_criteria');
      for (const [ordinal, criterion] of parsed.rubric.criteria.entries()) {
        this.ctx.storage.sql.exec('INSERT INTO inspector_rubric_criteria (criterion_id, ordinal, value_json) VALUES (?, ?, ?)', criterion.id, ordinal, JSON.stringify(criterion));
      }
      this.bump();
      return this.readRubric(identity)!;
    });
  }

  appendRubricJudgment(input: AppendRubricJudgmentInput): RubricView {
    const parsed = appendRubricJudgmentInputSchema.parse(input);
    const identity = this.requireIdentity(parsed);
    return this.ctx.storage.transactionSync(() => {
      const rubric = this.rubricRow();
      if (!rubric) throw new InspectorStateError('Rubric does not exist');
      this.assertRevision('rubric', parsed.expectedRevision, rubric.revision);
      const criterionRow = this.ctx.storage.sql.exec<JsonOrdinalRow>('SELECT ordinal, value_json FROM inspector_rubric_criteria WHERE criterion_id = ?', parsed.criterionId).toArray()[0];
      if (!criterionRow) throw new InspectorStateError(`Rubric criterion ${parsed.criterionId} does not exist`);
      const criterion = putRubricInputSchema.shape.rubric.shape.criteria.element.parse(JSON.parse(criterionRow.value_json));
      if (criterion.judge.kind !== parsed.judgment.kind) throw new InspectorStateError(`Criterion ${parsed.criterionId} requires a ${criterion.judge.kind} judgment`);
      const sequence = this.ctx.storage.sql.exec<{ sequence: number }>('SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence FROM inspector_rubric_judgments WHERE criterion_id = ?', parsed.criterionId).one().sequence;
      this.ctx.storage.sql.exec(
        'INSERT INTO inspector_rubric_judgments (judgment_id, criterion_id, sequence, rubric_revision, value_json) VALUES (?, ?, ?, ?, ?)',
        parsed.judgment.id, parsed.criterionId, sequence, rubric.revision + 1, JSON.stringify(parsed.judgment),
      );
      const timestamp = new Date().toISOString();
      this.ctx.storage.sql.exec('UPDATE inspector_rubrics SET revision = revision + 1, updated_at = ?, updated_by = ? WHERE id = 1', timestamp, parsed.judgment.actorId);
      const status = parsed.judgment.verdict === 'pass' ? 'accepted' : 'review';
      const goalChanges = this.ctx.storage.sql.exec(
        "UPDATE inspector_goal_requirements SET status = ?, acceptance_json = CASE WHEN ? = 'accepted' OR acceptance_json IS NULL THEN acceptance_json ELSE ? END WHERE criterion_id = ?",
        status, status, REOPENED_ACCEPTANCE, parsed.criterionId,
      ).rowsWritten;
      if (goalChanges > 0) this.ctx.storage.sql.exec('UPDATE inspector_goals SET revision = revision + 1, updated_at = ?, updated_by = ? WHERE id = 1', timestamp, parsed.judgment.actorId);
      this.bump();
      if (goalChanges > 0) this.ctx.waitUntil(Promise.resolve().then(() => this.reportGoal(identity)));
      return this.readRubric(identity)!;
    });
  }

  listJournal(input: InspectorIdentity): JournalEntryView[] {
    const identity = this.requireIdentity(input);
    return this.ctx.storage.sql.exec<JournalRow>(
      `SELECT ${JOURNAL_COLUMNS} FROM inspector_journal_entries ORDER BY sequence`,
    ).toArray().map((row) => this.journalRecord(identity, row));
  }

  /** `pin`: the workspace state the phase starts at, stored beside its snapshot (`state_json`); null without a cloud copy. */
  startJournalPhase(input: StartJournalPhaseInput, pin: WorkspaceStatePin | null): JournalEntryView {
    const parsed = startJournalPhaseInputSchema.parse(withThemeColours(input));
    assertMarkdownBlocks([['intent', parsed.intent]]);
    const identity = this.requireIdentity(parsed);
    return this.ctx.storage.transactionSync(() => {
      const snapshot = this.captureSnapshot(identity, parsed.repository);
      const entry = this.insertJournal(identity, {
        id: parsed.entryId,
        kind: 'phase-start',
        phaseRunId: parsed.phaseRunId,
        phase: parsed.phase,
        title: `${parsed.phase} started`,
        body: parsed.intent,
        outcome: null,
        decisions: [],
        surprises: [],
        evidence: [],
        snapshot,
        delta: null,
        reverted: null,
        createdBy: parsed.createdBy,
      });
      if (pin !== null) this.ctx.storage.sql.exec('UPDATE inspector_journal_entries SET state_json = ? WHERE entry_id = ?', JSON.stringify(pin), entry.id);
      this.bump();
      return entry;
    });
  }

  /** `pin`: the workspace state the phase ends at, as `startJournalPhase`'s. */
  endJournalPhase(input: EndJournalPhaseInput, pin: WorkspaceStatePin | null): JournalEntryView {
    const parsed = endJournalPhaseInputSchema.parse(withThemeColours(input));
    assertMarkdownBlocks([['outcome', parsed.outcome]]);
    const identity = this.requireIdentity(parsed);
    return this.ctx.storage.transactionSync(() => {
      const start = this.ctx.storage.sql.exec<JournalRow>(
        `SELECT ${JOURNAL_COLUMNS} FROM inspector_journal_entries WHERE phase_run_id = ? AND kind = 'phase-start' ORDER BY sequence DESC LIMIT 1`,
        parsed.phaseRunId,
      ).toArray()[0];
      if (!start) throw new InspectorStateError(`Journal phase run ${parsed.phaseRunId} does not exist`);
      // Ending a phase twice (a retry after a lost response) returns the existing end entry.
      const ended = this.ctx.storage.sql.exec<JournalRow>(
        `SELECT ${JOURNAL_COLUMNS} FROM inspector_journal_entries WHERE phase_run_id = ? AND kind = 'phase-end' LIMIT 1`,
        parsed.phaseRunId,
      ).toArray()[0];
      if (ended) return this.journalRecord(identity, ended);
      const startSnapshot = journalEntryViewSchema.shape.snapshot.unwrap().parse(JSON.parse(start.snapshot_json!));
      const endSnapshot = this.captureSnapshot(identity, parsed.repository);
      const entry = this.insertJournal(identity, {
        id: parsed.entryId,
        kind: 'phase-end',
        phaseRunId: parsed.phaseRunId,
        phase: start.phase,
        title: `${start.phase} ended`,
        body: parsed.outcome,
        outcome: parsed.outcome,
        decisions: parsed.decisions,
        surprises: parsed.surprises,
        evidence: [],
        snapshot: endSnapshot,
        delta: computeJournalDelta(startSnapshot, endSnapshot),
        reverted: parsed.revert,
        createdBy: parsed.createdBy,
      });
      if (pin !== null) this.ctx.storage.sql.exec('UPDATE inspector_journal_entries SET state_json = ? WHERE entry_id = ?', JSON.stringify(pin), entry.id);
      this.bump();
      return entry;
    });
  }

  appendJournalEntry(input: AppendJournalEntryInput): JournalEntryView {
    const parsed = appendJournalEntryInputSchema.parse(withThemeColours(input));
    assertMarkdownBlocks([['body', parsed.body], ['outcome', parsed.outcome]]);
    const identity = this.requireIdentity(parsed);
    return this.ctx.storage.transactionSync(() => {
      if (parsed.supersedes !== undefined) {
        const superseded = this.ctx.storage.sql.exec<{ kind: string }>('SELECT kind FROM inspector_journal_entries WHERE entry_id = ?', parsed.supersedes).toArray()[0];
        if (superseded?.kind !== 'decision') throw new InspectorStateError(`supersedes: ${parsed.supersedes} is not a decision entry in this journal`);
      }
      const entry = this.insertJournal(identity, {
        id: parsed.id,
        kind: parsed.kind,
        phaseRunId: null,
        phase: parsed.phase,
        title: parsed.title,
        body: parsed.body,
        outcome: parsed.outcome,
        decisions: parsed.decisions,
        surprises: [],
        evidence: parsed.evidence,
        snapshot: null,
        delta: null,
        reverted: null,
        createdBy: parsed.createdBy,
        citations: parsed.citations,
        sectionId: parsed.sectionId,
        supersedes: parsed.supersedes,
      });
      this.bump();
      return entry;
    });
  }

  /** `appendJournalEntry`, except that the entry already holding `input.id` is returned as it is: a retried append adds
   * nothing. */
  appendJournalEntryOnce(input: AppendJournalEntryInput): JournalEntryView {
    const parsed = appendJournalEntryInputSchema.parse(input);
    const identity = this.requireIdentity(parsed);
    const existing = this.ctx.storage.sql.exec<JournalRow>(`SELECT ${JOURNAL_COLUMNS} FROM inspector_journal_entries WHERE entry_id = ?`, parsed.id).toArray()[0];
    return existing ? this.journalRecord(identity, existing) : this.appendJournalEntry(input);
  }

  /** What a search looks for this workspace by: its goal, its Review Guide's headline and the files the guide shows. */
  searchWords(): Pick<SearchWords, 'goal' | 'guide' | 'files'> {
    const goal = this.goalRow(), guide = this.latestGuideRow();
    const files = guide === undefined ? [] : this.ctx.storage.sql.exec<{ path: string }>("SELECT DISTINCT json_extract(exhibit.value,'$.path') AS path FROM inspector_guide_sections, json_each(value_json,'$.exhibits') AS exhibit WHERE revision=?", guide.revision).toArray();
    return { goal: goal === undefined ? null : `${goal.title}\n${goal.summary}`.trim(), guide: guide?.title ?? null, files: files.map(({ path }) => path) };
  }

  /** The guide at `revision`, the latest when absent; null when the workspace has no guide or no such revision. */
  async getChangeGuide(input: InspectorIdentity, revision?: number): Promise<ChangeGuideView | null> {
    const fold = await attributedPrincipals(this.env);
    const identity = this.requireIdentity(input);
    if (revision === undefined) return this.readChangeGuide(identity, fold);
    const guide = this.ctx.storage.sql.exec<GuideRow>(`SELECT ${GUIDE_COLUMNS} FROM inspector_guide_revisions WHERE revision = ?`, revision).toArray()[0];
    return guide ? this.guideView(identity, guide, fold) : null;
  }

  /** Every stored guide revision, newest first; a reader's devices and principal are one reader (`attributedPrincipals`). */
  async listGuideRevisions(input: InspectorIdentity): Promise<ChangeGuideRevisionSummary[]> {
    const fold = await attributedPrincipals(this.env);
    this.requireIdentity(input);
    const readers = new Map<number, Set<string>>();
    for (const row of this.ctx.storage.sql.exec<GuideReaderRow>('SELECT DISTINCT revision, reviewer_id FROM inspector_guide_section_reads').toArray()) {
      readers.set(row.revision, (readers.get(row.revision) ?? new Set()).add(fold(row.reviewer_id)));
    }
    return this.ctx.storage.sql.exec<GuideRevisionRow>(
      'SELECT r.revision, r.head_commit, r.base_ref, r.base_commit, r.title, r.created_at, r.created_by, (SELECT COUNT(*) FROM inspector_guide_sections s WHERE s.revision = r.revision) AS section_count, r.state_version, r.state_commits FROM inspector_guide_revisions r ORDER BY r.revision DESC',
    ).toArray().map((row) => changeGuideRevisionSummarySchema.parse({
      revision: row.revision,
      headCommit: row.head_commit,
      baseRef: row.base_ref,
      baseCommit: row.base_commit,
      title: row.title,
      createdAt: row.created_at,
      createdBy: row.created_by,
      sectionCount: row.section_count,
      readerIds: [...readers.get(row.revision) ?? []].sort(),
      ...guideState(row),
    }));
  }

  /** `state`: the workspace state the guide is written at, each repository's head, base and base ref (`guideState`);
   * null in a workspace without a cloud copy, whose guide records no state. */
  async putChangeGuide(input: PutChangeGuideInput, state: ChangeGuideState | null): Promise<ChangeGuideView> {
    return this.writeChangeGuide(input, await attributedPrincipals(this.env), state);
  }

  /** `state`: the workspace state the revision records (`state_version`, `state_commits`). */
  private writeChangeGuide(input: PutChangeGuideInput, fold: (id: string) => string, state: ChangeGuideState | null): ChangeGuideView {
    const parsed = putChangeGuideInputSchema.parse(withThemeColours(input));
    const recorded = state === null ? null : changeGuideStateSchema.parse(state);
    const fields: MarkdownField[] = [['guide.intro', parsed.guide.intro]];
    const diagrams: MarkdownField[] = [];
    for (const [index, section] of parsed.guide.sections.entries()) {
      const at = `guide.sections[${index}]`;
      fields.push([`${at}.explanation`, section.explanation], [`${at}.why`, section.why], [`${at}.summary`, section.summary], [`${at}.readersGuide`, section.readersGuide], [`${at}.diagram`, section.diagram]);
      diagrams.push([`${at}.diagram`, section.diagram]);
      for (const [exhibitIndex, exhibit] of section.exhibits.entries()) {
        fields.push([`${at}.exhibits[${exhibitIndex}].note`, exhibit.note]);
        for (const [rangeIndex, range] of (exhibit.ranges ?? []).entries()) fields.push([`${at}.exhibits[${exhibitIndex}].ranges[${rangeIndex}].note`, range.note]);
      }
    }
    const captures = (parsed.guide.captures ?? []).flatMap((capture, index) => guideCaptureKind(capture) ? [] : [
      `guide.captures[${index}]: ${capture.label} (${capture.kind === 'artifact' ? capture.mediaType ?? capture.url : capture.kind}) is not an image, video or browser capture; attach non-visual files as evidence links on the section they prove instead`,
    ]);
    assertMarkdownBlocks(fields, diagrams, captures);
    const identity = this.requireIdentity(parsed);
    return this.ctx.storage.transactionSync(() => {
      const actual = this.latestGuideRow()?.revision ?? 0;
      this.assertRevision('change-guide', parsed.expectedRevision, actual);
      const revision = actual + 1;
      const timestamp = new Date().toISOString();
      this.ctx.storage.sql.exec(
        'INSERT INTO inspector_guide_revisions (revision, head_commit, base_ref, base_commit, title, created_at, created_by, intro, captures_json, map_json, walkthrough_json, state_version, state_commits) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        revision, parsed.guide.headCommit, parsed.guide.baseRef, parsed.guide.baseCommit, parsed.guide.title, timestamp, parsed.guide.createdBy,
        parsed.guide.intro ?? null, parsed.guide.captures === undefined ? null : JSON.stringify(parsed.guide.captures), parsed.guide.map === undefined ? null : JSON.stringify(parsed.guide.map),
        parsed.guide.walkthrough === undefined ? null : JSON.stringify(parsed.guide.walkthrough),
        recorded?.version ?? null, recorded === null ? null : JSON.stringify(recorded.repositories),
      );
      for (const [ordinal, section] of parsed.guide.sections.entries()) {
        this.ctx.storage.sql.exec('INSERT INTO inspector_guide_sections (revision, section_id, ordinal, value_json) VALUES (?, ?, ?, ?)', revision, section.id, ordinal, JSON.stringify(section));
      }
      this.bump();
      this.ctx.waitUntil(this.reportGuide(identity, parsed.guide.title));
      return this.readChangeGuide(identity, fold)!;
    });
  }

  /** Adds or replaces one section as a new guide revision; the other sections and the guide's other parts carry over. */
  async putChangeGuideSection(input: PutChangeGuideSectionInput): Promise<ChangeGuideView> {
    const parsed = putChangeGuideSectionInputSchema.parse(input);
    return this.editChangeGuide(parsed, await attributedPrincipals(this.env), (sections) => {
      const at = sections.findIndex((section) => section.id === parsed.section.id);
      if (parsed.position === undefined) return at === -1 ? [...sections, parsed.section] : sections.with(at, parsed.section);
      return placeGuideSection(sections.filter((section) => section.id !== parsed.section.id), parsed.section, parsed.position);
    });
  }

  /** Removes one section as a new guide revision. */
  async removeChangeGuideSection(input: RemoveChangeGuideSectionInput): Promise<ChangeGuideView> {
    const parsed = removeChangeGuideSectionInputSchema.parse(input);
    return this.editChangeGuide(parsed, await attributedPrincipals(this.env), (sections) => {
      requireGuideSection(sections, parsed.sectionId);
      return sections.filter((section) => section.id !== parsed.sectionId);
    });
  }

  /** Moves one section in the reading order as a new guide revision. */
  async moveChangeGuideSection(input: MoveChangeGuideSectionInput): Promise<ChangeGuideView> {
    const parsed = moveChangeGuideSectionInputSchema.parse(input);
    return this.editChangeGuide(parsed, await attributedPrincipals(this.env), (sections) => placeGuideSection(sections.filter((section) => section.id !== parsed.sectionId), requireGuideSection(sections, parsed.sectionId), parsed.position));
  }

  /** Writes the latest guide with its sections changed by `edit` as the next revision, through `writeChangeGuide`. */
  private editChangeGuide(input: InspectorIdentity & { expectedRevision: number; createdBy: string }, fold: (id: string) => string, edit: (sections: ChangeGuideSection[]) => ChangeGuideSection[]): ChangeGuideView {
    const current = this.readChangeGuide(this.requireIdentity(input), fold);
    if (!current) throw new InspectorStateError('Review Guide does not exist; put the whole guide first');
    this.assertRevision('change-guide', input.expectedRevision, current.revision);
    const { projectId, spaceId, revision, reviewerStates, createdAt, baseCommit, state, ...guide } = current;
    if (baseCommit === null) throw new InspectorStateError('This Review Guide predates recorded base commits; put the whole guide to edit it');
    // An edited revision keeps the guide's commits, so it keeps the workspace state they were recorded at.
    return this.writeChangeGuide({ projectId, spaceId, expectedRevision: revision, guide: { ...guide, baseCommit, sections: edit(current.sections), createdBy: input.createdBy } }, fold, state ?? null);
  }

  async markGuideSectionRead(input: MarkGuideSectionReadInput): Promise<ChangeGuideView> {
    const fold = await attributedPrincipals(this.env);
    const parsed = markGuideSectionReadInputSchema.parse(input);
    const identity = this.requireIdentity(parsed);
    return this.ctx.storage.transactionSync(() => {
      const guide = this.requireGuideVersion(parsed.revision, parsed.headCommit);
      const section = this.ctx.storage.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM inspector_guide_sections WHERE revision = ? AND section_id = ?', guide.revision, parsed.sectionId).one().count;
      if (section === 0) throw new InspectorStateError(`Guide section ${parsed.sectionId} does not exist at revision ${guide.revision}`);
      const timestamp = new Date().toISOString();
      this.ctx.storage.sql.exec(
        "INSERT INTO inspector_guide_reviewer_state (revision, head_commit, reviewer_id, decision, note, updated_at, state_version, state_commits) VALUES (?, ?, ?, 'pending', NULL, ?, ?, ?) ON CONFLICT (revision, reviewer_id) DO UPDATE SET updated_at = excluded.updated_at",
        guide.revision, guide.head_commit, parsed.reviewerId, timestamp, guide.state_version, guide.state_commits,
      );
      this.ctx.storage.sql.exec('INSERT OR IGNORE INTO inspector_guide_section_reads (revision, reviewer_id, section_id, read_at) VALUES (?, ?, ?, ?)', guide.revision, parsed.reviewerId, parsed.sectionId, timestamp);
      this.bump();
      return this.readChangeGuide(identity, fold)!;
    });
  }

  listReviewThreads(input: InspectorIdentity, context?: ReviewAnchorContext): ReviewThreadView[] {
    const identity = this.requireIdentity(input);
    return this.readThreads(identity, context === undefined ? undefined : reviewAnchorContextSchema.parse(context));
  }

  private migrate(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS _inspector_schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);
    const version = this.ctx.storage.sql.exec<{ version: number }>('SELECT COALESCE(MAX(version), 0) AS version FROM _inspector_schema_migrations').one().version;
    if (version < 2) this.migrateToSecond(version);
    // Guides record the merge base their diffs compare against; earlier revisions have none.
    if (version < 3) this.ctx.storage.transactionSync(() => this.ctx.storage.sql.exec(`
      ALTER TABLE inspector_guide_revisions ADD COLUMN base_commit TEXT;
      INSERT INTO _inspector_schema_migrations (version, applied_at) VALUES (3, datetime('now'));
    `));
    // Requirements record a person's acceptance; decision entries their citations, guide section and superseded decision;
    // guides their intro, captured evidence and map. Rows written earlier have none.
    if (version < 4) this.ctx.storage.transactionSync(() => this.ctx.storage.sql.exec(`
      ALTER TABLE inspector_goal_requirements ADD COLUMN acceptance_json TEXT;
      ALTER TABLE inspector_journal_entries ADD COLUMN citations_json TEXT;
      ALTER TABLE inspector_journal_entries ADD COLUMN section_id TEXT;
      ALTER TABLE inspector_journal_entries ADD COLUMN supersedes TEXT;
      ALTER TABLE inspector_guide_revisions ADD COLUMN intro TEXT;
      ALTER TABLE inspector_guide_revisions ADD COLUMN captures_json TEXT;
      ALTER TABLE inspector_guide_revisions ADD COLUMN map_json TEXT;
      INSERT INTO _inspector_schema_migrations (version, applied_at) VALUES (4, datetime('now'));
    `));
    // Guides store their walkthrough. Rows written earlier have none and play one built from their sections.
    if (version < 5) this.ctx.storage.transactionSync(() => this.ctx.storage.sql.exec(`
      ALTER TABLE inspector_guide_revisions ADD COLUMN walkthrough_json TEXT;
      INSERT INTO _inspector_schema_migrations (version, applied_at) VALUES (5, datetime('now'));
    `));
    // Journal phases, guide revisions and reviewer states record the workspace state they were written at: a phase its
    // `WorkspaceStatePin`, a guide its version and per-repository commits (`ChangeGuideState['repositories']`). Rows
    // written earlier, and in workspaces without a cloud copy, have none.
    if (version < 6) this.ctx.storage.transactionSync(() => this.ctx.storage.sql.exec(`
      ALTER TABLE inspector_journal_entries ADD COLUMN state_json TEXT;
      ALTER TABLE inspector_guide_revisions ADD COLUMN state_version INTEGER;
      ALTER TABLE inspector_guide_revisions ADD COLUMN state_commits TEXT;
      ALTER TABLE inspector_guide_reviewer_state ADD COLUMN state_version INTEGER;
      ALTER TABLE inspector_guide_reviewer_state ADD COLUMN state_commits TEXT;
      INSERT INTO _inspector_schema_migrations (version, applied_at) VALUES (6, datetime('now'));
    `));
    if (version < 7) this.ctx.storage.transactionSync(() => this.ctx.storage.sql.exec(`
      CREATE TABLE inspector_synced_traces (
        trace_id TEXT PRIMARY KEY,
        anchor_kind TEXT NOT NULL CHECK (anchor_kind IN ('commit', 'note')),
        anchor_key TEXT NOT NULL,
        source_cli TEXT NOT NULL,
        author_id TEXT NOT NULL,
        journal_entry_id TEXT,
        value_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX inspector_synced_traces_by_anchor ON inspector_synced_traces (anchor_kind, anchor_key, created_at);
      INSERT INTO _inspector_schema_migrations (version, applied_at) VALUES (7, datetime('now'));
    `));
  }

  /** Stores a trace, or its newer version from the same author. One author never replaces another's: a second author's
   * trace of the same commit or note is kept beside the first, under an id of its own. */
  async putSyncedTrace(identity: InspectorIdentity, raw: SyncedTraceRecord): Promise<SyncedTraceRecord> {
    const id = this.requireIdentity(identity);
    const parsed = syncedTraceRecordSchema.parse({ ...raw, projectId: id.projectId, spaceId: id.spaceId });
    const kept = (traceId: string) => this.ctx.storage.sql.exec<{ journal_entry_id: string | null; author_id: string }>(
      'SELECT journal_entry_id, author_id FROM inspector_synced_traces WHERE trace_id = ?', traceId,
    ).toArray()[0];
    const first = kept(parsed.id);
    const others = first !== undefined && first.author_id !== parsed.authorId;
    const record = others ? { ...parsed, id: `${parsed.id.slice(0, 90)}-${parsed.authorId.replace(/[^A-Za-z0-9]/gu, '').slice(-12)}` } : parsed;
    const existing = others ? kept(record.id) : first;
    const anchorKey = record.anchor.kind === 'commit' ? record.anchor.sha : record.anchor.noteId;
    const journalEntryId = record.journalEntryId ?? `trace-${record.id}`;
    const shortLabel = record.anchor.kind === 'commit' ? `Commit ${record.anchor.sha.slice(0, 7)} · ${record.anchor.message}` : `Note · ${record.anchor.label}`;
    const scrubNote = `${record.turns.length} turn${record.turns.length === 1 ? '' : 's'} synced (${record.scrubReceipt.scrubbedCount} scrubbed, ${record.scrubReceipt.droppedFileReads} file reads omitted)`;

    let storedJournalId = existing?.journal_entry_id ?? null;
    if (!storedJournalId) {
      const entry = this.appendJournalEntry({
        ...id,
        id: journalEntryId,
        kind: 'narrative',
        phase: 'code',
        title: shortLabel.slice(0, 200),
        body: `Synced from **${record.authorLabel}** (${record.authProof}). ${scrubNote}.`,
        outcome: record.turns.at(-1)?.assistant?.slice(0, 280) ?? null,
        decisions: [],
        evidence: [],
        createdBy: `${record.authorId}:${record.sourceCli}`.replace(/[^A-Za-z0-9._:-]/gu, '-'),
      });
      // Link phase_run_id to record.id so JournalSurface renders the direct "Open transcript ↗" action
      this.ctx.storage.sql.exec('UPDATE inspector_journal_entries SET phase_run_id = ? WHERE entry_id = ?', record.id, entry.id);
      storedJournalId = entry.id;
    }

    const stored: SyncedTraceRecord = { ...record, journalEntryId: storedJournalId };
    this.ctx.storage.sql.exec(
      `INSERT INTO inspector_synced_traces (trace_id, anchor_kind, anchor_key, source_cli, author_id, journal_entry_id, value_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(trace_id) DO UPDATE SET value_json = excluded.value_json, journal_entry_id = excluded.journal_entry_id, created_at = excluded.created_at`,
      stored.id,
      stored.anchor.kind,
      anchorKey,
      stored.sourceCli,
      stored.authorId,
      stored.journalEntryId,
      JSON.stringify(stored),
      stored.createdAt,
    );
    this.bump();
    return stored;
  }

  /** The newest traces, oldest first, each without its text but for the start of its first prompt and last answer: SQLite
   * leaves the turns out, so a list never holds a whole trace. */
  async listSyncedTraces(identity: InspectorIdentity, commitSha?: string): Promise<SyncedTraceListing[]> {
    this.requireIdentity(identity);
    const rows = this.ctx.storage.sql.exec<{ head: string; turns: number; first_prompt: string; last_assistant: string }>(
      `SELECT json_remove(value_json, '$.turns', '$.agentTrace') AS head, json_array_length(value_json, '$.turns') AS turns,
         substr(coalesce(json_extract(value_json, '$.turns[0].prompt'), ''), 1, ${TRACE_EXCERPT}) AS first_prompt,
         substr(coalesce(json_extract(value_json, '$.turns[#-1].assistant'), ''), 1, ${TRACE_EXCERPT}) AS last_assistant
       FROM inspector_synced_traces ${commitSha ? "WHERE anchor_kind = 'commit' AND anchor_key LIKE ?" : ''} ORDER BY created_at DESC LIMIT ${SYNCED_TRACES_LISTED}`,
      ...(commitSha ? [`${commitSha}%`] : []),
    ).toArray().reverse();
    return rows.map((row) => ({
      summary: syncedTraceSummarySchema.parse({ ...parseJson(z.looseObject({}), row.head), turnCount: row.turns }),
      firstPrompt: row.first_prompt, lastAssistant: row.last_assistant,
    }));
  }

  /** One trace whole, by its id, its Journal entry's id, or the start (7 or more characters) of its commit's hash. */
  async getSyncedTrace(identity: InspectorIdentity, trace: string): Promise<SyncedTraceRecord | null> {
    this.requireIdentity(identity);
    const commit = /^[a-f0-9]{7,64}$/u.test(trace) ? `${trace}%` : '';
    const [row] = this.ctx.storage.sql.exec<{ value_json: string }>(
      `SELECT value_json FROM inspector_synced_traces
       WHERE trace_id = ? OR journal_entry_id = ? OR (anchor_kind = 'commit' AND anchor_key LIKE ?)
       ORDER BY trace_id = ? DESC, created_at DESC LIMIT 1`,
      trace, trace, commit, trace,
    ).toArray();
    return row ? parseJson(syncedTraceRecordSchema, row.value_json) : null;
  }

  private migrateToSecond(version: number): void {
    if (version < 1) this.ctx.storage.sql.exec(`
      CREATE TABLE inspector_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        project_id TEXT NOT NULL,
        space_id TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 0)
      );
      CREATE TABLE inspector_goals (
        id INTEGER PRIMARY KEY CHECK (id = 1), goal_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision > 0),
        title TEXT NOT NULL, summary TEXT NOT NULL, phase TEXT NOT NULL CHECK (phase IN ('plan','code','review','ship')),
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL
      );
      CREATE TABLE inspector_goal_requirements (
        requirement_id TEXT PRIMARY KEY, ordinal INTEGER NOT NULL UNIQUE, title TEXT NOT NULL, description TEXT NOT NULL,
        required INTEGER NOT NULL CHECK (required IN (0,1)), status TEXT NOT NULL CHECK (status IN ('missing','review','accepted')),
        workflow_node_id TEXT, criterion_id TEXT
      );
      CREATE TABLE inspector_requirement_evidence (
        requirement_id TEXT NOT NULL, ordinal INTEGER NOT NULL, value_json TEXT NOT NULL,
        PRIMARY KEY (requirement_id, ordinal)
      );
      CREATE TABLE inspector_workflows (
        id INTEGER PRIMARY KEY CHECK (id = 1), document_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision > 0),
        title TEXT NOT NULL, description TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL
      );
      CREATE TABLE inspector_workflow_nodes (
        node_id TEXT PRIMARY KEY, ordinal INTEGER NOT NULL UNIQUE, kind TEXT NOT NULL CHECK (kind IN ('phase','artifact','gate')), value_json TEXT NOT NULL
      );
      CREATE TABLE inspector_workflow_edges (
        edge_id TEXT PRIMARY KEY, ordinal INTEGER NOT NULL UNIQUE, value_json TEXT NOT NULL
      );
      CREATE TABLE inspector_workflow_gate_waivers (
        waiver_id TEXT PRIMARY KEY, gate_id TEXT NOT NULL, reason TEXT NOT NULL, actor_id TEXT NOT NULL,
        actor_kind TEXT NOT NULL CHECK (actor_kind = 'human'), created_at TEXT NOT NULL
      );
      CREATE INDEX inspector_gate_waivers_by_gate ON inspector_workflow_gate_waivers (gate_id, created_at);
      CREATE TABLE inspector_rubrics (
        id INTEGER PRIMARY KEY CHECK (id = 1), document_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision > 0),
        title TEXT NOT NULL, description TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL
      );
      CREATE TABLE inspector_rubric_criteria (
        criterion_id TEXT PRIMARY KEY, ordinal INTEGER NOT NULL UNIQUE, value_json TEXT NOT NULL
      );
      CREATE TABLE inspector_rubric_judgments (
        judgment_id TEXT PRIMARY KEY, criterion_id TEXT NOT NULL, sequence INTEGER NOT NULL, rubric_revision INTEGER NOT NULL, value_json TEXT NOT NULL,
        UNIQUE (criterion_id, sequence)
      );
      CREATE INDEX inspector_judgments_by_criterion ON inspector_rubric_judgments (criterion_id, sequence);
      CREATE TABLE inspector_journal_entries (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, entry_id TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL CHECK (kind IN ('phase-start','phase-end','narrative','decision','artifact')),
        phase_run_id TEXT, phase TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, outcome TEXT,
        decisions_json TEXT NOT NULL, surprises_json TEXT NOT NULL, evidence_json TEXT NOT NULL,
        snapshot_json TEXT, delta_json TEXT, reverted_json TEXT, created_at TEXT NOT NULL, created_by TEXT NOT NULL
      );
      CREATE UNIQUE INDEX inspector_one_phase_start ON inspector_journal_entries (phase_run_id) WHERE kind = 'phase-start';
      CREATE UNIQUE INDEX inspector_one_phase_end ON inspector_journal_entries (phase_run_id) WHERE kind = 'phase-end';
      CREATE TABLE inspector_guide_revisions (
        revision INTEGER PRIMARY KEY, head_commit TEXT NOT NULL, base_ref TEXT NOT NULL, title TEXT NOT NULL, created_at TEXT NOT NULL, created_by TEXT NOT NULL
      );
      CREATE TABLE inspector_guide_sections (
        revision INTEGER NOT NULL, section_id TEXT NOT NULL, ordinal INTEGER NOT NULL, value_json TEXT NOT NULL,
        PRIMARY KEY (revision, section_id), UNIQUE (revision, ordinal)
      );
      CREATE TABLE inspector_guide_reviewer_state (
        revision INTEGER NOT NULL, head_commit TEXT NOT NULL, reviewer_id TEXT NOT NULL,
        decision TEXT NOT NULL CHECK (decision IN ('pending','approved','changes-requested')), note TEXT, updated_at TEXT NOT NULL,
        PRIMARY KEY (revision, reviewer_id)
      );
      CREATE TABLE inspector_guide_section_reads (
        revision INTEGER NOT NULL, reviewer_id TEXT NOT NULL, section_id TEXT NOT NULL, read_at TEXT NOT NULL,
        PRIMARY KEY (revision, reviewer_id, section_id)
      );
      CREATE TABLE inspector_review_threads (
        thread_id TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK (revision > 0), anchor_json TEXT NOT NULL,
        decision TEXT NOT NULL CHECK (decision IN ('pending','approved','changes-requested')),
        resolved INTEGER NOT NULL CHECK (resolved IN (0,1)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE inspector_review_messages (
        message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, sequence INTEGER NOT NULL, value_json TEXT NOT NULL,
        UNIQUE (thread_id, sequence)
      );
      CREATE INDEX inspector_messages_by_thread ON inspector_review_messages (thread_id, sequence);
      INSERT INTO _inspector_schema_migrations (version, applied_at) VALUES (1, datetime('now'));
    `);
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE inspector_workflow_gate_waivers_v2 (
          waiver_id TEXT PRIMARY KEY, gate_id TEXT NOT NULL, reason TEXT NOT NULL, actor_id TEXT NOT NULL,
          actor_kind TEXT NOT NULL CHECK (actor_kind IN ('human', 'client')), created_at TEXT NOT NULL
        );
        INSERT INTO inspector_workflow_gate_waivers_v2 SELECT waiver_id, gate_id, reason, actor_id, actor_kind, created_at FROM inspector_workflow_gate_waivers;
        DROP TABLE inspector_workflow_gate_waivers;
        ALTER TABLE inspector_workflow_gate_waivers_v2 RENAME TO inspector_workflow_gate_waivers;
        CREATE INDEX inspector_gate_waivers_by_gate ON inspector_workflow_gate_waivers (gate_id, created_at);
        INSERT INTO _inspector_schema_migrations (version, applied_at) VALUES (2, datetime('now'));
      `);
    });
  }

  private meta(): MetaRow | undefined {
    return this.ctx.storage.sql.exec<MetaRow>('SELECT project_id, space_id, revision FROM inspector_meta WHERE id = 1').toArray()[0];
  }

  /** The first call names the object's workspace; every later call must name the same one. Every read and write of the
   * record asks this first, so an object whose record is under its other name answers none (`ContextMove`). */
  private requireIdentity(input: InspectorIdentity): InspectorIdentity {
    this.move.assertHome(input);
    return this.bootstrap({ projectId: input.projectId, spaceId: input.spaceId });
  }

  private bump(): void {
    this.ctx.storage.sql.exec('UPDATE inspector_meta SET revision = revision + 1 WHERE id = 1');
  }

  private assertRevision(resource: string, expected: number, actual: number): void {
    if (expected !== actual) throw new InspectorConflictError(resource, expected, actual);
  }

  private goalRow(): GoalRow | undefined {
    return this.ctx.storage.sql.exec<GoalRow>('SELECT goal_id, revision, title, summary, phase, created_at, updated_at, updated_by FROM inspector_goals WHERE id = 1').toArray()[0];
  }

  private readGoal(identity: InspectorIdentity): GoalRecordView | null {
    const goal = this.goalRow();
    if (!goal) return null;
    const requirements = this.ctx.storage.sql.exec<RequirementRow>(
      'SELECT requirement_id, ordinal, title, description, required, status, workflow_node_id, criterion_id, acceptance_json FROM inspector_goal_requirements ORDER BY ordinal',
    ).toArray().map((requirement) => ({
      id: requirement.requirement_id,
      title: requirement.title,
      description: requirement.description,
      required: requirement.required === 1,
      status: requirement.status,
      workflowNodeId: requirement.workflow_node_id,
      criterionId: requirement.criterion_id,
      evidence: this.ctx.storage.sql.exec<EvidenceRow>('SELECT value_json FROM inspector_requirement_evidence WHERE requirement_id = ? ORDER BY ordinal', requirement.requirement_id)
        .toArray().map((row) => parseJson(evidenceReferenceSchema, row.value_json)),
      ...(requirement.acceptance_json === null ? {} : parseJson(requirementAcceptanceSchema, requirement.acceptance_json)),
    }));
    return goalRecordViewSchema.parse({
      ...identity,
      id: goal.goal_id,
      revision: goal.revision,
      title: goal.title,
      summary: goal.summary,
      phase: goal.phase,
      requirements,
      createdAt: goal.created_at,
      updatedAt: goal.updated_at,
      updatedBy: goal.updated_by,
    });
  }

  private workflowRow(): DocumentRow | undefined {
    return this.ctx.storage.sql.exec<DocumentRow>('SELECT document_id, revision, title, description, created_at, updated_at, updated_by FROM inspector_workflows WHERE id = 1').toArray()[0];
  }

  private readWorkflow(identity: InspectorIdentity): WorkflowView | null {
    const workflow = this.workflowRow();
    if (!workflow) return null;
    const goal = this.readGoal(identity);
    const requirements = new Map((goal?.requirements ?? []).map((requirement) => [requirement.id, requirement]));
    const nodes = this.ctx.storage.sql.exec<JsonOrdinalRow>('SELECT ordinal, value_json FROM inspector_workflow_nodes ORDER BY ordinal').toArray().map((row) => {
      const node = parseJson(workflowNodeSchema, row.value_json);
      if (node.kind !== 'gate') return node;
      const waivers = this.ctx.storage.sql.exec<WaiverRow>('SELECT waiver_id, reason, actor_id, actor_kind, created_at FROM inspector_workflow_gate_waivers WHERE gate_id = ? ORDER BY created_at, waiver_id', node.id)
        .toArray().map((waiver) => workflowGateWaiverSchema.parse({ id: waiver.waiver_id, reason: waiver.reason, actorId: waiver.actor_id, actorKind: waiver.actor_kind, createdAt: waiver.created_at }));
      const satisfied = node.requirementIds.every((id) => {
        const requirement = requirements.get(id);
        return requirement !== undefined && (!requirement.required || requirement.status === 'accepted');
      });
      return workflowNodeSchema.parse({ ...node, satisfied, passable: satisfied || waivers.length > 0, waivers });
    });
    const edges = this.ctx.storage.sql.exec<JsonOrdinalRow>('SELECT ordinal, value_json FROM inspector_workflow_edges ORDER BY ordinal').toArray().map((row) => JSON.parse(row.value_json));
    return workflowViewSchema.parse({
      ...identity,
      id: workflow.document_id,
      revision: workflow.revision,
      title: workflow.title,
      description: workflow.description,
      nodes,
      edges,
      createdAt: workflow.created_at,
      updatedAt: workflow.updated_at,
      updatedBy: workflow.updated_by,
    });
  }

  private rubricRow(): DocumentRow | undefined {
    return this.ctx.storage.sql.exec<DocumentRow>('SELECT document_id, revision, title, description, created_at, updated_at, updated_by FROM inspector_rubrics WHERE id = 1').toArray()[0];
  }

  private readRubric(identity: InspectorIdentity): RubricView | null {
    const rubric = this.rubricRow();
    if (!rubric) return null;
    const criteria = this.ctx.storage.sql.exec<JsonOrdinalRow>('SELECT ordinal, value_json FROM inspector_rubric_criteria ORDER BY ordinal').toArray().map((row) => {
      const criterion = putRubricInputSchema.shape.rubric.shape.criteria.element.parse(JSON.parse(row.value_json));
      const judgments = this.ctx.storage.sql.exec<JudgmentRow>('SELECT value_json FROM inspector_rubric_judgments WHERE criterion_id = ? ORDER BY sequence', criterion.id)
        .toArray().map((judgment) => parseJson(rubricJudgmentSchema, judgment.value_json));
      const latest = judgments.at(-1);
      return {
        ...criterion,
        status: latest === undefined ? 'pending' as const : latest.verdict === 'pass' ? 'passed' as const : 'failed' as const,
        judgments,
      };
    });
    return rubricViewSchema.parse({
      ...identity,
      id: rubric.document_id,
      revision: rubric.revision,
      title: rubric.title,
      description: rubric.description,
      criteria,
      createdAt: rubric.created_at,
      updatedAt: rubric.updated_at,
      updatedBy: rubric.updated_by,
    });
  }

  private openJournalPhase(): JournalRow | undefined {
    return this.ctx.storage.sql.exec<JournalRow>(`
      SELECT ${JOURNAL_COLUMNS}
      FROM inspector_journal_entries s
      WHERE s.kind = 'phase-start' AND NOT EXISTS (
        SELECT 1 FROM inspector_journal_entries e WHERE e.kind = 'phase-end' AND e.phase_run_id = s.phase_run_id
      )
      ORDER BY s.sequence DESC LIMIT 1
    `).toArray()[0];
  }

  private insertJournal(identity: InspectorIdentity, input: Omit<JournalEntryView, keyof InspectorIdentity | 'sequence' | 'createdAt'>): JournalEntryView {
    const row = this.ctx.storage.sql.exec<JournalRow>(
      `INSERT INTO inspector_journal_entries
        (entry_id, kind, phase_run_id, phase, title, body, outcome, decisions_json, surprises_json, evidence_json, snapshot_json, delta_json, reverted_json, created_at, created_by,
         citations_json, section_id, supersedes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${JOURNAL_COLUMNS}`,
      input.id, input.kind, input.phaseRunId, input.phase, input.title, input.body, input.outcome,
      JSON.stringify(input.decisions), JSON.stringify(input.surprises), JSON.stringify(input.evidence),
      input.snapshot === null ? null : JSON.stringify(input.snapshot), input.delta === null ? null : JSON.stringify(input.delta),
      input.reverted === null ? null : JSON.stringify(input.reverted), new Date().toISOString(), input.createdBy,
      input.citations === undefined ? null : JSON.stringify(input.citations), input.sectionId ?? null, input.supersedes ?? null,
    ).one();
    // Runs once the write's transaction has ended, and reads what it kept.
    this.ctx.waitUntil(Promise.resolve().then(() => this.reportJournal(identity)));
    return this.journalRecord(identity, row);
  }

  /** Sends the journal's newest entries to the account's index, where the project agent's board reads them, so the board
   * never wakes this object. A failed send is only logged: the next entry sends them again. */
  private async reportJournal(identity: InspectorIdentity): Promise<void> {
    const journal = this.ctx.storage.sql.exec<{ kind: string; title: string; created_at: string }>('SELECT kind, title, created_at FROM inspector_journal_entries ORDER BY sequence DESC LIMIT ?', BOARD_JOURNAL_ENTRIES).toArray()
      .map(row => ({ kind: row.kind, title: row.title.slice(0, 200), at: row.created_at }));
    try { await accountObject(this.env.USER_PROJECTS, this.env.ACCOUNT_ID).setWorkspaceJournal({ projectId: identity.projectId, workspaceId: identity.spaceId, journal }); }
    catch (error) { console.error(JSON.stringify({ event: 'workspace_journal_report_failed', workspaceId: identity.spaceId, error: error instanceof Error ? error.message : String(error) })); }
  }

  /** Sends the goal's title, its leading emoji and how many requirements are accepted and ready to accept to the
   * account's index, where the board's cards read them. A failed send is only logged: the next goal change sends it again. */
  private async reportGoal(identity: InspectorIdentity): Promise<void> {
    const goal = this.goalRow();
    const counts = this.ctx.storage.sql.exec<{ total: number; met: number | null; ready: number | null }>("SELECT COUNT(*) AS total, SUM(status = 'accepted') AS met, SUM(status = 'review') AS ready FROM inspector_goal_requirements").one();
    const lead = goal ? /^(\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*)\s*/u.exec(goal.title) : null;
    const head = goal ? { title: goal.title.slice(lead?.[0].length ?? 0).slice(0, 120), emoji: lead?.[1] ?? null, met: counts.met ?? 0, ready: counts.ready ?? 0, total: counts.total } : null;
    try { await acrossRelease(() => accountObject(this.env.USER_PROJECTS, this.env.ACCOUNT_ID).setWorkspaceGoal({ projectId: identity.projectId, workspaceId: identity.spaceId, goal: head })); }
    catch (error) { console.error(JSON.stringify({ event: 'workspace_goal_report_failed', workspaceId: identity.spaceId, error: error instanceof Error ? error.message : String(error) })); }
  }

  /** Sends the Review Guide's title to the account's index, where the Inbox names the review by it. A failed send is only
   * logged: the next revision sends it again. */
  private async reportGuide(identity: InspectorIdentity, title: string): Promise<void> {
    try { await acrossRelease(() => accountObject(this.env.USER_PROJECTS, this.env.ACCOUNT_ID).setWorkspaceGuide({ projectId: identity.projectId, workspaceId: identity.spaceId, title: title.slice(0, WORKSPACE_WORDS_MAX) })); }
    catch (error) { console.error(JSON.stringify({ event: 'workspace_guide_report_failed', workspaceId: identity.spaceId, error: error instanceof Error ? error.message : String(error) })); }
  }

  private journalRecord(identity: InspectorIdentity, row: JournalRow): JournalEntryView {
    return journalEntryViewSchema.parse({
      ...identity,
      id: row.entry_id,
      sequence: row.sequence,
      kind: row.kind,
      phaseRunId: row.phase_run_id,
      phase: row.phase,
      title: row.title,
      body: row.body,
      outcome: row.outcome,
      decisions: JSON.parse(row.decisions_json),
      surprises: JSON.parse(row.surprises_json),
      evidence: JSON.parse(row.evidence_json),
      snapshot: row.snapshot_json === null ? null : JSON.parse(row.snapshot_json),
      delta: row.delta_json === null ? null : JSON.parse(row.delta_json),
      reverted: row.reverted_json === null ? null : JSON.parse(row.reverted_json),
      createdAt: row.created_at,
      createdBy: row.created_by,
      ...(row.citations_json === null ? {} : { citations: JSON.parse(row.citations_json) }),
      ...(row.section_id === null ? {} : { sectionId: row.section_id }),
      ...(row.supersedes === null ? {} : { supersedes: row.supersedes }),
    });
  }

  private captureSnapshot(identity: InspectorIdentity, repository: { generation: number; headCommit: string }): JournalStateSnapshot {
    const goal = this.readGoal(identity);
    const workflow = this.readWorkflow(identity);
    const rubric = this.readRubric(identity);
    const evidenceIds = new Set<string>();
    for (const requirement of goal?.requirements ?? []) for (const evidence of requirement.evidence) evidenceIds.add(evidenceIdentity(evidence));
    for (const criterion of rubric?.criteria ?? []) {
      for (const evidence of criterion.evidence) evidenceIds.add(evidenceIdentity(evidence));
      for (const judgment of criterion.judgments) for (const evidence of judgment.evidence) evidenceIds.add(evidenceIdentity(evidence));
    }
    const requirementStatuses: Record<string, GoalRecordView['requirements'][number]['status']> = {};
    for (const requirement of goal?.requirements ?? []) requirementStatuses[requirement.id] = requirement.status;
    const workflowNodeStatuses: Record<string, string> = {};
    for (const node of workflow?.nodes ?? []) {
      workflowNodeStatuses[node.id] = node.kind === 'gate' ? (node.passable ? 'passable' : 'blocked') : node.status;
    }
    return {
      generation: repository.generation,
      headCommit: repository.headCommit,
      goalRevision: goal?.revision ?? null,
      requirementStatuses,
      workflowRevision: workflow?.revision ?? null,
      workflowNodeStatuses,
      rubricRevision: rubric?.revision ?? null,
      openReviewThreads: this.ctx.storage.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM inspector_review_threads WHERE resolved = 0').one().count,
      evidenceIds: [...evidenceIds],
      capturedAt: new Date().toISOString(),
    };
  }

  private latestGuideRow(): GuideRow | undefined {
    return this.ctx.storage.sql.exec<GuideRow>(`SELECT ${GUIDE_COLUMNS} FROM inspector_guide_revisions ORDER BY revision DESC LIMIT 1`).toArray()[0];
  }

  private requireGuideVersion(revision: number, headCommit: string): GuideRow {
    const latest = this.latestGuideRow();
    if (!latest) throw new InspectorStateError('Review Guide does not exist');
    this.assertRevision('change-guide', revision, latest.revision);
    if (latest.head_commit !== headCommit) throw new InspectorStateError('Review Guide approval target does not match the pinned HEAD');
    return latest;
  }

  private readChangeGuide(identity: InspectorIdentity, fold: (id: string) => string): ChangeGuideView | null {
    const guide = this.latestGuideRow();
    return guide ? this.guideView(identity, guide, fold) : null;
  }

  /**
   * Reviewer rows are keyed by the ID that wrote them: a device's before attribution named principals, the principal's
   * since. Rows whose IDs `fold` to one principal are one reviewer, who read every section any of them read; their
   * decision is the latest (by `updated_at`) that is not pending, else the latest pending one.
   */
  private guideView(identity: InspectorIdentity, guide: GuideRow, fold: (id: string) => string): ChangeGuideView {
    const sections = this.ctx.storage.sql.exec<JsonOrdinalRow>('SELECT ordinal, value_json FROM inspector_guide_sections WHERE revision = ? ORDER BY ordinal', guide.revision)
      .toArray().map((row) => JSON.parse(row.value_json));
    const reads = new Map<string, Set<string>>();
    for (const read of this.ctx.storage.sql.exec<ReadSectionRow>('SELECT reviewer_id, section_id FROM inspector_guide_section_reads WHERE revision = ? ORDER BY read_at, section_id', guide.revision).toArray()) {
      const reviewerId = fold(read.reviewer_id);
      reads.set(reviewerId, (reads.get(reviewerId) ?? new Set()).add(read.section_id));
    }
    const states = new Map<string, ReviewerStateRow>();
    for (const state of this.ctx.storage.sql.exec<ReviewerStateRow>('SELECT reviewer_id, decision, note, updated_at FROM inspector_guide_reviewer_state WHERE revision = ? ORDER BY updated_at', guide.revision).toArray()) {
      const reviewerId = fold(state.reviewer_id);
      const earlier = states.get(reviewerId);
      states.set(reviewerId, earlier && earlier.decision !== 'pending' && state.decision === 'pending' ? { ...earlier, updated_at: state.updated_at } : state);
    }
    const reviewerStates = [...states].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([reviewerId, state]) => ({
      reviewerId,
      revision: guide.revision,
      headCommit: guide.head_commit,
      readSectionIds: [...reads.get(reviewerId) ?? []],
      decision: state.decision,
      note: state.note,
      updatedAt: state.updated_at,
    }));
    return changeGuideViewSchema.parse({
      ...identity,
      revision: guide.revision,
      headCommit: guide.head_commit,
      baseRef: guide.base_ref,
      baseCommit: guide.base_commit,
      title: guide.title,
      sections,
      reviewerStates,
      createdAt: guide.created_at,
      createdBy: guide.created_by,
      ...(guide.intro === null ? {} : { intro: guide.intro }),
      ...(guide.captures_json === null ? {} : { captures: JSON.parse(guide.captures_json) }),
      ...(guide.map_json === null ? {} : { map: JSON.parse(guide.map_json) }),
      ...(guide.walkthrough_json === null ? {} : { walkthrough: JSON.parse(guide.walkthrough_json) }),
      ...guideState(guide),
    });
  }

  private threadRow(threadId: string): ThreadRow | undefined {
    return this.ctx.storage.sql.exec<ThreadRow>('SELECT thread_id, revision, anchor_json, decision, resolved, created_at, updated_at FROM inspector_review_threads WHERE thread_id = ?', threadId).toArray()[0];
  }

  private readThreads(identity: InspectorIdentity, context?: ReviewAnchorContext): ReviewThreadView[] {
    return this.ctx.storage.sql.exec<ThreadRow>('SELECT thread_id, revision, anchor_json, decision, resolved, created_at, updated_at FROM inspector_review_threads ORDER BY created_at, thread_id')
      .toArray().map((thread) => this.threadRecord(identity, thread, context));
  }

  private readThread(identity: InspectorIdentity, threadId: string, context?: ReviewAnchorContext): ReviewThreadView {
    const row = this.threadRow(threadId);
    if (!row) throw new InspectorStateError(`Review thread ${threadId} does not exist`);
    return this.threadRecord(identity, row, context);
  }

  private threadRecord(identity: InspectorIdentity, row: ThreadRow, context?: ReviewAnchorContext): ReviewThreadView {
    const anchor = parseJson(reviewAnchorSchema, row.anchor_json);
    const staleReason = reviewAnchorStaleReason(anchor, context);
    const messages = this.ctx.storage.sql.exec<MessageRow>('SELECT value_json FROM inspector_review_messages WHERE thread_id = ? ORDER BY sequence', row.thread_id)
      .toArray().map((message) => parseJson(reviewMessageViewSchema, message.value_json));
    return reviewThreadViewSchema.parse({
      ...identity,
      id: row.thread_id,
      revision: row.revision,
      anchor,
      anchorState: staleReason === null ? 'current' : 'stale',
      staleReason,
      decision: row.decision,
      resolved: row.resolved === 1,
      messages,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }
}

/** Every column of a journal row, in `JournalRow` order. */
const JOURNAL_COLUMNS = 'sequence, entry_id, kind, phase_run_id, phase, title, body, outcome, decisions_json, surprises_json, evidence_json, snapshot_json, delta_json, reverted_json, created_at, created_by, citations_json, section_id, supersedes';
/** Every column of a guide revision row, in `GuideRow` order. A worker before `state_version` and `state_commits` lists
 * none of them, so it reads rows that have them unchanged. */
const GUIDE_COLUMNS = 'revision, head_commit, base_ref, base_commit, title, created_at, created_by, intro, captures_json, map_json, walkthrough_json, state_version, state_commits';
const requirementAcceptanceSchema = goalRequirementSchema.pick({ acceptedBy: true, acceptedAt: true }).required();
/** A requirement whose acceptance a person recorded and that is no longer accepted. */
const REOPENED_ACCEPTANCE = JSON.stringify({ acceptedBy: null, acceptedAt: null });

/** A guide revision's recorded workspace state as its view's `state`; nothing for a revision that recorded none. */
function guideState(row: { state_version: number | null; state_commits: string | null }): { state?: ChangeGuideState } {
  if (row.state_version === null || row.state_commits === null) return {};
  return { state: changeGuideStateSchema.parse({ version: row.state_version, repositories: JSON.parse(row.state_commits) }) };
}

/** A write's input with the literal colours of the blocks in its strings as theme colours (`mapBlockColours`), as its
 * Markdown fields are stored. */
function withThemeColours(value: unknown): unknown {
  if (typeof value === 'string') return mapBlockColours(value);
  if (Array.isArray(value)) return value.map(withThemeColours);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withThemeColours(item)]));
}

/** The guide section with id `sectionId`; refused when the guide has none. */
function requireGuideSection(sections: readonly ChangeGuideSection[], sectionId: string): ChangeGuideSection {
  const section = sections.find((candidate) => candidate.id === sectionId);
  if (!section) throw new InspectorStateError(`Guide section ${sectionId} does not exist`);
  return section;
}

/** `others` with `section` placed at `position`; `others` holds every other section. */
function placeGuideSection(others: readonly ChangeGuideSection[], section: ChangeGuideSection, position: GuideSectionPosition): ChangeGuideSection[] {
  if (position === 'first') return [section, ...others];
  if (position === 'last') return [...others, section];
  if (position.after === section.id) throw new InspectorStateError(`Guide section ${section.id} cannot be placed after itself`);
  const at = others.findIndex((candidate) => candidate.id === position.after);
  if (at === -1) throw new InspectorStateError(`Guide section ${position.after} does not exist`);
  return others.toSpliced(at + 1, 0, section);
}

/** A Markdown field of a write, named by its path in the write's input. */
type MarkdownField = [string, string | null | undefined];

/** Rejects a write when a Markdown field holds an invalid gitspace-ui, svg or mermaid block, or a diagram field is not
 * exactly one block; each problem reads `<field path>: <issue path>: <message>`, after the problems already `found`. */
function assertMarkdownBlocks(fields: MarkdownField[], diagrams: MarkdownField[] = [], found: readonly string[] = []): void {
  const problems = [...found];
  for (const [field, markdown] of diagrams) {
    if (markdown === null || markdown === undefined) continue;
    const blocks = extractBlocks(markdown).length;
    if (blocks !== 1) problems.push(`${field}: holds ${blocks} blocks; a diagram is one gitspace-ui, svg or mermaid fence`);
  }
  for (const [field, markdown] of fields) {
    if (!markdown) continue;
    for (const issue of validateMarkdownBlocks(markdown)) problems.push(`${field}: ${issue.path}: ${issue.message}`);
  }
  if (problems.length > 0) throw new InspectorStateError(problems.join('\n'));
}

function parseJson<T>(schema: z.ZodType<T>, value: string): T {
  return schema.parse(JSON.parse(value));
}

function evidenceIdentity(evidence: EvidenceReference): string {
  switch (evidence.kind) {
    case 'artifact': return `artifact:${evidence.url}#${evidence.hash}`;
    case 'git': return `git:${evidence.commitId}:${evidence.path}:${evidence.blobId ?? ''}`;
    case 'command': return `command:${evidence.runId}`;
    case 'review-thread': return `review:${evidence.threadId}:${evidence.messageId ?? ''}`;
  }
}

export function computeJournalDelta(start: JournalStateSnapshot, end: JournalStateSnapshot): JournalDelta {
  const requirementsAdvanced: JournalDelta['requirementsAdvanced'] = [];
  for (const [id, to] of Object.entries(end.requirementStatuses)) {
    const from = start.requirementStatuses[id] ?? null;
    if (from !== to) requirementsAdvanced.push({ id, from, to });
  }
  const workflowNodesChanged: JournalDelta['workflowNodesChanged'] = [];
  for (const [id, to] of Object.entries(end.workflowNodeStatuses)) {
    const from = start.workflowNodeStatuses[id] ?? null;
    if (from !== to) workflowNodesChanged.push({ id, from, to });
  }
  const startEvidence = new Set(start.evidenceIds);
  const canonChanged: JournalDelta['canonChanged'] = [];
  if (start.goalRevision !== end.goalRevision) canonChanged.push('goal');
  if (start.workflowRevision !== end.workflowRevision) canonChanged.push('workflow');
  if (start.rubricRevision !== end.rubricRevision) canonChanged.push('rubric');
  return {
    requirementsAdvanced,
    evidenceAdded: end.evidenceIds.filter((id) => !startEvidence.has(id)),
    workflowNodesChanged,
    threadsResolved: Math.max(0, start.openReviewThreads - end.openReviewThreads),
    canonChanged,
    generationChanged: start.generation !== end.generation,
    headChanged: start.headCommit !== end.headCommit,
  };
}

/** A file, line or hunk anchor is stale once its head is no longer its repository's HEAD in `context`. An anchor without
 * a repository, or a context without per-repository heads, compares with the first repository's HEAD. */
function reviewAnchorStaleReason(anchor: z.infer<typeof reviewAnchorSchema>, context?: ReviewAnchorContext): string | null {
  if (!context || anchor.kind === 'workspace' || anchor.kind === 'artifact' || anchor.kind === 'plan-step') return null;
  const pinnedHead = anchor.kind === 'file' ? anchor.commitId : anchor.headCommit;
  if (anchor.repoId === undefined || context.repositories === undefined) {
    return pinnedHead === context.headCommit ? null : `Anchor HEAD ${pinnedHead} no longer matches ${context.headCommit}`;
  }
  const current = context.repositories[anchor.repoId];
  if (current === undefined) return `Repository ${anchor.repoId} has no HEAD in this workspace`;
  return pinnedHead === current ? null : `Anchor HEAD ${pinnedHead} no longer matches ${current}, the HEAD of repository ${anchor.repoId}`;
}
