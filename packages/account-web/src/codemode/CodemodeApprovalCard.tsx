import { useState, type ReactElement } from 'react';
import { questionState, RuntimeApprovalAnswerSchema, type RuntimeQuestion } from '@gitspace/protocol-runtime';
import { CodemodeAllowSchema, CodemodeExplanationSchema, type CodemodeAllow, type CodemodeExplanation } from '@gitspace/protocol/codemode-unit';
import { Badge, Button, useShape } from '@gitspace/ui';
import { z } from 'zod';
import { CLOSED_REASON, type QuestionCards } from '../QuestionCards.js';
import { rpcErrorMessage } from '../rpc-error-message.js';
import { CodemodeInspector } from './CodemodeInspector.js';

const SpaceApiCardArgsSchema = z.object({
  projectId: z.string(),
  spaceId: z.string(),
  versionHash: z.string(),
  previousCode: z.string().nullable().optional(),
  reason: z.string().optional(),
  apiUrl: z.string().optional(),
  oidcDiscoveryUrl: z.string().optional(),
  draft: z.object({
    description: z.string(),
    routes: z.array(z.string()).default([]),
    visibility: z.enum(['workspace', 'project']).default('workspace'),
    code: z.string(),
    allow: CodemodeAllowSchema,
    maxModelCalls: z.number().int().default(4),
    timeoutMs: z.number().int().default(15_000),
    explanation: CodemodeExplanationSchema.optional(),
  }),
});

const AutomationCardArgsSchema = z.object({
  projectId: z.string(),
  automationId: z.string(),
  revision: z.number().int(),
  name: z.string(),
  reason: z.string().optional(),
  asked: z.string().optional(),
  writesIn: z.string().optional(),
  /** An automation started the workspace whose agent proposed it, or messaged that agent. */
  automated: z.boolean().optional(),
  /** The approved automation this would change, by name, which goes on until then, and its script now. */
  changes: z.string().optional(),
  previousCode: z.string().nullable().optional(),
  action: z.object({
    kind: z.literal('codemode'),
    code: z.string(),
    allow: CodemodeAllowSchema,
    maxModelCalls: z.number().int().default(4),
    timeoutMs: z.number().int().default(15_000),
    explanation: CodemodeExplanationSchema.optional(),
  }),
});

/**
 * Inline Approval Card rendered directly in the chat stream for `space_api` and codemode `space_automations`
 * proposals. Surfaces `<CodemodeInspector>` (branching SVG graph, pseudocode, static verification, capability pills,
 * and script/diff) alongside Approve & activate, Request changes (with feedback note), and Decline — closing the
 * `RuntimeQuestion` (and its `Needs you` badge) and waking the agent automatically with the decision.
 */
export function CodemodeApprovalCard({ question, cards }: { question: RuntimeQuestion; cards: QuestionCards }): ReactElement | null {
  const shape = useShape();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [requestingChanges, setRequestingChanges] = useState(false);
  const [feedback, setFeedback] = useState('');

  const isSpaceApi = question.tool?.name === 'space_api';
  const parsedSpaceApi = isSpaceApi ? SpaceApiCardArgsSchema.safeParse(question.tool?.args) : null;
  const parsedAuto = !isSpaceApi ? AutomationCardArgsSchema.safeParse(question.tool?.args) : null;
  const spaceApiData = parsedSpaceApi?.success ? parsedSpaceApi.data : null;
  const autoData = parsedAuto?.success ? parsedAuto.data : null;

  if (!spaceApiData && !autoData) return null;

  const state = questionState(question);
  const open = state === 'open';
  const answered = RuntimeApprovalAnswerSchema.safeParse(question.answer);

  const title = spaceApiData
    ? `Space API proposal · ${spaceApiData.draft.description}`
    : autoData!.changes ? `New version of ${autoData!.changes}` : `Codemode automation proposal · ${autoData!.name}`;
  const subtitle = spaceApiData
    ? spaceApiData.reason ?? ''
    : autoData!.reason ?? autoData!.asked ?? '';
  const code = spaceApiData ? spaceApiData.draft.code : autoData!.action.code;
  const previousCode = (spaceApiData ?? autoData)?.previousCode ?? null;
  const allow: CodemodeAllow = spaceApiData ? spaceApiData.draft.allow : autoData!.action.allow;
  const maxModelCalls = spaceApiData ? spaceApiData.draft.maxModelCalls : autoData!.action.maxModelCalls;
  const timeoutMs = spaceApiData ? spaceApiData.draft.timeoutMs : autoData!.action.timeoutMs;
  const explanation: CodemodeExplanation | null = spaceApiData
    ? (spaceApiData.draft.explanation ?? null)
    : (autoData!.action.explanation ?? null);
  const versionHash = spaceApiData ? spaceApiData.versionHash : null;
  const routes = spaceApiData ? spaceApiData.draft.routes : [];

  const submit = async (approved: boolean, note: string | null) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await cards.answer(question.id, { approved, note });
    } catch (cause) {
      setError(rpcErrorMessage(cause, approved ? 'Approve proposal' : 'Respond to proposal'));
    } finally {
      setBusy(false);
    }
  };

  const badge = open
    ? <Badge size="compact" variant="dot" color="amber">Waiting for you</Badge>
    : answered.success
      ? answered.data.approved
        ? <Badge size="compact" variant="dot" color="green">Approved & active</Badge>
        : answered.data.note
          ? <Badge size="compact" variant="dot" color="amber">Changes requested</Badge>
          : <Badge size="compact" variant="dot" color="red">Declined</Badge>
      : question.closed
        ? <Badge size="compact" variant="dot" color="gray">{CLOSED_REASON[question.closed.reason]}</Badge>
        : null;

  return <section
    aria-label={isSpaceApi ? 'Space API approval card' : 'Codemode automation approval card'}
    data-codemode-approval={state}
    className={`relative w-full max-w-[760px] overflow-hidden border ${open ? 'border-amber-500/40' : 'border-border'} bg-card ${shape.container}`}
  >
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3 sm:px-5">
      <div className="flex min-w-0 flex-col gap-0.5">
        <strong className="text-body font-semibold text-foreground [overflow-wrap:anywhere]">{title}</strong>
        {subtitle ? <span className="text-caption text-muted-foreground [overflow-wrap:anywhere]">{subtitle}</span> : null}
        {autoData?.changes ? <span className="text-caption text-muted-foreground">The approved one goes on until you use this.</span> : null}
        {autoData?.automated ? <span className="text-caption text-foreground">An automation started or messages this agent, so what it read may come from outside.</span> : null}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        {routes.map(route => <Badge key={route} size="compact" color="gray">{route}</Badge>)}
        {badge}
      </div>
    </div>

    <div className="flex flex-col gap-3 px-4 py-3 sm:px-5">
      <CodemodeInspector
        code={code}
        previousCode={previousCode}
        allow={allow}
        workspace={autoData?.writesIn}
        maxModelCalls={maxModelCalls}
        timeoutMs={timeoutMs}
        explanation={explanation}
        versionHash={versionHash}
        busy={busy}
      />

      {answered.success && answered.data.note ? <p className="rounded border border-border bg-surface-1 px-3 py-2 text-caption text-foreground [overflow-wrap:anywhere]">
        <strong className="font-medium text-muted-foreground">Feedback: </strong>{answered.data.note}
      </p> : null}

      {error ? <p role="alert" className="text-caption text-destructive [overflow-wrap:anywhere]">{error}</p> : null}

      {open && requestingChanges ? <div className="flex flex-col gap-2 rounded border border-border bg-surface-1 p-3">
        <label className="text-caption font-medium text-foreground">What should the agent change before re-proposing?</label>
        <textarea
          aria-label="Requested changes"
          rows={3}
          value={feedback}
          onChange={e => setFeedback(e.currentTarget.value)}
          placeholder="e.g. Restrict routes to /judge-diff and /qa-answer, and cap maxModelCalls to 4."
          className={`${shape.input} w-full resize-y border border-border bg-surface-2 p-2 text-body text-foreground outline-none focus-visible:ring-1`}
        />
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" size="compact" type="button" disabled={busy} onClick={() => setRequestingChanges(false)}>Cancel</Button>
          <Button variant="secondary" size="compact" type="button" disabled={busy || !feedback.trim()} onClick={() => void submit(false, feedback.trim())}>Send feedback to agent</Button>
        </div>
      </div> : null}
    </div>

    {open && !requestingChanges ? <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-4 py-2.5 sm:px-5">
      <Button variant="ghost" size="sm" type="button" disabled={busy} onClick={() => void submit(false, null)}>Decline</Button>
      <Button variant="secondary" size="sm" type="button" disabled={busy} onClick={() => setRequestingChanges(true)}>Request changes</Button>
      <Button variant="primary" size="sm" type="button" disabled={busy} onClick={() => void submit(true, null)}>
        {isSpaceApi ? 'Approve & activate' : autoData?.changes ? 'Use this version' : 'Approve & switch on'}
      </Button>
    </div> : null}
  </section>;
}
