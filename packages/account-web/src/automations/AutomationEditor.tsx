import { Button, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DropdownContent, DropdownMenu, DropdownTrigger, MenuItem, Select, SelectTrigger, Switch, useShape } from '@gitspace/ui';
import { Trash01 } from '@untitledui/icons';
import { useEffect, useRef, useState, type ReactElement } from 'react';
import { useResultQuery } from 'result-rpc/react';
import { AUTOMATION_EVENT_ACTIONS, AUTOMATION_EVENT_LABEL, AUTOMATION_GITHUB_EVENTS, AUTOMATION_MODES, AUTOMATION_START_LABELS, AUTOMATION_START_MODES, AUTOMATION_WATCH_EVERY_LABEL, AUTOMATION_WATCH_LABEL, automationAuthorEvents, automationConditionKinds, automationErrors, automationFields, describeAutomationSchedule, nextAutomationRunAt, parseAutomationSchedule, unknownAutomationPlaceholders, type AutomationAction, type AutomationCondition, type AutomationDraft, type AutomationGitHub, type AutomationMode, type AutomationRunView, type AutomationTest, type AutomationTrigger, type AutomationTriggerKind, type AutomationWatchEvery, type AutomationWatchOn, type AutomationView } from '@gitspace/protocol/automations-contract';
import { describeBoardCondition, type BoardCondition } from '@gitspace/protocol/board-watch';
import { WORKSPACE_STATES, WORKSPACE_STATE_TEXT, type BoardState } from '@gitspace/protocol-runtime/workspace-board';
import { roleLabel } from '@gitspace/protocol/inference-profiles';
import { analyzeCodemodeScript, type CodemodeAllow } from '@gitspace/protocol/codemode-unit';
import { CodemodeInspector } from '../codemode/CodemodeInspector.js';
import { formatRelativeTime } from '../relative-time.js';
import { rpcClient } from '../rpc-client.js';
import { rpcErrorMessage } from '../rpc-error-message.js';
import { AuthorSection, Code, ConditionRow } from './AutomationConditions.js';
import { CheckList, TestResults } from './AutomationRuns.js';
import { type AutomationWorkspace } from './AutomationsPage.js';
import { Field, TextInput, options } from './automation-fields.js';
import { ACTION_LABEL, type ActionKind, type AuthorCondition, BUSY_OPTIONS, CONDITION_LABEL, DEFAULT_ROLE, DELIVERY_OPTIONS, EVENT_NOUN, type EventChoice, type FilterCondition, LABEL_MODE, MINUTES, MODE_LABEL, NEW_AUTOMATION_CRON, NEW_EVENT, PHASE_ACTIONS, PRESET_LABEL, PlayGlyph, PlusGlyph, RECENT_EVENTS, RECORDED_EVENT_LIMIT, SCHEDULE_PRESETS, type ScheduleChoice, TRIGGER_ACTIONS, TRIGGER_KINDS, TRIGGER_NOUN, TRIGGER_OPTION_LABEL, TestGlyph, WATCH_EVERY, WATCH_NOUN, WATCH_ONS, WEEKDAYS, conditionPhrase, formatUtc, missingValues, newCondition, phasesLabel, scheduleChoice, scheduleCron, settle, subjectNoun, twoDigits } from './automation-formatters.js';

type EditorField = 'name' | 'cron' | 'events' | 'board' | 'conditions' | 'action' | 'mode' | 'role' | 'workspace' | 'instruction';
/** The `field` an `automationInvalid` error names, mapped to the editor control that shows it. */
const INVALID_FIELD: Record<string, EditorField> = {
  'trigger.workspaceIds': 'board',
  name: 'name', 'trigger.cron': 'cron', 'trigger.events': 'events', conditions: 'conditions', 'action.kind': 'action', 'action.mode': 'mode', 'action.role': 'role', 'action.workspaceId': 'workspace', 'action.instruction': 'instruction',
};

function editorFailure(cause: unknown, key: string, operation: string): { key: string; field: EditorField | null; message: string } {
  if (automationErrors.automationInvalid.is(cause)) return { key, field: INVALID_FIELD[cause.data.field] ?? null, message: cause.data.message };
  return { key, field: null, message: rpcErrorMessage(cause, operation) };
}

export function AutomationEditor({ projectId, mayEnable, workspaces, github, modelRoles, source, testFirst, now, onCancel, onSaved, onRan }: {
  projectId: string; /** Whether the viewer may switch this project's automations on. */ mayEnable: boolean;
  workspaces: readonly AutomationWorkspace[]; github: AutomationGitHub; modelRoles: readonly string[]; source: AutomationView | null; testFirst: boolean; now: number;
  onCancel(): void; onSaved(): Promise<void>; onRan(run: AutomationRunView): Promise<void>;
}): ReactElement {
  const shape = useShape();
  const proposal = source?.proposal ?? null;
  const bot = github.bot ?? 'the GitSpace bot';
  const initialTrigger = source?.trigger.kind ?? (github.repository === null ? 'schedule' : 'github');
  const [name, setName] = useState(source?.name ?? '');
  const [triggerKind, setTriggerKind] = useState<AutomationTriggerKind>(initialTrigger);
  const [schedule, setSchedule] = useState<ScheduleChoice>(() => scheduleChoice(source?.trigger.kind === 'schedule' ? source.trigger.cron : NEW_AUTOMATION_CRON));
  const [events, setEvents] = useState<readonly EventChoice[]>(source?.trigger.kind === 'github' ? source.trigger.events : [NEW_EVENT]);
  const watchSource = source?.trigger.kind === 'watch' ? source.trigger : null;
  /** Blank watches this project's repository, or its upstream parent when it is a fork. */
  const [watchRepository, setWatchRepository] = useState(watchSource?.repository ?? '');
  const [watchOn, setWatchOn] = useState<AutomationWatchOn>(watchSource?.on ?? 'release');
  const [watchEvery, setWatchEvery] = useState<AutomationWatchEvery>(watchSource?.every ?? 'daily');
  const webhookSource = source?.trigger.kind === 'webhook' ? source.trigger : null;
  const [webhookAuth, setWebhookAuth] = useState<'hmac-sha256' | 'oidc-or-hmac'>(webhookSource?.auth ?? 'hmac-sha256');
  const [webhookSecretName, setWebhookSecretName] = useState(webhookSource?.secretName ?? '');
  const [webhookSignatureHeader, setWebhookSignatureHeader] = useState(webhookSource?.signatureHeader ?? 'x-gitspace-signature-256');
  const boardSource = source?.trigger.kind === 'board' ? source.trigger : null;
  const [boardKind, setBoardKind] = useState<BoardCondition['kind']>(boardSource?.on.kind ?? 'state');
  const [boardStates, setBoardStates] = useState<readonly BoardState[]>(boardSource?.on.kind === 'state' ? boardSource.on.states : ['question']);
  const [boardPhases, setBoardPhases] = useState<readonly AutomationMode[]>(boardSource?.on.kind === 'phase' ? boardSource.on.phases : ['review']);
  /** The workspaces it watches; null: every one. */
  const [boardWorkspaces, setBoardWorkspaces] = useState<readonly string[] | null>(boardSource?.workspaceIds ?? null);
  const [conditions, setConditions] = useState<readonly AutomationCondition[]>(source?.conditions ?? []);
  const [actionKind, setActionKind] = useState<ActionKind>(source?.action.kind ?? (TRIGGER_ACTIONS[initialTrigger].includes('startWorkspace') ? 'startWorkspace' : 'messageProjectAgent'));
  const [mode, setMode] = useState<AutomationMode | null>(source?.action.kind === 'startWorkspace' ? source.action.mode : initialTrigger === 'label' ? null : 'review');
  const [role, setRole] = useState(source?.action.kind === 'startWorkspace' ? source.action.role ?? DEFAULT_ROLE : DEFAULT_ROLE);
  const [wake, setWake] = useState(source?.action.kind === 'sendToLinked' ? source.action.wake : true);
  const [orProjectAgent, setOrProjectAgent] = useState(source?.action.kind === 'sendToLinked' ? source.action.orProjectAgent : false);
  const [workspaceId, setWorkspaceId] = useState(source?.action.kind === 'messageWorkspace' ? source.action.workspaceId : '');
  const [when, setWhen] = useState(source !== null && 'when' in source.action ? source.action.when : 'steer');
  const [instruction, setInstruction] = useState(source && 'instruction' in source.action ? source.action.instruction : '');
  const defaultCodemodeCode = 'export async function onEvent(event, state, ctx) {\n  return { state: state ?? {}, action: null, summary: "No-op" };\n}\n';
  const [codemodeCode, setCodemodeCode] = useState(source?.action.kind === 'codemode' ? source.action.code : defaultCodemodeCode);
  const [codemodeAllow, setCodemodeAllow] = useState<CodemodeAllow>(
    source?.action.kind === 'codemode'
      ? source.action.allow
      : { models: 'judge', webSearch: false, webFetch: false, generateImage: false, artifacts: 'none', github: 'read', workspaces: 'wake' },
  );
  const [codemodeMaxCalls, setCodemodeMaxCalls] = useState(source?.action.kind === 'codemode' ? source.action.maxModelCalls : 4);
  const [codemodeTimeoutMs, setCodemodeTimeoutMs] = useState(source?.action.kind === 'codemode' ? source.action.timeoutMs : 15_000);
  const codemodeExplanation = source?.action.kind === 'codemode' ? source.action.explanation : undefined;
  /** Null: every phase. */
  const [phases, setPhases] = useState<readonly AutomationMode[] | null>(source?.phases ?? null);
  const [deliveryChoice, setDeliveryChoice] = useState<string | null>(null);
  const [attempted, setAttempted] = useState(false);
  const [pending, setPending] = useState<'save' | 'test' | 'run' | null>(null);
  const [failure, setFailure] = useState<{ key: string; field: EditorField | null; message: string } | null>(null);
  const [tested, setTested] = useState<{ key: string; deliveryId: string | null; value: AutomationTest } | null>(null);
  const instructionRef = useRef<HTMLTextAreaElement>(null);
  const instructionFocused = useRef(false);
  const caret = useRef<number | null>(null);
  const testSection = useRef<HTMLElement>(null);
  const testButton = useRef<HTMLButtonElement>(null);
  const eventTrigger = triggerKind === 'github' || triggerKind === 'label';
  const recordedQuery = useResultQuery(rpcClient.automations.events, { projectId, limit: RECORDED_EVENT_LIMIT }, { enabled: eventTrigger });
  const recorded = eventTrigger && recordedQuery.state === 'success' ? recordedQuery.value : [];

  useEffect(() => {
    const element = instructionRef.current;
    if (caret.current === null || !element) return;
    element.focus();
    element.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  }, [instruction]);

  // Opened from a card's Test with a past event: the dialog's first focus lands on Test, with its section in view.
  useEffect(() => {
    if (!testFirst) return;
    testButton.current?.focus();
    testSection.current?.scrollIntoView({ block: 'nearest' });
  }, [testFirst]);

  const cron = scheduleCron(schedule);
  const parsed = triggerKind === 'schedule' ? parseAutomationSchedule(cron) : null;
  const cronError = parsed && 'error' in parsed ? parsed.error : null;
  const boardCondition: BoardCondition = boardKind === 'state' ? { kind: 'state', states: [...boardStates] } : { kind: 'phase', phases: [...boardPhases] };
  const trigger: AutomationTrigger = triggerKind === 'github' ? { kind: 'github', events: events.map(entry => ({ event: entry.event, actions: [...entry.actions] })) }
    : triggerKind === 'watch' ? { kind: 'watch', repository: watchRepository.trim() || null, on: watchOn, every: watchEvery }
    : triggerKind === 'webhook' ? { kind: 'webhook', auth: webhookAuth, ...(webhookSecretName.trim() ? { secretName: webhookSecretName.trim() } : {}), signatureHeader: webhookSignatureHeader.trim() || 'x-gitspace-signature-256' }
    : triggerKind === 'board' ? { kind: 'board', on: boardCondition, workspaceIds: boardWorkspaces === null ? null : [...boardWorkspaces] }
    : triggerKind === 'label' ? { kind: 'label' } : triggerKind === 'schedule' ? { kind: 'schedule', cron } : { kind: 'manual' };
  const offered = automationConditionKinds(trigger);
  // Conditions the chosen events do not offer stay out of the draft.
  const shownConditions = conditions.filter(condition => offered.includes(condition.kind));
  const filters = shownConditions.filter((condition): condition is FilterCondition => condition.kind !== 'people' && condition.kind !== 'bots');
  const authorEvents = automationAuthorEvents(trigger);
  const authorsQuery = useResultQuery(rpcClient.automations.authors, { projectId, events: [...authorEvents] }, { enabled: offered.includes('people') && authorEvents.length > 0 });
  const authors = offered.includes('people') && authorsQuery.state === 'success' ? authorsQuery.value : { people: [], bots: [] };
  const action: AutomationAction = actionKind === 'messageWorkspace' ? { kind: 'messageWorkspace', workspaceId, instruction, when }
    : actionKind === 'startWorkspace' ? { kind: 'startWorkspace', mode, ...(role === DEFAULT_ROLE ? {} : { role }), instruction }
      : actionKind === 'sendToLinked' ? { kind: 'sendToLinked', wake, orProjectAgent, instruction, when }
        : actionKind === 'codemode' ? { kind: 'codemode', code: codemodeCode, allow: codemodeAllow, maxModelCalls: codemodeMaxCalls, timeoutMs: codemodeTimeoutMs, ...(codemodeExplanation ? { explanation: codemodeExplanation } : {}) }
          : { kind: 'messageProjectAgent', instruction, when };
  // A notice that goes to no agent meets no running turn.
  const messagesAgent = actionKind === 'messageWorkspace' || actionKind === 'messageProjectAgent' || (actionKind === 'sendToLinked' && (wake || orProjectAgent));
  // A new automation, or a proposal edited here, is switched on when saved by someone who may switch it on, else saved
  // off. Phases apply only to an action that reaches a workspace by phase.
  const draft: AutomationDraft = { name: name.trim(), trigger, conditions: shownConditions, action, enabled: source === null || proposal !== null ? mayEnable : source.enabled, ...(phases && PHASE_ACTIONS.includes(actionKind) ? { phases: [...phases] } : {}) };
  const key = JSON.stringify(draft);
  const savedKey = useRef(key).current;
  const unknown = actionKind === 'codemode' ? [] : unknownAutomationPlaceholders(instruction, trigger);
  const codemodeAnalysis = actionKind === 'codemode' ? analyzeCodemodeScript(codemodeCode, codemodeAllow) : null;
  const missingActions = triggerKind === 'github' ? events.filter(entry => AUTOMATION_EVENT_ACTIONS[entry.event].length > 0 && entry.actions.length === 0) : [];
  const emptyConditions = shownConditions.filter(missingValues);
  const boardMissing = triggerKind !== 'board' ? null
    : (boardKind === 'state' ? boardStates : boardPhases).length === 0 ? `Choose at least one ${boardKind}.`
      : boardWorkspaces?.length === 0 ? 'Choose at least one workspace, or watch every workspace.' : null;
  const incomplete = !draft.name || cronError !== null || missingActions.length > 0 || emptyConditions.length > 0 || boardMissing !== null || (triggerKind === 'webhook' && webhookAuth === 'hmac-sha256' && !webhookSecretName.trim()) || (actionKind === 'messageWorkspace' && !workspaceId) || (actionKind === 'codemode' ? !codemodeCode.trim() || !(codemodeAnalysis?.ok ?? false) : !instruction.trim() || unknown.length > 0);
  const errors: Partial<Record<EditorField, string>> = {};
  if (attempted && !draft.name) errors.name = 'Name the automation.';
  if (cronError) errors.cron = cronError;
  if (attempted && missingActions.length) errors.events = `Choose at least one action for ${missingActions.map(entry => AUTOMATION_EVENT_LABEL[entry.event].toLowerCase()).join(' and ')}.`;
  if (attempted && actionKind === 'messageWorkspace' && !workspaceId) errors.workspace = 'Choose the workspace to message.';
  if (attempted && boardMissing) errors.board = boardMissing;
  if (unknown.length) errors.instruction = `${unknown.map(path => `{{${path}}}`).join(', ')} ${unknown.length === 1 ? 'is not a field' : 'are not fields'} of ${TRIGGER_NOUN[triggerKind]}. Insert a field to see the ones it has.`;
  else if (attempted && !instruction.trim()) errors.instruction = 'Write what the agent should do.';
  if (failure?.key === key && failure.field) errors[failure.field] = failure.message;
  const formError = failure?.key === key && failure.field === null ? failure.message : null;

  const choices = workspaces.filter(workspace => workspace.active || workspace.id === workspaceId);
  const nextRun = triggerKind === 'schedule' && cronError === null ? new Date(nextAutomationRunAt(cron, now)) : null;
  const unusedConditions = offered.filter(kind => kind !== 'people' && kind !== 'bots' && !shownConditions.some(condition => condition.kind === kind));
  const completeConditions = shownConditions.filter(condition => !missingValues(condition));
  const [onlyEvent] = events;
  const conditionsReadback = `Runs for ${triggerKind === 'watch' ? WATCH_NOUN[watchOn] : events.length === 1 && onlyEvent ? EVENT_NOUN[onlyEvent.event] : 'events'}${completeConditions.length ? ` ${completeConditions.map(condition => conditionPhrase(condition, bot)).join(', ')}` : ' of every kind'}.`;
  const modeChoices = [...(triggerKind === 'label' ? [{ value: LABEL_MODE, label: 'The label\'s mode' }] : []), ...AUTOMATION_START_MODES.map(entry => ({ value: entry, label: MODE_LABEL[entry] }))];
  // A saved role the profile no longer offers stays chosen until changed; saving it is refused.
  const roleChoices = [...modelRoles, ...(modelRoles.includes(role) ? [] : [role])].map(entry => ({ value: entry, label: roleLabel(entry) }));

  const chosenDelivery = deliveryChoice ?? recorded[0]?.deliveryId ?? RECENT_EVENTS;
  const delivery = eventTrigger && chosenDelivery !== RECENT_EVENTS ? chosenDelivery : null;
  const shownTest = tested?.key === key && tested.deliveryId === delivery ? tested : null;
  const [firstResult] = shownTest?.value.results ?? [];
  const saved = source !== null && proposal === null && key === savedKey;
  const canRun = saved && shownTest !== null && shownTest.deliveryId !== null && firstResult?.runs === true;

  const chooseTrigger = (value: string): void => {
    const kind = TRIGGER_KINDS.find(entry => entry === value);
    if (!kind) return;
    setTriggerKind(kind);
    if (!TRIGGER_ACTIONS[kind].includes(actionKind)) setActionKind('messageProjectAgent');
    if (kind === 'label') setMode(null);
    else if (mode === null) setMode('review');
  };
  const chooseEvent = (index: number, value: string): void => {
    const event = AUTOMATION_GITHUB_EVENTS.find(entry => entry === value);
    if (!event) return;
    setEvents(current => current.map((entry, at) => at === index ? { event, actions: AUTOMATION_EVENT_ACTIONS[event].slice(0, 1) } : entry));
  };
  const toggleAction = (index: number, action: string): void => setEvents(current => current.map((entry, at) => at === index
    ? { ...entry, actions: AUTOMATION_EVENT_ACTIONS[entry.event].filter(known => known === action ? !entry.actions.includes(action) : entry.actions.includes(known)) }
    : entry));
  const addEvent = (): void => {
    const event = AUTOMATION_GITHUB_EVENTS.find(entry => !events.some(chosen => chosen.event === entry));
    if (event) setEvents(current => [...current, { event, actions: AUTOMATION_EVENT_ACTIONS[event].slice(0, 1) }]);
  };
  /** Every phase pressed off one at a time; the last phase stays, and all four read as every phase. */
  const togglePhase = (phase: AutomationMode): void => {
    const chosen = phases ?? AUTOMATION_MODES;
    const next = AUTOMATION_MODES.filter(entry => entry === phase ? !chosen.includes(entry) : chosen.includes(entry));
    if (next.length) setPhases(next.length === AUTOMATION_MODES.length ? null : next);
  };

  const insertField = (path: string): void => {
    const token = `{{${path}}}`;
    const element = instructionRef.current;
    const start = element && instructionFocused.current ? element.selectionStart : instruction.length;
    const end = element && instructionFocused.current ? element.selectionEnd : instruction.length;
    caret.current = start + token.length;
    setInstruction(`${instruction.slice(0, start)}${token}${instruction.slice(end)}`);
  };

  const save = async (): Promise<void> => {
    setAttempted(true);
    if (incomplete || pending) return;
    setPending('save');
    try {
      await (source
        ? settle(rpcClient.automations.update({ projectId, automationId: source.id, draft }))
        : settle(rpcClient.automations.create({ projectId, draft })));
      await onSaved();
    } catch (cause) {
      setFailure(editorFailure(cause, key, 'Save automation'));
    } finally {
      setPending(null);
    }
  };

  const test = async (): Promise<void> => {
    if (pending) return;
    setPending('test');
    try {
      const value = await settle(rpcClient.automations.test(delivery === null ? { projectId, draft } : { projectId, draft, deliveryId: delivery }));
      setTested({ key, deliveryId: delivery, value });
      setFailure(null);
    } catch (cause) {
      setFailure(editorFailure(cause, key, 'Test automation'));
    } finally {
      setPending(null);
    }
  };

  const runIt = async (): Promise<void> => {
    if (pending || !source || !canRun || delivery === null) return;
    setPending('run');
    try {
      await onRan(await settle(rpcClient.automations.runOnEvent({ projectId, automationId: source.id, deliveryId: delivery })));
    } catch (cause) {
      setFailure(editorFailure(cause, key, 'Run it'));
    } finally {
      setPending(null);
    }
  };

  const setPreset = (value: string): void => {
    const preset = SCHEDULE_PRESETS.find(entry => entry === value);
    if (!preset) return;
    setSchedule(current => ({ ...current, preset, custom: preset === 'custom' && current.preset !== 'custom' ? scheduleCron(current) : current.custom }));
  };
  const setClock = (value: string): void => {
    const match = /^(\d{2}):(\d{2})$/u.exec(value);
    if (!match) return;
    setSchedule(current => ({ ...current, hour: Number(match[1]), minute: Number(match[2]) }));
  };
  const clock = `${twoDigits(schedule.hour)}:${twoDigits(schedule.minute)}`;

  return <>
    <DialogHeader>
      <DialogTitle>{proposal ? 'Edit the proposal' : source ? 'Edit automation' : 'New automation'}</DialogTitle>
      <DialogDescription>{proposal ? mayEnable ? 'Saving switches it on.' : 'Saving keeps it switched off.' : 'When something happens in this project, start a workspace for it, send it to the workspace linked to it, or message an agent.'}</DialogDescription>
    </DialogHeader>
    <form id="automation-editor" noValidate className="flex min-w-0 flex-col gap-5" onSubmit={event => { event.preventDefault(); void save(); }}>
      <Field label="Name" error={errors.name}><TextInput label="Name" value={name} onChange={setName} invalid={errors.name !== undefined} placeholder="Review pull requests" /></Field>

      <section aria-label="When" className="flex min-w-0 flex-col gap-3">
        <strong className="text-body font-semibold">When</strong>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Trigger"><Select value={triggerKind} onValueChange={chooseTrigger}>
            <SelectTrigger aria-label="Trigger" />{options(TRIGGER_KINDS.map(kind => ({ value: kind, label: TRIGGER_OPTION_LABEL[kind] })))}
          </Select></Field>
          {triggerKind === 'schedule' ? <Field label="Repeats"><Select value={schedule.preset} onValueChange={setPreset}>
            <SelectTrigger aria-label="Repeats" />{options(SCHEDULE_PRESETS.map(preset => ({ value: preset, label: PRESET_LABEL[preset] })))}
          </Select></Field> : null}
          {triggerKind === 'label' ? <Field label="Labels"><span className={`${shape.input} min-h-9 border border-border bg-surface-2 px-2 py-2 font-mono text-caption`}>{Object.keys(AUTOMATION_START_LABELS).join(', ')}</span></Field> : null}
        </div>
        {triggerKind === 'github' ? <>
          <ul aria-label="Events" className="flex flex-col gap-3">
            {events.map((entry, index) => {
              const label = AUTOMATION_EVENT_LABEL[entry.event];
              const actions = AUTOMATION_EVENT_ACTIONS[entry.event];
              return <li key={entry.event} className="flex min-w-0 flex-col gap-2">
                <div className="flex items-end gap-2">
                  <div className="min-w-0 flex-1 sm:max-w-[calc(50%-0.375rem)]"><Field label="Event"><Select value={entry.event} onValueChange={value => chooseEvent(index, value)}>
                    <SelectTrigger aria-label={`Event ${index + 1}`} />{options(AUTOMATION_GITHUB_EVENTS.filter(event => event === entry.event || !events.some(other => other.event === event)).map(event => ({ value: event, label: AUTOMATION_EVENT_LABEL[event] })))}
                  </Select></Field></div>
                  {events.length > 1 ? <Button variant="ghost" size="icon" type="button" aria-label={`Remove ${label}`} onClick={() => setEvents(current => current.filter((_, at) => at !== index))}><Trash01 width={14} height={14} strokeWidth={1.5} /></Button> : null}
                </div>
                {actions.length ? <div role="group" aria-label={`${label} actions`} className="flex flex-wrap gap-1.5">{actions.map(known => <Button key={known} size="compact" type="button" aria-pressed={entry.actions.includes(known)}
                  variant={entry.actions.includes(known) ? 'primary' : 'secondary'} onClick={() => toggleAction(index, known)}><span className="font-mono">{known}</span></Button>)}</div>
                  : <p className="text-caption text-muted-foreground">Every push</p>}
              </li>;
            })}
          </ul>
          {errors.events ? <p role="alert" className="text-caption text-destructive [overflow-wrap:anywhere]">{errors.events}</p> : null}
          {events.length < AUTOMATION_GITHUB_EVENTS.length ? <div><Button variant="ghost" size="compact" type="button" leadingIcon={PlusGlyph} onClick={addEvent}>Add an event</Button></div> : null}
        </> : null}
        {triggerKind === 'label' ? <p className="text-caption text-muted-foreground">Each label starts its own mode: <span className="font-mono">gitspace:plan</span> in Plan, <span className="font-mono">gitspace:work</span> or <span className="font-mono">gitspace:code</span> in Work, <span className="font-mono">gitspace:review</span> in Review. <span className="font-mono">gitspace:ship</span> starts none: moving to Ship takes a person.</p> : null}
        {triggerKind === 'schedule' ? <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {schedule.preset === 'hourly' ? <Field label="At minute"><Select value={String(schedule.minute)} onValueChange={value => setSchedule(current => ({ ...current, minute: Number(value) }))}>
            <SelectTrigger aria-label="At minute" />{options(MINUTES.map(minute => ({ value: String(minute), label: `:${twoDigits(minute)}` })))}
          </Select></Field> : null}
          {schedule.preset === 'weekly' ? <Field label="On"><Select value={String(schedule.weekday)} onValueChange={value => setSchedule(current => ({ ...current, weekday: Number(value) }))}>
            <SelectTrigger aria-label="On" />{options(WEEKDAYS.map((day, index) => ({ value: String(index), label: day })))}
          </Select></Field> : null}
          {schedule.preset === 'daily' || schedule.preset === 'weekly' ? <Field label="At (UTC)"><TextInput label="At (UTC)" type="time" value={clock} onChange={setClock} /></Field> : null}
          {schedule.preset === 'custom' ? <div className="sm:col-span-2"><Field label="Cron expression (UTC)"><TextInput label="Cron expression (UTC)" value={schedule.custom} onChange={custom => setSchedule(current => ({ ...current, custom }))} invalid={errors.cron !== undefined} mono placeholder={NEW_AUTOMATION_CRON} /></Field></div> : null}
        </div> : null}
        {triggerKind === 'watch' ? <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="sm:col-span-3"><Field label="Repository"><TextInput label="Blank: this project's repository" value={watchRepository} onChange={setWatchRepository} mono placeholder="owner/name" /></Field></div>
            <Field label="Watch for"><Select value={watchOn} onValueChange={value => { const on = WATCH_ONS.find(entry => entry === value); if (on) setWatchOn(on); }}>
              <SelectTrigger aria-label="Watch for" />{options(WATCH_ONS.map(on => ({ value: on, label: AUTOMATION_WATCH_LABEL[on] })))}
            </Select></Field>
            <Field label="Check"><Select value={watchEvery} onValueChange={value => { const every = WATCH_EVERY.find(entry => entry === value); if (every) setWatchEvery(every); }}>
              <SelectTrigger aria-label="Check" />{options(WATCH_EVERY.map(every => ({ value: every, label: AUTOMATION_WATCH_EVERY_LABEL[every] })))}
            </Select></Field>
          </div>
          <p aria-label="Watch readback" className="text-caption text-muted-foreground">
            {watchRepository.trim() ? <>Releases of <span className="font-mono">{watchRepository.trim()}</span> you choose to watch reach the agent as trusted. </> : 'Blank watches this project\'s repository, or its upstream parent when the project is a fork. '}
            Arrives at once when your GitHub App covers the repository and receives {watchOn === 'deployment' ? 'deployment statuses' : watchOn === 'tag' ? 'pushes' : 'releases'}; otherwise checked {AUTOMATION_WATCH_EVERY_LABEL[watchEvery].toLowerCase()}. Switching it on records what already exists, so it runs only on what comes after.
          </p>
        </> : null}
        {triggerKind === 'webhook' ? <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Field label="Edge auth"><Select value={webhookAuth} onValueChange={value => { if (value === 'hmac-sha256' || value === 'oidc-or-hmac') setWebhookAuth(value); }}>
            <SelectTrigger aria-label="Edge auth" />{options([{ value: 'hmac-sha256', label: 'HMAC-SHA256 (project secret)' }, { value: 'oidc-or-hmac', label: 'HMAC-SHA256 or ES256 OIDC' }])}
          </Select></Field>
          <Field label="Signing secret name"><TextInput label="Signing secret name" value={webhookSecretName} onChange={setWebhookSecretName} mono placeholder="WEBHOOK_SECRET" /></Field>
          <Field label="Signature header"><TextInput label="Signature header" value={webhookSignatureHeader} onChange={setWebhookSignatureHeader} mono placeholder="x-gitspace-signature-256" /></Field>
          <p className="sm:col-span-3 text-caption text-muted-foreground">
            Verified at the edge before entering the isolate (256 KiB cap, ±5 min replay window, 5 min delivery dedupe, hop-depth ≤ 1).
            {source ? <> Endpoint: <span className="font-mono">POST /api/projects/{projectId}/webhooks/{source.id}</span></> : ' Save to get the webhook URL.'}
          </p>
        </div> : null}
        {triggerKind === 'board' ? <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Starts when it"><Select value={boardKind} onValueChange={value => { if (value === 'state' || value === 'phase') setBoardKind(value); }}>
              <SelectTrigger aria-label="Starts when it" />{options([{ value: 'state', label: 'Reaches a state' }, { value: 'phase', label: 'Moves to a phase' }])}
            </Select></Field>
            <Field label="Watches"><Select value={boardWorkspaces === null ? 'any' : 'chosen'} onValueChange={value => setBoardWorkspaces(value === 'any' ? null : [])}>
              <SelectTrigger aria-label="Watches" />{options([{ value: 'any', label: 'Every workspace' }, { value: 'chosen', label: 'Only chosen workspaces' }])}
            </Select></Field>
          </div>
          {boardKind === 'state'
            ? <div role="group" aria-label="States" className="flex flex-wrap gap-1.5">{WORKSPACE_STATES.map(state => <Button key={state} size="compact" type="button" aria-pressed={boardStates.includes(state)}
              variant={boardStates.includes(state) ? 'primary' : 'secondary'} onClick={() => setBoardStates(current => WORKSPACE_STATES.filter(entry => entry === state ? !current.includes(entry) : current.includes(entry)))}>{WORKSPACE_STATE_TEXT[state]}</Button>)}</div>
            : <div role="group" aria-label="Phases it moves to" className="flex flex-wrap gap-1.5">{AUTOMATION_MODES.map(phase => <Button key={phase} size="compact" type="button" aria-pressed={boardPhases.includes(phase)}
              variant={boardPhases.includes(phase) ? 'primary' : 'secondary'} onClick={() => setBoardPhases(current => AUTOMATION_MODES.filter(entry => entry === phase ? !current.includes(entry) : current.includes(entry)))}>{MODE_LABEL[phase]}</Button>)}</div>}
          {boardWorkspaces === null ? null : <div role="group" aria-label="Watched workspaces" className="flex flex-wrap gap-1.5">
            {workspaces.filter(workspace => workspace.active || boardWorkspaces.includes(workspace.id)).map(workspace => <Button key={workspace.id} size="compact" type="button" aria-pressed={boardWorkspaces.includes(workspace.id)} variant={boardWorkspaces.includes(workspace.id) ? 'primary' : 'secondary'}
              onClick={() => setBoardWorkspaces(current => current?.includes(workspace.id) ? current.filter(id => id !== workspace.id) : [...current ?? [], workspace.id])}>{workspace.name}</Button>)}
          </div>}
          {errors.board ? <p role="alert" className="text-caption text-destructive [overflow-wrap:anywhere]">{errors.board}</p> : null}
          <p aria-label="Board readback" className="text-caption text-muted-foreground">
            {boardMissing ? null : <><span className="font-medium text-foreground">Runs each time {boardWorkspaces === null ? 'a workspace' : 'one of them'} comes to where it {describeBoardCondition(boardCondition)}.</span> </>}
            What is there already when you switch it on does not start it, and neither does what its own run brings about.
          </p>
        </> : null}
        {triggerKind === 'manual' ? <p className="text-caption text-muted-foreground">It runs only when you choose Run now on its card.</p> : null}
        {triggerKind === 'schedule' ? errors.cron
          ? <p role="alert" className="text-caption text-destructive [overflow-wrap:anywhere]">{errors.cron}</p>
          : <p aria-label="Schedule readback" className="text-caption text-muted-foreground"><span className="font-medium text-foreground">{describeAutomationSchedule(cron)}</span>{nextRun ? <> · next {formatUtc(nextRun)} ({formatRelativeTime(nextRun, now)})</> : null}</p>
          : null}
      </section>

      {triggerKind === 'github' || triggerKind === 'watch' ? <section aria-label="Only if" className="flex min-w-0 flex-col gap-3">
        <strong className="text-body font-semibold">Only if</strong>
        <p aria-label="Conditions readback" className="text-body [overflow-wrap:anywhere]">{conditionsReadback}</p>
        {filters.length ? <ul aria-label="Filters" className="flex flex-col divide-y divide-border border-y border-border">
          {filters.map(condition => <ConditionRow key={condition.kind} condition={condition} bot={bot} missing={attempted && missingValues(condition)}
            onChange={next => setConditions(current => current.map(entry => entry.kind === next.kind ? next : entry))}
            onRemove={() => setConditions(current => current.filter(entry => entry.kind !== condition.kind))} />)}
        </ul> : null}
        {unusedConditions.length ? <div><DropdownMenu>
          <DropdownTrigger render={<Button variant="ghost" size="compact" type="button" leadingIcon={PlusGlyph}>Add a filter</Button>} />
          <DropdownContent align="start" className="min-w-[200px] w-[200px]">
            {unusedConditions.map((kind, index) => <MenuItem key={kind} index={index} label={CONDITION_LABEL[kind]} onSelect={() => setConditions(current => [...current.filter(entry => entry.kind !== kind), newCondition(kind)])} />)}
          </DropdownContent>
        </DropdownMenu></div> : null}
        {offered.includes('people') ? <div className="flex flex-col divide-y divide-border border-y border-border">
          {(['people', 'bots'] satisfies AuthorCondition['kind'][]).map(kind => {
            const condition = shownConditions.find((entry): entry is AuthorCondition => entry.kind === kind);
            return <AuthorSection key={kind} kind={kind} condition={condition} authors={authors[kind]} now={now} missing={attempted && condition !== undefined && missingValues(condition)}
              onChange={next => setConditions(current => [...current.filter(entry => entry.kind !== kind), ...(next ? [next] : [])])} />;
          })}
        </div> : null}
        {errors.conditions ? <p role="alert" className="text-caption text-destructive [overflow-wrap:anywhere]">{errors.conditions}</p> : null}
        <p className="text-caption text-muted-foreground">Values can be patterns: <span className="font-mono">{triggerKind === 'watch' ? 'v*' : 'release/*'}</span>, <span className="font-mono">docs/**</span>.{triggerKind === 'watch' ? '' : ' Events from people without write access who are not on the trust list never match; bots are apps on the repository and always may.'}</p>
      </section> : null}

      <section aria-label="Then" className="flex min-w-0 flex-col gap-3">
        <strong className="text-body font-semibold">Then</strong>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Action" error={errors.action}><Select value={actionKind} onValueChange={value => { const kind = TRIGGER_ACTIONS[triggerKind].find(entry => entry === value); if (kind) setActionKind(kind); }}>
            <SelectTrigger aria-label="Action" />{options(TRIGGER_ACTIONS[triggerKind].map(kind => ({ value: kind, label: ACTION_LABEL[kind] })))}
          </Select></Field>
          {actionKind === 'startWorkspace' ? <Field label="Mode" error={errors.mode}><Select value={mode ?? LABEL_MODE} onValueChange={value => setMode(AUTOMATION_START_MODES.find(entry => entry === value) ?? null)}>
            <SelectTrigger aria-label="Mode" />{options(modeChoices)}
          </Select></Field> : null}
          {actionKind === 'startWorkspace' ? <Field label="Model role" error={errors.role}><Select value={role} onValueChange={setRole}>
            <SelectTrigger aria-label="Model role" />{options(roleChoices)}
          </Select></Field> : null}
          {actionKind === 'sendToLinked' ? <Field label="Delivery"><Select value={wake ? 'wake' : 'notice'} onValueChange={value => setWake(value === 'wake')}>
            <SelectTrigger aria-label="Delivery" />{options(DELIVERY_OPTIONS)}
          </Select></Field> : null}
          {actionKind === 'messageWorkspace' ? <Field label="Workspace" error={errors.workspace}><Select value={workspaceId} onValueChange={setWorkspaceId} disabled={choices.length === 0}>
            <SelectTrigger aria-label="Workspace" placeholder={choices.length ? 'Choose a workspace' : 'No open workspaces'} />{options(choices.map(workspace => ({ value: workspace.id, label: workspace.active ? workspace.name : `${workspace.name} (archived)` })))}
          </Select></Field> : null}
          {messagesAgent ? <Field label="If the agent is busy"><Select value={when} onValueChange={value => setWhen(BUSY_OPTIONS.find(option => option.value === value)?.value ?? 'steer')}>
            <SelectTrigger aria-label="If the agent is busy" />{options(BUSY_OPTIONS)}
          </Select></Field> : null}
        </div>
        {actionKind === 'sendToLinked' ? <Switch label="When it has no linked workspace, send it to the project agent" checked={orProjectAgent} onToggle={() => setOrProjectAgent(current => !current)} /> : null}
        {PHASE_ACTIONS.includes(actionKind) ? <div className="flex min-w-0 flex-col gap-1.5">
          <span className="text-caption font-medium text-muted-foreground">Only while {actionKind === 'sendToLinked' ? 'the linked workspace' : 'the workspace'} is in</span>
          <div role="group" aria-label="Phases" className="flex flex-wrap gap-1.5">
            {AUTOMATION_MODES.map(entry => {
              const chosen = phases === null || phases.includes(entry);
              return <Button key={entry} size="compact" type="button" aria-pressed={chosen} variant={chosen ? 'primary' : 'secondary'} disabled={chosen && phases?.length === 1} onClick={() => togglePhase(entry)}>{MODE_LABEL[entry]}</Button>;
            })}
            <Button size="compact" type="button" aria-pressed={phases === null} variant={phases === null ? 'primary' : 'secondary'} onClick={() => setPhases(null)}>Every phase</Button>
          </div>
          <p aria-label="Phases readback" className="text-caption text-muted-foreground"><span className="font-medium text-foreground">{phasesLabel(phases)}</span>. A workspace in another phase skips it, unless you make an exception for that workspace and phase under By workspace.</p>
        </div> : null}
        {actionKind === 'codemode' ? <div className="flex min-w-0 flex-col gap-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Field label="Models">
              <Select value={codemodeAllow.models} onValueChange={v => setCodemodeAllow(c => ({ ...c, models: v as CodemodeAllow['models'] }))}>
                <SelectTrigger aria-label="Models" />
                {options([{ value: 'none', label: 'None' }, { value: 'judge', label: 'Judge (Decision)' }, { value: 'completion-and-judge', label: 'Judge + Fast completion' }])}
              </Select>
            </Field>
            <Field label="GitHub">
              <Select value={codemodeAllow.github} onValueChange={v => setCodemodeAllow(c => ({ ...c, github: v as CodemodeAllow['github'] }))}>
                <SelectTrigger aria-label="GitHub" />
                {options([{ value: 'none', label: 'None' }, { value: 'read', label: 'Read-only PR/checks' }])}
              </Select>
            </Field>
            <Field label="Workspaces">
              <Select value={codemodeAllow.workspaces} onValueChange={v => setCodemodeAllow(c => ({ ...c, workspaces: v as CodemodeAllow['workspaces'] }))}>
                <SelectTrigger aria-label="Workspaces" />
                {options([{ value: 'none', label: 'None' }, { value: 'wake', label: 'Message / wake / start' }, { value: 'manage-phase-and-wake', label: 'Phase + wake / start' }])}
              </Select>
            </Field>
          </div>
          <div className="flex flex-wrap items-center gap-4">
            <Switch label="Web search" checked={codemodeAllow.webSearch} onToggle={() => setCodemodeAllow(c => ({ ...c, webSearch: !c.webSearch }))} />
            <Switch label="Web fetch" checked={codemodeAllow.webFetch} onToggle={() => setCodemodeAllow(c => ({ ...c, webFetch: !c.webFetch }))} />
            <Switch label="Generate image" checked={codemodeAllow.generateImage} onToggle={() => setCodemodeAllow(c => ({ ...c, generateImage: !c.generateImage }))} />
            <Switch label="Read the board" checked={codemodeAllow.board === 'read'} onToggle={() => setCodemodeAllow(({ board, ...others }) => board === 'read' ? others : { ...others, board: 'read' })} />
            <Switch label="Read machines" checked={codemodeAllow.gitspace?.machines === 'read'} onToggle={() => setCodemodeAllow(({ gitspace: { machines, ...rest } = {}, ...others }) => {
              const gitspace = machines ? rest : { ...rest, machines: 'read' as const };
              return Object.keys(gitspace).length ? { ...others, gitspace } : others;
            })} />
            <Switch label="Read this project’s workspaces" checked={codemodeAllow.gitspace?.workspaces !== undefined} onToggle={() => setCodemodeAllow(({ gitspace: { workspaces, ...rest } = {}, ...others }) => {
              const gitspace = workspaces ? rest : { ...rest, workspaces: { projects: 'this' as const } };
              return Object.keys(gitspace).length ? { ...others, gitspace } : others;
            })} />
            <label className="flex items-center gap-1.5 text-caption text-muted-foreground">Max LLM calls
              <input type="number" min={0} max={16} value={codemodeMaxCalls} onChange={e => setCodemodeMaxCalls(Math.max(0, Math.min(16, Number(e.target.value) || 0)))} className="w-16 rounded border border-border bg-surface-2 px-2 py-0.5 font-mono text-caption text-foreground" />
            </label>
            <label className="flex items-center gap-1.5 text-caption text-muted-foreground">Timeout (ms)
              <input type="number" min={1000} max={120000} step={1000} value={codemodeTimeoutMs} onChange={e => setCodemodeTimeoutMs(Math.max(1000, Math.min(120000, Number(e.target.value) || 15000)))} className="w-24 rounded border border-border bg-surface-2 px-2 py-0.5 font-mono text-caption text-foreground" />
            </label>
          </div>
          <Field label="Codemode reducer script (export async function onEvent(event, state, ctx))">
            <textarea aria-label="Codemode reducer script" rows={10} value={codemodeCode}
              onChange={event => setCodemodeCode(event.currentTarget.value)}
              className={`${shape.input} w-full min-w-0 resize-y border border-border bg-surface-2 p-2.5 font-mono text-caption text-foreground outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]`} />
          </Field>
          <CodemodeInspector code={codemodeCode} allow={codemodeAllow} workspace={workspaces.find(({ id }) => id === codemodeAllow.data?.workspaceId)?.name} maxModelCalls={codemodeMaxCalls} timeoutMs={codemodeTimeoutMs} explanation={codemodeExplanation ?? null} />
        </div> : <>
          <Field label="Instruction" error={errors.instruction}>
            <textarea ref={instructionRef} aria-label="Instruction" aria-invalid={errors.instruction !== undefined || undefined} rows={5} value={instruction}
              placeholder={eventTrigger ? 'What the agent should do, e.g. Review {{pull_request.html_url}} against {{pull_request.base.ref}}.' : 'What the agent should do, e.g. Check for outdated dependencies and open a pull request for the ones whose tests pass.'}
              onFocus={() => { instructionFocused.current = true; }}
              onChange={event => setInstruction(event.currentTarget.value)}
              className={`${shape.input} w-full min-w-0 resize-y border bg-surface-2 p-2 text-body text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)] ${errors.instruction ? 'border-destructive' : 'border-border'}`} />
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <DropdownMenu>
              <DropdownTrigger render={<Button variant="secondary" size="compact" type="button" leadingIcon={PlusGlyph}>Insert a field</Button>} />
              <DropdownContent align="start" className="min-w-[280px] w-[280px]">
                {automationFields(trigger).map((field, index) => <MenuItem key={field.path} index={index} label={`${field.label} · {{${field.path}}}`} onSelect={() => insertField(field.path)} />)}
              </DropdownContent>
            </DropdownMenu>
            <span className="min-w-0 text-caption text-muted-foreground">A field in <span className="font-mono">{'{{…}}'}</span> is {eventTrigger ? 'replaced by the event\'s value; Test with a past event shows the result.' : 'filled in when it runs; Test shows the result.'}</span>
          </div>
          {actionKind === 'startWorkspace' ? <p className="text-caption text-muted-foreground">The event arrives with the instruction as the workspace's first message, run with the chosen model role of the project's inference profile, and the workspace is linked to {subjectNoun(trigger)}.</p> : null}
        </>}
      </section>

      {eventTrigger ? <section ref={testSection} aria-label="Test with a past event" className={`${shape.container} flex min-w-0 flex-col gap-3 border border-border p-4`}>
        <strong className="text-body font-semibold">Test with a past event</strong>
        <p className="text-caption text-muted-foreground">Runs the trigger and conditions against a delivery GitSpace recorded and shows what would happen. Nothing is started until you choose Run it.</p>
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-0 flex-[1_1_16rem]"><Field label="Recorded event"><Select value={recorded.length ? chosenDelivery : ''} onValueChange={setDeliveryChoice} disabled={recorded.length === 0}>
            <SelectTrigger aria-label="Recorded event" placeholder={recordedQuery.state === 'pending' ? 'Loading recorded events…' : 'No recorded events yet'} />
            {options(recorded.length ? [...recorded.map(event => ({ value: event.deliveryId, label: `${event.label} · ${formatRelativeTime(event.receivedAt, now)}` })), { value: RECENT_EVENTS, label: 'Recent events this trigger starts on' }] : [])}
          </Select></Field></div>
          <Button ref={testButton} variant="secondary" type="button" leadingIcon={TestGlyph} loading={pending === 'test'} disabled={pending !== null} onClick={() => void test()}>Test</Button>
        </div>
        {recordedQuery.state === 'failure' && eventTrigger ? <p role="alert" className="text-caption text-destructive [overflow-wrap:anywhere]">{rpcErrorMessage(recordedQuery.error, 'Read recorded events')}</p> : null}
        {shownTest ? <div className="flex flex-col gap-3 border-t border-border pt-3">
          {shownTest.deliveryId === null ? <TestResults results={shownTest.value.results} /> : <>
            {shownTest.value.checks.length ? <CheckList checks={shownTest.value.checks} /> : null}
            {firstResult ? <p aria-label="Test result" className="text-body [overflow-wrap:anywhere]">{firstResult.result}</p> : null}
            {firstResult?.runs ? <>
              <strong className="text-caption font-medium text-muted-foreground">Its first message:</strong>
              <blockquote aria-label="Rendered instruction" className={`${shape.input} whitespace-pre-wrap border border-border bg-surface-2 p-2 text-body [overflow-wrap:anywhere]`}>{shownTest.value.instruction}</blockquote>
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="primary" size="compact" type="button" leadingIcon={PlayGlyph} loading={pending === 'run'} disabled={!canRun || pending !== null} onClick={() => void runIt()}>Run it</Button>
                {canRun ? null : <span className="text-caption text-muted-foreground">{proposal ? 'Switch it on first to run it' : 'Save it first to run it'}</span>}
              </div>
            </> : null}
          </>}
        </div> : null}
      </section> : <section aria-label="Test" className={`${shape.container} flex min-w-0 flex-col gap-3 border border-border p-4`}>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" size="compact" type="button" leadingIcon={TestGlyph} loading={pending === 'test'} disabled={pending !== null || cronError !== null} onClick={() => void test()}>Test</Button>
          <span className="min-w-0 text-caption text-muted-foreground">{triggerKind === 'watch' ? 'Reads what the repository published lately and shows what it would do with each, and the instruction the agent would read. Nothing runs.' : 'Shows when it would run and the instruction the agent would read. Nothing runs.'}</span>
        </div>
        {shownTest ? <div className="flex flex-col gap-3 border-t border-border pt-3">
          <TestResults results={shownTest.value.results} />
          <strong className="text-caption font-medium text-muted-foreground">The agent reads</strong>
          <blockquote aria-label="Rendered instruction" className={`${shape.input} whitespace-pre-wrap border border-border bg-surface-2 p-2 text-body [overflow-wrap:anywhere]`}>{shownTest.value.instruction}</blockquote>
        </div> : null}
      </section>}
      {mayEnable || (source !== null && proposal === null) ? null : <p className="text-caption text-muted-foreground">It is saved switched off: someone who may switch automations on in this project, such as a Lead, switches it on.</p>}
      {formError ? <p role="alert" className="text-caption text-destructive [overflow-wrap:anywhere]">{formError}</p> : null}
    </form>
    <DialogFooter>
      <Button variant="secondary" type="button" onClick={onCancel}>Cancel</Button>
      <Button variant="primary" type="submit" form="automation-editor" loading={pending === 'save'} disabled={pending !== null}>{proposal && mayEnable ? 'Save and switch on' : source ? 'Save changes' : 'Create automation'}</Button>
    </DialogFooter>
  </>;
}
