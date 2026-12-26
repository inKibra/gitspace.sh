import { commandSandboxSettingSchema, type CommandSandboxSetting } from '@gitspace/protocol/deployment';
import { installDomains } from './install-domains.js';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { INSTALL_UPGRADES_SENTENCE, type AvailableModel, type ComposioSetupRpcView, type DeploymentStatusView, type DeviceCapability, type DeviceView, type RuntimeSettingValue, type UserSettings } from '@gitspace/protocol';
import { BUILT_IN_MODEL_ROLES, DEFAULT_INFERENCE_PROFILE_ID, MIN_CONTEXT_LIMIT, MODEL_ROLE_LABELS, SEARCH_MODEL_PROVIDERS, SERVICE_OFF, contextLimitsSchema, defaultServiceSelector, inferenceSettingSection, parseModelRoleSelector, unofferedServiceReason, type AiServices } from '@gitspace/protocol/inference';
import { whyAccount, type AccountRole } from '@gitspace/protocol/teams';
import { cloudImageOperationActive, cloudImageOperationCancellable, cloudImageSelectionSchema, type CloudImageChoice, type CloudImageSelection, type CloudImageState } from '@gitspace/protocol/cloud-image';
import { rpcErrors } from '@gitspace/protocol/rpc-contract';
import type { MachineDiscardConfirmation, MachineDiscardRequired } from '@gitspace/protocol/machine-discard';
import { CLIENT_CAPABILITIES, MCP_GRANT_TTLS, UNCAPPED_GRANT_TTLS, sliceCapabilityRefusals } from './client-options.js';
import { sliceWidens, type SliceCeiling } from '@gitspace/protocol/mcp-slice';
import type { DeviceScope } from '@gitspace/protocol/device-grant';
import type { McpAccessView, McpConnectionView } from '@gitspace/protocol/mcp-access';
import type { GitHubAppManifestForm, GitHubAppOwner, GitHubAppView, GitHubInstallationView, GitHubInstallRequestView, GitHubPerson, GitHubState } from '@gitspace/protocol/github';
import { GITHUB_REMOVED_KEPT, GitHubLoginSchema } from '@gitspace/protocol/github';
import { CopyStepsButton, OwnerSteps, githubInstallationUrl, githubInstallationsUrl, githubTime, ownerStepsText, rememberGitHubInstall, takeGitHubInstall } from './GitHubAccess.js';
import { formatRelativeTime } from './relative-time.js';
import type { McpAccessActions, McpAccessDraft } from './mcp-access.js';
import { rpcErrorMessage } from './rpc-error-message.js';
import { rpcClient } from './rpc-client.js';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Badge,
  Button,
  Card,
  CardDescription,
  CardFooter,
  CardGroup,
  CardHeader,
  CardMedia,
  CardTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Elevated,
  InputCopy,
  InputField,
  InputGroup,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  Slider,
  Switch,
  TabsSubtle,
  TabsSubtleItem,
  TabsSubtlePanel,
  useShape,
  type IconComponent,
} from '@gitspace/ui';
import { Check, GitBranch01, GitPullRequest, Globe02, Key01, LinkExternal01, Monitor01, Rocket02, Server01, Terminal, Zap } from '@untitledui/icons';
import { glyph } from './glyph.js';
import { EmptyState, PageCanvas, PageHeader } from './GitSpaceShell.js';
import { ProvidersSection, type ProvidersSectionProps } from './ProvidersSection.js';
import type { OnboardingInferenceGate } from './InferencePage.js';
import { ServiceUsageSection } from './ServiceUsage.js';
import { ModelCombobox, modelOptions, type ModelOption } from './ModelCombobox.js';
import { desiredLabel, installManaged, machineReleaseText, machineRollup, RELEASE_STATUS_COLOR, RELEASE_STATUS_LABEL, RELEASE_TARGET_LABEL, RELEASE_TARGETS, releaseSourceText, shortSha, type ReleaseRecordView } from './release.js';
import { AddMachinePanel } from './AddMachinePanel.js';
import { navigateProductUrl, newBotUrl } from './routes.js';
import { useAccountHandle, useViewer } from './SynchronizationProvider.js';
import { ScopeBadge } from './settings/scope.js';
import { Act } from './settings/team-kit.js';
import { ConnectBrowserDialog, type BrowserConnectionActions } from './ConnectBrowserDialog.js';
import { SpeechServicePicker, VoiceSetup } from './SpeechSettings.js';
import { aiServiceOptions } from './inference-settings.js';
import type { PasskeyListView, PasskeyView } from '@gitspace/protocol/passkey-access';
import { listPasskeys, PasskeyError, passkeysSupported, preparePasskeyEnrollment, revokePasskey, type PasskeyEnrollment, type StepUp } from './passkeys.js';
import { MCP_STEP_UP_CAPABILITIES } from '@gitspace/protocol/mcp-authorization';
import { StepUpPrompt, stepUpErrorMessage, TAP, useRenewing, useStepUp } from './StepUpPrompt.js';

// Onboarding's steps; Settings' pages are in settings/pages.tsx. Onboarding embeds the same Default profile surface used
// by Inference.
type OnboardingSection = 'profile' | 'runtime' | 'runtime-providers' | 'voice' | 'git' | 'machines' | 'defaults';
const SETTINGS_TABS = ['Models', 'Providers', 'Services', 'Advanced'] as const;
export type SettingsTab = (typeof SETTINGS_TABS)[number];
export interface SettingsMachineView { id: string; label: string; state: 'provisioning' | 'online' | 'sleeping' | 'offline' | 'resuming' | 'deleting' | 'error'; kind: 'physical' | 'sandbox'; provider: 'physical' | 'cloudflare-sandbox'; notes: string; desiredState: 'online' | 'offline' | 'removed'; lifecycleRevision: number; operationId: string | null; error: string | null; agentsMayAttach?: boolean; commandSandbox?: CommandSandboxSetting; owner?: string }
export interface RuntimeSettingView {
  path: string;
  tab: string;
  label: string;
  description: string | null;
  kind: 'boolean' | 'enum' | 'number' | 'string' | 'array' | 'record' | 'other';
  valueJson: string;
  defaultJson?: string;
  options: readonly string[];
  optionLabels?: Readonly<Record<string, string>>;
  credential: boolean;
}
export interface SettingsPageProps extends BrowserConnectionActions, McpAccessActions {
  settings: UserSettings;
  machines: readonly SettingsMachineView[];
  runtimeSettings: readonly RuntimeSettingView[];
  runtimeGeneration: number;
  inferenceSetup: ReactNode;
  /** Onboarding cannot leave the Inference step by Continue until the Default profile has a runnable Default model;
  * with no provider connected (`connect-provider`) it can skip the step. */
  inferenceGate: OnboardingInferenceGate;
  /** The SSH key team machines use (`settings.state`); its `publicKey` null for whoever doesn't manage team machines. */
  teamGitIdentity: { generation: number; publicKey: string | null; fingerprint: string; updatedAt: string; updatedBy: string } | null;
  onChange: (settings: UserSettings) => void;
  onSave: (settings: UserSettings) => Promise<void>;
  onSetRuntimeSetting: (path: string, value: RuntimeSettingValue) => Promise<void>;
  onUpdateMachine: (machineId: string, notes: string) => Promise<void>;
  onSetMachineAgentAttach: (machineId: string, agentsMayAttach: boolean) => Promise<void>;
  onSetMachineCommandSandbox: (machineId: string, commandSandbox: CommandSandboxSetting) => Promise<void>;
  onCreateSandbox: (image?: CloudImageSelection) => Promise<void>;
  cloudImages: readonly CloudImageState[];
  cloudImageDefault: CloudImageChoice | null;
  cloudImageError: string | null;
  onChangeCloudImage: (machineId: string, selection: CloudImageSelection, previousOperationId?: string, discardUncheckpointedCandidate?: boolean) => Promise<void>;
  onRecoverCloudImage: (machineId: string, operationId: string, cancel: boolean) => Promise<void>;
  onSetCloudImageDefault: (selection: CloudImageSelection) => Promise<void>;
  onControlMachine: (action: 'sleep' | 'resume', machineId: string, discardConfirmation?: MachineDiscardConfirmation) => Promise<void>;
  onDestroyMachine: (machineId: string, discardConfirmation?: MachineDiscardConfirmation) => Promise<void>;
  /** Removes a paired computer from the account, online or offline. */
  onRemoveMachine: (machineId: string) => Promise<void>;
  /** Who looks at Machines; null while loading, which reads as an Owner's. */
  machineViewer: { principalId: string; accountRole: AccountRole } | null;
  /** The machine profile decisions on the viewer's own machines (`yours`) or on the team's and everyone's (`team`),
   * rendered inside LiveApp's sync provider; absent outside it. */
  machineProfileDecisions?(whose: 'team' | 'yours'): ReactNode;
  /** The active people and bots a machine can be given to. */
  machinePeople: readonly { principalId: string; name: string }[];
  /** Gives a machine to a person or bot, or to the team (null). */
  onSetMachineOwner: (machineId: string, owner: string | null) => Promise<void>;
  /** Enrolled browsers and clients, each with its principal: every person's for an Owner or Admin, else the viewer's
   * own; null while loading. */
  devices: readonly DeviceView[] | null;
  onRevokeDevice: (deviceId: string) => Promise<void>;
  /** Revoke this browser's own device and return to the enrollment screen. */
  onSignOut: () => Promise<void>;
  composioSetup: ComposioSetupRpcView | null;
  onPutComposioSetup: (apiKey: string) => Promise<void>;
  onDeleteComposioSetup: () => Promise<void>;
  /** Projects this account can scope an MCP client to. */
  projects: ReadonlyArray<{ id: string; name: string }>;
  onComplete: (settings: UserSettings) => Promise<void>;
  runtimeSync: { status: 'connecting' | 'synced' | 'offline' | 'conflict' | 'error'; message: string | null };
  /** What GitSpace runs here and across the fleet; null until the home machine answers. */
  deployment: DeploymentStatusView | null;
  /** Every target returns to the default release. */
  onBackToDefault: () => Promise<void>;
  /** Read the head of the GitSpace project's branch now; status otherwise shows the stored one. */
  onCheckCanonical: () => Promise<void>;
  /** The tenant's GitHub App, its installations and latest deliveries; null until read. */
  github: GitHubState | null;
  /** The manifest form that creates the App on GitHub under `owner`. */
  onStartGitHubApp: (owner: GitHubAppOwner) => Promise<GitHubAppManifestForm>;
  /** Resolves to the App's GitHub install page, carrying a one-time state. */
  onStartGitHubInstall: () => Promise<string>;
  /** Store a private key generated on GitHub; rejects with GitHub's reason when it does not accept it. */
  onRotateGitHubKey: (privateKey: string) => Promise<void>;
  /** Cancel a request, keep or uninstall an installation, or clear what GitSpace listed; rejects with the reason. */
  onGitHubAction: (action: GitHubAction) => Promise<void>;
  saving: boolean;
  error: string | null;
}

const ICONS = { git: glyph(GitBranch01), github: glyph(GitPullRequest), server: glyph(Server01), monitor: glyph(Monitor01), globe: glyph(Globe02) };

// ── Composition helpers ──
// A settings list is an inline, outlined, separated CardGroup; each row is a
// compact Card whose trailing footer slot carries the control. CardGroup
// injects `index` into its direct children, so SettingRow forwards it.
function SettingRows({ children }: { children: ReactNode }) { return <CardGroup orientation="inline" border="outlined" separated proximityHover={false}>{children}</CardGroup>; }
function SettingRow({ title, description, children, index }: { title: ReactNode; description?: ReactNode; children: ReactNode; index?: number }) {
  return <Card size="compact" index={index}>
    <CardHeader><CardTitle>{title}</CardTitle>{description ? <CardDescription>{description}</CardDescription> : null}</CardHeader>
    <CardFooter>{children}</CardFooter>
  </Card>;
}
function Group({ title, children }: { title: ReactNode; children: ReactNode }) { return <section className="flex flex-col gap-3"><h2 className="text-subtitle font-semibold text-foreground">{title}</h2>{children}</section>; }
function Panel({ title, description, children, footer }: { title: ReactNode; description?: ReactNode; children?: ReactNode; footer: ReactNode }) {
  const shape = useShape();
  return <Elevated offset={1} className={`${shape.container} flex flex-col gap-4 p-4`}>
    <div className="flex flex-col gap-1"><strong className="text-body font-semibold text-foreground">{title}</strong>{description ? <p className="text-caption text-muted-foreground">{description}</p> : null}</div>
    {children}
    <div className="flex items-center justify-end gap-2">{footer}</div>
  </Elevated>;
}
function TextField({ label, value, onChange, ...rest }: { label: string; value: string; onChange: (value: string) => void; type?: string; placeholder?: string; disabled?: boolean; autoComplete?: string; onBlur?: () => void }) {
  const { onBlur, ...input } = rest;
  return <InputGroup className="w-64" onBlur={onBlur}><InputField index={0} label={label} labelHidden value={value} onChange={onChange} {...input} /></InputGroup>;
}
function selectOptions(options: readonly { value: string; label: ReactNode }[]): ReactNode {
  return <SelectContent>{options.map((option, index) => <SelectItem value={option.value} index={index} key={option.value}>{option.label}</SelectItem>)}</SelectContent>;
}
function subtleTabs(items: readonly string[], value: string, onChange: (value: string) => void, idPrefix: string): ReactNode {
  const selectedIndex = Math.max(0, items.indexOf(value));
  return <TabsSubtle selectedIndex={selectedIndex} idPrefix={idPrefix} onSelect={(index) => onChange(items[index] ?? items[0] ?? '')}>{items.map((item, index) => <TabsSubtleItem index={index} label={item} key={item} />)}</TabsSubtle>;
}
function replace<T extends keyof UserSettings>(settings: UserSettings, key: T, value: UserSettings[T]): UserSettings { return { ...settings, [key]: value }; }
function icon(Icon: typeof Check, size = 16): ReactNode { return <Icon width={size} height={size} strokeWidth={1.5} />; }

/** The viewer's own profile: their name and appearance. */
export function ProfileSettings({ settings, onChange }: Pick<SettingsPageProps, 'settings' | 'onChange'>) {
  const update = (field: keyof UserSettings['profile'], value: string | null) => onChange(replace(settings, 'profile', { ...settings.profile, [field]: value }));
  return <Group title="Identity"><SettingRows>
    <SettingRow title="Display name" description="Shown on your machines and shared work."><TextField label="Display name" value={settings.profile.displayName} placeholder="Your name" onChange={(value) => update('displayName', value)} /></SettingRow>
    <SettingRow title="Appearance" description="Light, dark, or follow the system. Applies on every machine.">{subtleTabs(['system', 'light', 'dark'], settings.defaults.appearance, (value) => onChange(replace(settings, 'defaults', { ...settings.defaults, appearance: value as UserSettings['defaults']['appearance'] })), 'appearance')}</SettingRow>
    <SettingRow title="Team storage" description="Settings are canonical in GitSpace Cloud."><Badge color="green"><span className="tabular-nums">Revision {settings.revision}</span></Badge></SettingRow>
  </SettingRows></Group>;
}

/** The team's GitSpace handle. Its Owner (the principal `accountId`, or anyone on a worker that names no principals)
 * reserves it; anyone else sees it read only. */
export function TeamHandleSettings({ settings, onChange }: Pick<SettingsPageProps, 'settings' | 'onChange'>) {
  const viewer = useViewer();
  const accountHandle = useAccountHandle();
  const owner = viewer === null || viewer.principalId === viewer.owner.principalId;
  return <Group title="GitSpace handle"><SettingRows>
    {owner ? <SettingRow title="GitSpace handle" description={settings.profile.handle ? 'The team’s permanent GitSpace namespace.' : `Globally reserves the team’s permanent ${installDomains().account} namespace.`}>
      <TextField label="GitSpace handle" value={settings.profile.handle ?? ''} placeholder="handle" disabled={settings.profile.handle !== null} onChange={(value) => onChange(replace(settings, 'profile', { ...settings.profile, handle: value.toLowerCase().replace(/[^a-z0-9-]/g, '') || null }))} />
      <span className="text-caption text-muted-foreground">.{installDomains().account}</span>
    </SettingRow>
      : <SettingRow title="Team handle" description="The team’s, set by its Owner.">
        <TextField label="Team handle" value={accountHandle ?? ''} placeholder="Not reserved" disabled onChange={() => undefined} />
        <span className="text-caption text-muted-foreground">.{installDomains().account}</span>
      </SettingRow>}
  </SettingRows></Group>;
}

function parseValue(item: RuntimeSettingView): RuntimeSettingValue { return JSON.parse(item.valueJson) as RuntimeSettingValue; }
function settle(promise: Promise<void>): void { void promise.catch(() => undefined); }
function draftText(item: RuntimeSettingView, value: RuntimeSettingValue): string { return item.credential ? '' : typeof value === 'string' ? value : value === null ? '' : JSON.stringify(value, null, 2); }
function SettingControl({ item, onSet, disabled }: { item: RuntimeSettingView; onSet: (value: RuntimeSettingValue) => Promise<void>; disabled: boolean }) {
  const shape = useShape();
  const value = parseValue(item);
  const [text, setText] = useState(draftText(item, value));
  const [error, setError] = useState<string | null>(null);
  const draftSetter = useRef<typeof onSet | null>(null);
  useEffect(() => { if (!draftSetter.current) setText(draftText(item, value)); }, [item.valueJson, item.credential]);
  const discard = <Button variant="ghost" size="compact" onClick={() => { draftSetter.current = null; setText(draftText(item, value)); setError(null); }}>Discard draft</Button>;
  if (item.kind === 'boolean') return <Select value={value === null ? 'default' : String(value)} disabled={disabled} onValueChange={(next) => settle(onSet(next === 'default' ? null : next === 'true'))}><SelectTrigger aria-label={item.label} />{selectOptions([{ value: 'default', label: 'Use runtime default' }, { value: 'true', label: 'Enabled' }, { value: 'false', label: 'Disabled' }])}</Select>;
  // A setting with a schema default shows that default as its value; there is no separate "runtime default" to fall back to.
  if (item.kind === 'enum') return <Select value={typeof value === 'string' ? value : 'default'} disabled={disabled} onValueChange={(next) => settle(onSet(next === 'default' ? null : next))}><SelectTrigger aria-label={item.label} />{selectOptions([...(item.defaultJson === undefined ? [{ value: 'default', label: 'Use runtime default' }] : []), ...item.options.map((option) => ({ value: option, label: item.optionLabels?.[option] ?? option }))])}</Select>;
  if (item.kind === 'number') return <TextField label={item.label} type="number" placeholder="Runtime default" value={typeof value === 'number' ? String(value) : ''} disabled={disabled} onChange={(next) => settle(onSet(next.trim() === '' ? null : Number(next)))} />;
  if (item.kind === 'array' || item.kind === 'record') {
    // FLUID-GAP: multi-line JSON editor (no textarea/code editor in the registry)
    return <span className="flex flex-col gap-2"><textarea aria-label={item.label} aria-invalid={!!error} rows={4} value={text} disabled={disabled} className={`${shape.input} w-64 border border-border bg-surface-2 p-2 font-mono text-caption text-foreground disabled:opacity-50`} onChange={(event) => { draftSetter.current ??= onSet; setText(event.currentTarget.value); setError(null); }} onBlur={() => {
      const update = draftSetter.current;
      if (!update || text === draftText(item, value)) return;
      let parsed: RuntimeSettingValue;
      try { parsed = JSON.parse(text) as RuntimeSettingValue; }
      catch { setError('Invalid JSON. Correct the draft before saving.'); return; }
      void update(parsed).then(() => { draftSetter.current = null; setError(null); }, (cause) => setError(rpcErrorMessage(cause, 'Save configuration')));
    }} />{error ? <span role="alert" className="max-w-64 text-caption text-destructive">{error}{discard}</span> : null}</span>;
  }
  return <span className="flex flex-col gap-2"><TextField label={item.label} type={item.credential ? 'password' : 'text'} value={text} placeholder={item.credential ? 'Enter a replacement value' : undefined} disabled={disabled} onChange={(next) => { draftSetter.current ??= onSet; setText(next); setError(null); }} onBlur={() => {
    const update = draftSetter.current;
    if (!update || (item.credential && !text)) return;
    void update(text).then(() => { draftSetter.current = null; setError(null); }, (cause) => setError(rpcErrorMessage(cause, 'Save configuration')));
  }} />{error ? <span role="alert" className="max-w-64 text-caption text-destructive">{error}{discard}</span> : null}</span>;
}
function SettingRowsEditor({ items, saving, onSetRuntimeSetting }: { items: readonly RuntimeSettingView[] } & Pick<SettingsPageProps, 'saving' | 'onSetRuntimeSetting'>) {
  return <SettingRows>{items.map((item) => <SettingRow key={item.path} title={item.label} description={item.description ?? item.path}><SettingControl item={item} disabled={saving} onSet={(value) => onSetRuntimeSetting(item.path, value)} /></SettingRow>)}</SettingRows>;
}
const THINKING_LEVELS = ['auto', 'off', 'low', 'medium', 'high', 'xhigh'] as const;
/** A model role is `provider/model[:thinking]`; `known` means this profile's model catalog can run it. */
export function parseRoleModel(value: string, models: readonly AvailableModel[]): { modelKey: string; thinking: string; known: boolean } {
  const { selector: modelKey, thinking } = parseModelRoleSelector(value);
  return { modelKey, thinking: thinking ?? 'auto', known: models.some((model) => `${model.provider}/${model.id}` === modelKey) };
}
function RoleModelPicker({ role, label, value, models, modelsReady, disabled, onChange }: { role: string; label: string; value: string; models: readonly AvailableModel[]; modelsReady: boolean; disabled: boolean; onChange(value: string): void }) {
  const { modelKey, thinking, known } = parseRoleModel(value, models);
  const options = [
    ...(modelKey && !known ? [{ value: modelKey, label: modelsReady ? `${modelKey} (not available here)` : modelKey }] : []),
    ...modelOptions(models),
  ];
  return <span className="flex items-center gap-2">
    {modelKey && !known && modelsReady ? <span role="alert" className="max-w-64 text-caption text-destructive">This model is unavailable in this profile. Connect its provider or choose an available model.</span> : null}
    <ModelCombobox options={options} value={modelKey} disabled={disabled || !modelsReady} clearable ariaLabel={`Model for ${label}`}
      placeholder={role === 'default' ? 'Not set' : 'Uses Default'}
      onValueChange={(next) => onChange(next ? (thinking === 'auto' ? next : `${next}:${thinking}`) : '')} />
    <Select size="compact" value={thinking} disabled={disabled || !modelKey} onValueChange={(next) => onChange(next === 'auto' ? modelKey : `${modelKey}:${next}`)}>
      <SelectTrigger variant="borderless" aria-label={`Thinking for ${label}`} />
      {selectOptions(THINKING_LEVELS.map((level) => ({ value: level, label: level })))}
    </Select>
  </span>;
}
/** Every service's first choice: the service off (no web_search, no microphone, no generate_image). */
const OFF_OPTION: ModelOption = { value: SERVICE_OFF, label: 'Off' };
/** Cloudflare's Web Search API, run on GitSpace's account, by provider. Exa does not offer zero data retention. */
const CLOUDFLARE_SEARCH_OPTIONS: readonly ModelOption[] = [
  { value: 'cloudflare/ceramic', label: 'Cloudflare · Ceramic' },
  { value: 'cloudflare/linkup', label: 'Cloudflare · Linkup' },
  { value: 'cloudflare/exa', label: 'Cloudflare · Exa · not zero-retention' },
];
/** OpenAI's transcription models, run with an OpenAI API key of the profile after you stop. */
const OPENAI_DICTATION_OPTIONS: readonly ModelOption[] = ['gpt-transcribe', 'gpt-4o-transcribe', 'gpt-4o-mini-transcribe', 'whisper-1']
  .map((model) => ({ value: `openai/${model}`, label: `OpenAI · ${model} · after you stop` }));
/** A service's provider: one of `options`, or a stored selector this profile can no longer run, shown as such with
 * `reason` (the install's refusal), or else as a provider to connect. */
function ServicePicker({ label, value, options, reason = null, modelsReady, disabled, onChange }: { label: string; value: string; options: readonly ModelOption[]; reason?: string | null; modelsReady: boolean; disabled: boolean; onChange(value: string): void }) {
  // A refused model is listed but not choosable; saved, it is shown as this profile's unavailable value instead.
  const known = options.some((option) => option.value === value && !option.disabled);
  return <span className="flex items-center gap-2">
    {!known && (modelsReady || reason) ? <span role="alert" className="max-w-64 text-caption text-destructive">{reason ?? 'This model is unavailable in this profile. Connect its provider or choose another.'}</span> : null}
    <ModelCombobox options={known ? options : [{ value, label: modelsReady || reason ? `${value} (not available here)` : value }, ...options.filter((option) => option.value !== value)]} value={value} disabled={disabled} ariaLabel={label}
      onValueChange={(next) => { if (next && next !== value) onChange(next); }} />
  </span>;
}
/** Tokens shown as e.g. `800k` or `1M`. */
function formatTokens(tokens: number): string {
  return tokens >= 1_000_000 && tokens % 100_000 === 0 ? `${tokens / 1_000_000}M` : `${Math.round(tokens / 1_000)}k`;
}
/** How long a slider rests before its value is saved: dragging across steps saves once. */
const LIMIT_SAVE_DELAY_MS = 600;
/**
 * A role's context limit, from its model's own window down in tenths (never below `MIN_CONTEXT_LIMIT`). The model's
 * window means no limit and is saved as none.
 */
function ContextLimitSlider({ label, modelWindow, value, disabled, onCommit }: { label: string; modelWindow: number; value: number | undefined; disabled: boolean; onCommit(next: number | null): Promise<void> }) {
  const steps = [...new Set([...Array.from({ length: 9 }, (_, tenth) => Math.round(modelWindow * (tenth + 1) / 10)).filter((tokens) => tokens >= MIN_CONTEXT_LIMIT), modelWindow])];
  const saved = Math.min(value ?? modelWindow, modelWindow);
  const [current, setCurrent] = useState(saved);
  const pending = useRef<number | undefined>(undefined);
  useEffect(() => { setCurrent(saved); }, [saved]);
  useEffect(() => () => { window.clearTimeout(pending.current); }, []);
  return <span className="flex w-48 flex-col">
    <Slider size="compact" showSteps={false} label="Context limit" aria-label={`Context limit for ${label}`} valuePosition="top" steps={steps} value={current} disabled={disabled} showValue formatValue={(tokens) => tokens === modelWindow ? `${formatTokens(tokens)} (model)` : formatTokens(tokens)}
      onChange={(next) => {
        const tokens = typeof next === 'number' ? next : next[1];
        setCurrent(tokens);
        window.clearTimeout(pending.current);
        pending.current = window.setTimeout(() => { if (tokens !== saved) settle(onCommit(tokens === modelWindow ? null : tokens)); }, LIMIT_SAVE_DELAY_MS);
      }} />
  </span>;
}
export function RuntimeSettingsEditor({ runtimeSettings, runtimeGeneration, onSetRuntimeSetting, saving, providers, models = [], imageModels = [], decisionModels = [], modelsReady = false, ai = null, profileId = DEFAULT_INFERENCE_PROFILE_ID, sections, tab, onTabChange }: Pick<SettingsPageProps, 'runtimeSettings' | 'runtimeGeneration' | 'onSetRuntimeSetting' | 'saving'> & { providers?: ProvidersSectionProps; models?: readonly AvailableModel[]; imageModels?: readonly AvailableModel[]; decisionModels?: readonly AvailableModel[]; modelsReady?: boolean; /** What the install's AI binding offers; null, every option. */ ai?: AiServices | null; /** The profile being edited: its credentials speak voice samples. */ profileId?: string; sections: readonly SettingsTab[]; tab: SettingsTab; onTabChange?(tab: SettingsTab): void }) {
  const rolesItem = runtimeSettings.find((item) => item.path === 'modelRoles');
  const roles = rolesItem ? parseValue(rolesItem) as Record<string, string> : {};
  const limitsItem = runtimeSettings.find((item) => item.path === 'contextLimits');
  const limits = limitsItem ? contextLimitsSchema.catch({}).parse(parseValue(limitsItem)) : {};
  // The window of the model a role resolves to: its own selector, an `@role` alias, or Default's when unset.
  const windowOf = (role: string): number | null => {
    let selector = roles[role] ?? roles.default ?? '';
    for (let hops = 0; hops < 8 && /^(@|pi\/)/u.test(selector); hops++) {
      const alias = parseModelRoleSelector(selector).selector.replace(/^(@|pi\/)/u, '');
      selector = roles[alias] ?? (alias === 'default' ? '' : roles.default ?? '');
    }
    const { modelKey } = parseRoleModel(selector, models);
    return models.find((model) => `${model.provider}/${model.id}` === modelKey)?.contextWindow ?? null;
  };
  const visionItem = runtimeSettings.find((item) => item.path === 'visionFallback');
  const vision = visionItem ? String(parseValue(visionItem) ?? '') : '';
  const searchItem = runtimeSettings.find((item) => item.path === 'search');
  const search = searchItem ? String(parseValue(searchItem) ?? '') : '';
  const dictationItem = runtimeSettings.find((item) => item.path === 'dictation');
  const dictation = dictationItem ? String(parseValue(dictationItem) ?? '') : '';
  const imagesItem = runtimeSettings.find((item) => item.path === 'images');
  // Unset, images go to the profile's first image model, else the install's AI's default image model.
  const firstImageModel = imageModels[0];
  const images = (imagesItem ? String(parseValue(imagesItem) ?? '') : '') || (firstImageModel ? `${firstImageModel.provider}/${firstImageModel.id}` : defaultServiceSelector('images', ai));
  const speechItem = runtimeSettings.find((item) => item.path === 'speech');
  const speech = speechItem ? String(parseValue(speechItem) ?? '') : '';
  const decisionsItem = runtimeSettings.find((item) => item.path === 'decisions');
  const decisions = decisionsItem ? String(parseValue(decisionsItem) ?? '') : '';
  const openAiKey = providers?.providers.some((provider) => provider.credentialProvider === 'openai' && provider.accounts.some((account) => account.type === 'api_key' && !account.disabled)) ?? false;
  // A role added here shows once named and is stored when a model is chosen for it.
  const [addedRoles, setAddedRoles] = useState<readonly string[]>([]);
  const [newRole, setNewRole] = useState('');
  const roleIds = [...new Set([...BUILT_IN_MODEL_ROLES, ...Object.keys(roles), ...addedRoles])];
  const newRoleName = newRole.trim().toLowerCase();
  const newRoleError = !newRoleName ? null : !/^[a-z][a-z0-9-]{0,39}$/u.test(newRoleName) ? 'Use lowercase letters, digits and dashes.' : roleIds.includes(newRoleName) ? 'That role already exists.' : null;
  const advanced = runtimeSettings.filter((item) => inferenceSettingSection(item.path) === null && !item.credential);
  const advancedGroups = useMemo(() => Map.groupBy(advanced, (item) => item.tab), [advanced]);
  const advancedTabs = [...advancedGroups.keys()].sort();
  const [advancedTab, setAdvancedTab] = useState(advancedTabs[0] ?? 'other');
  const visibleAdvancedTab = advancedGroups.has(advancedTab) ? advancedTab : advancedTabs[0] ?? 'other';
  const providerSettings = runtimeSettings.filter((item) => inferenceSettingSection(item.path) === 'Providers' && !item.credential);
  // Clearing a model unsets the role: a built-in one then uses Default, an added one is removed.
  const setRole = async (role: string, model: string): Promise<void> => {
    if (!rolesItem) return;
    const { [role]: _previous, ...others } = roles;
    await onSetRuntimeSetting(rolesItem.path, model ? { ...others, [role]: model } : others);
    if (!model) setAddedRoles((current) => current.filter((candidate) => candidate !== role));
  };
  // An empty limit removes the role's entry: its model is used up to the cloud limit.
  const setLimit = async (role: string, limit: number | null): Promise<void> => {
    if (!limitsItem) return;
    const { [role]: _previous, ...others } = limits;
    await onSetRuntimeSetting(limitsItem.path, limit === null ? others : { ...others, [role]: limit });
  };
  let content: ReactNode;
  if (tab === 'Models') {
    content = <Group title={<>Model roles · <span className="tabular-nums">generation {runtimeGeneration}</span></>}>
      <SettingRows>{roleIds.map((role) => {
        const modelWindow = windowOf(role);
        return <SettingRow key={role} title={MODEL_ROLE_LABELS[role] ?? role} description={role}>
          <RoleModelPicker role={role} label={MODEL_ROLE_LABELS[role] ?? role} value={roles[role] ?? ''} models={models} modelsReady={modelsReady} disabled={saving || !rolesItem} onChange={(value) => settle(setRole(role, value))} />
          {limitsItem && modelWindow !== null ? <ContextLimitSlider label={MODEL_ROLE_LABELS[role] ?? role} modelWindow={modelWindow} value={limits[role]} disabled={saving} onCommit={(limit) => setLimit(role, limit)} /> : null}
        </SettingRow>;
      })}
        <SettingRow title="Add role" description={newRoleError ?? 'Agents and the agents tool can name any role. An unset role uses Default.'}>
          <TextField label="New role name" value={newRole} placeholder="role name" disabled={saving || !rolesItem} onChange={setNewRole} />
          <Button variant="secondary" size="compact" disabled={saving || !rolesItem || !newRoleName || newRoleError !== null} onClick={() => { setAddedRoles((current) => [...current, newRoleName]); setNewRole(''); }}>Add role</Button>
        </SettingRow>
      </SettingRows>
      {visionItem ? <SettingRows><SettingRow title="Vision fallback" description="Describes images for a model that cannot read them. Not offered as a role.">
        <RoleModelPicker role="vision" label="Vision fallback" value={vision} models={models.filter((model) => model.images)} modelsReady={modelsReady} disabled={saving} onChange={(value) => settle(onSetRuntimeSetting(visionItem.path, value))} />
      </SettingRow></SettingRows> : null}
      <SettingRowsEditor items={runtimeSettings.filter((item) => inferenceSettingSection(item.path) === 'Models' && item.path !== 'modelRoles' && item.path !== 'contextLimits' && item.path !== 'visionFallback' && !item.credential)} saving={saving} onSetRuntimeSetting={onSetRuntimeSetting} />
    </Group>;
  } else if (tab === 'Providers') {
    content = <>
      {providers ? <ProvidersSection {...providers} /> : null}
      {providers?.serviceUsage ? <ServiceUsageSection {...providers.serviceUsage} /> : null}
      <Accordion type="single" collapsible>
        <AccordionItem value="advanced" index={0}>
          <AccordionTrigger>Advanced provider settings</AccordionTrigger>
          <AccordionContent>
            <div className="flex flex-col gap-3 pb-2">
              <span className="text-caption text-muted-foreground">Profile <code>providers.*</code> settings · <span className="tabular-nums">generation {runtimeGeneration}</span></span>
              <SettingRowsEditor items={providerSettings} saving={saving} onSetRuntimeSetting={onSetRuntimeSetting} />
            </div>
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </>;
  } else if (tab === 'Services') {
    content = <Group title={<>Services · <span className="tabular-nums">generation {runtimeGeneration}</span></>}>
      <SettingRows>
        {searchItem ? <SettingRow title="Web search" description="Runs the agents' web_search tool: Cloudflare's Web Search API on GitSpace's account, or a model of this profile's Anthropic, OpenAI or Gemini credentials searching on that account. Off, agents are not given web_search.">
          <ServicePicker label="Web search" value={search} options={[OFF_OPTION, ...CLOUDFLARE_SEARCH_OPTIONS, ...modelOptions(models.filter((model) => Object.hasOwn(SEARCH_MODEL_PROVIDERS, model.provider)))]} modelsReady={modelsReady} disabled={saving} onChange={(value) => settle(onSetRuntimeSetting(searchItem.path, value))} />
        </SettingRow> : null}
        {dictationItem ? <SettingRow title="Dictation" description="Transcribes the composer's microphone: a speech recognition model of this install's AI, live when it streams, or OpenAI with this profile's OpenAI API key. Off, the composer has no microphone.">
          <ServicePicker label="Dictation" value={dictation} options={[OFF_OPTION, ...aiServiceOptions('dictation', ai), ...(openAiKey ? OPENAI_DICTATION_OPTIONS : [])]} reason={unofferedServiceReason('dictation', dictation, ai)} modelsReady={providers !== undefined && !providers.loading} disabled={saving} onChange={(value) => settle(onSetRuntimeSetting(dictationItem.path, value))} />
        </SettingRow> : null}
        {imagesItem ? <SettingRow title="Images" description="Runs the agents' generate_image tool: an image model of this install's AI, or of this profile's credentials. Unset, the profile's first image model, else FLUX.2 [klein] 9B when this install's AI offers it, else its first image model. Off, agents are not given generate_image.">
          <ServicePicker label="Images" value={images} options={[OFF_OPTION, ...aiServiceOptions('images', ai), ...modelOptions(imageModels)]} reason={unofferedServiceReason('images', images, ai)} modelsReady={modelsReady} disabled={saving} onChange={(value) => settle(onSetRuntimeSetting(imagesItem.path, value))} />
        </SettingRow> : null}
        {speechItem ? <SettingRow title="Speech" description="Narrates walkthroughs: a speech model of this install's AI, or OpenAI with this profile's OpenAI API key. A player can switch to another voice in one browser. Off, walkthroughs show captions only.">
          <SpeechServicePicker value={speech} profileId={profileId} openAiKey={openAiKey} ai={ai} disabled={saving} onChange={(value) => settle(onSetRuntimeSetting(speechItem.path, value))} />
        </SettingRow> : null}
        {decisionsItem ? <SettingRow title="Decisions" description="Answers typed questions: history search's ranking, codemode's judge and the agents' decide tool. A decision model of this install's AI, or of this profile's credentials. Off, or when the model fails, the profile's Fast model answers.">
          <ServicePicker label="Decisions" value={decisions} options={[OFF_OPTION, ...aiServiceOptions('decisions', ai), ...modelOptions(decisionModels)]} reason={unofferedServiceReason('decisions', decisions, ai)} modelsReady={modelsReady} disabled={saving} onChange={(value) => settle(onSetRuntimeSetting(decisionsItem.path, value))} />
        </SettingRow> : null}
      </SettingRows>
    </Group>;
  } else {
    const visible = advancedGroups.get(visibleAdvancedTab) ?? [];
    content = <>
      {subtleTabs(advancedTabs, visibleAdvancedTab, setAdvancedTab, 'runtime-advanced')}
      <TabsSubtlePanel index={Math.max(0, advancedTabs.indexOf(visibleAdvancedTab))} selectedIndex={Math.max(0, advancedTabs.indexOf(visibleAdvancedTab))} idPrefix="runtime-advanced">
        <Group title={<>{visibleAdvancedTab} · <span className="tabular-nums">generation {runtimeGeneration}</span></>}><SettingRowsEditor items={visible} saving={saving} onSetRuntimeSetting={onSetRuntimeSetting} /></Group>
      </TabsSubtlePanel>
    </>;
  }
  const tabIndex = sections.indexOf(tab);
  return <>
    {subtleTabs(sections, tab, (value) => onTabChange?.(sections.find((section) => section === value) ?? tab), 'omp-tabs')}
    <TabsSubtlePanel index={tabIndex} selectedIndex={tabIndex} idPrefix="omp-tabs" className="flex flex-col gap-8">{content}</TabsSubtlePanel>
  </>;
}
export function RuntimeSyncBadge({ runtimeSync }: Pick<SettingsPageProps, 'runtimeSync'>) {
  return <Badge color={runtimeSync.status === 'synced' ? 'green' : runtimeSync.status === 'offline' || runtimeSync.status === 'connecting' ? 'gray' : 'amber'}>{runtimeSync.status === 'synced' ? <>Synced</> : runtimeSync.message ?? runtimeSync.status}</Badge>;
}

export function GitSettings({ settings, onChange }: Pick<SettingsPageProps, 'settings' | 'onChange'>) {
  const update = (field: keyof UserSettings['git'], value: string) => onChange(replace(settings, 'git', { ...settings.git, [field]: value }));
  return <>
    <Group title="Commit identity"><SettingRows>
      <SettingRow title="Author name" description="Authors commits from turns you start, and the checkouts of workspaces you hold."><TextField label="Author name" value={settings.git.authorName} placeholder="Your name" onChange={(value) => update('authorName', value)} /></SettingRow>
      <SettingRow title="Author email" description="Authors commits from turns you start, and the checkouts of workspaces you hold."><TextField label="Author email" type="email" value={settings.git.authorEmail} placeholder="you@example.com" onChange={(value) => update('authorEmail', value)} /></SettingRow>
    </SettingRows></Group>
    <OwnSshKey />
    <PersonGitHubSettings />
  </>;
}

/** The SSH key the viewer's own machines use (`settings.git.get`): their first own machine creates it. Team machines use
 * the team's read-only key, under Settings › GitHub, and push with the GitHub login or token of the workspace's holder. */
function OwnSshKey() {
  const [identity, setIdentity] = useState<{ generation: number; publicKey: string; fingerprint: string } | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void rpcClient.settings.git.get({}).then((result) => {
      if (result.status === 'error') setError(rpcErrorMessage(result.error, 'settings.git.get'));
      else setIdentity(result.value);
    });
  }, []);
  return <Group title="Your SSH key">
    <p className="text-caption text-muted-foreground">The key your own machines use to reach Git hosts. Team machines fetch with the team’s read-only key; while you hold a workspace, its pushes from a team machine use your GitHub login or fine-grained token, below.</p>
    {error ? <p role="alert" className="text-caption text-destructive">{error}</p>
      : identity === undefined ? <p role="status" className="text-caption text-muted-foreground">Loading your SSH key…</p>
      : identity === null ? <EmptyState icon={icon(GitBranch01, 20)} title="No SSH key of yours yet" description="Your first own machine creates it. Add a machine as yours under Settings › Machines." />
      : <div data-own-ssh-key={identity.fingerprint} className="flex flex-col gap-3">
        <SettingRows><Card size="compact"><CardMedia icon={ICONS.git} /><CardHeader><CardTitle>GitSpace Ed25519</CardTitle><CardDescription><span className="font-mono">{identity.fingerprint}</span> · <span className="tabular-nums">generation {identity.generation}</span></CardDescription></CardHeader><CardFooter><Badge color="blue">Yours</Badge></CardFooter></Card></SettingRows>
        <InputCopy value={identity.publicKey} label="Copy your public key" />
        <p className="text-caption text-muted-foreground">Add this public key to <a href="https://github.com/settings/ssh/new" target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">your GitHub account as an authentication key</a>. GitHub imports use it even when you paste an HTTPS browser URL. Your GitHub account still needs access to the repository.</p>
      </div>}
  </Group>;
}

/** The SSH key team machines use: read-only, it only fetches, and a push goes as the workspace's holder. Its public key
 * and how to register it read-only for those who manage team machines, its fingerprint for everyone else. */
function TeamSshKey({ identity }: { identity: SettingsPageProps['teamGitIdentity'] }) {
  return <Group title="Team machines’ SSH key">
    {identity === null ? <EmptyState icon={icon(GitBranch01, 20)} title="No team SSH key yet" description="The first team machine creates it." />
      : <div data-team-ssh-key={identity.fingerprint} className="flex flex-col gap-3">
        <SettingRows><Card size="compact"><CardMedia icon={ICONS.git} /><CardHeader><CardTitle>GitSpace Ed25519</CardTitle><CardDescription><span className="font-mono">{identity.fingerprint}</span> · <span className="tabular-nums">generation {identity.generation}</span></CardDescription></CardHeader><CardFooter><Badge color="gray">Team</Badge><Badge color="gray">Read-only</Badge></CardFooter></Card></SettingRows>
        <p className="text-caption text-muted-foreground">Team machines fetch with this key and never push with it: a push goes as the person holding the workspace, with their own GitHub login or fine-grained token, and a turn no person started can’t push where the team’s GitHub App isn’t installed.</p>
        {identity.publicKey === null ? <p className="text-caption text-muted-foreground">Owners and Admins see its public key and register it.</p> : <>
          <InputCopy value={identity.publicKey} label="Copy the team machines’ public key" />
          <p className="text-caption text-muted-foreground">Register it read-only: as a <a href="https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys#deploy-keys" target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">deploy key</a> on each repository, with write access left off, or on a machine user that can only read. Never add it to a person’s GitHub account.</p>
        </>}
      </div>}
  </Group>;
}

/** The scope, capabilities and lifetime of a new client. With `ceiling` (an MCP grant from a server that sends one):
 * only the projects the person is in, with their role there, the whole account only when their account role allows it,
 * capabilities in `refusals` disabled with the reason, and an expiry within a year. */
export function ClientPermissions({ projects, projectId, setProjectId, capabilities, setCapabilities, ttl, setTtl, ttls, id, ceiling, refusals }: {
  projects: ReadonlyArray<{ id: string; name: string }>;
  projectId: string;
  setProjectId: (value: string) => void;
  capabilities: DeviceCapability[];
  setCapabilities: (value: DeviceCapability[]) => void;
  ttl: string;
  setTtl: (value: string) => void;
  ttls: ReadonlyArray<{ value: string; label: string }>;
  id: string;
  ceiling: SliceCeiling | null;
  refusals: ReadonlyMap<DeviceCapability, string>;
}) {
  const scopes = ceiling
    ? [...(ceiling.wholeAccount === null ? [{ value: '', label: 'Whole team' }] : []), ...ceiling.projects.map((project) => ({ value: project.id, label: `${project.name} · ${project.roleName}` }))]
    : [{ value: '', label: 'Whole team' }, ...projects.map((project) => ({ value: project.id, label: project.name }))];
  return <SettingRows>
    <SettingRow title="Scope" description={ceiling ? `${ceiling.wholeAccount ? `${ceiling.wholeAccount}. ` : ''}${ceiling.holder === undefined ? 'Only projects you’re in; in each, the client acts with your project role there.' : `Only projects ${ceiling.holder} is in; in each, the client acts with its project role there.`}` : 'Everything, or one project.'}>
      <Select value={projectId} onValueChange={(value) => setProjectId(value ?? '')}><SelectTrigger aria-label="Scope" placeholder={ceiling?.wholeAccount ? 'Pick a project' : 'Whole team'} />{selectOptions(scopes)}</Select>
    </SettingRow>
    {CLIENT_CAPABILITIES.map((capability) => {
      const refused = refusals.get(capability.id) ?? null;
      return <SettingRow key={capability.id} title={capability.label} description={refused ?? capability.description}>
        <Switch label={capability.label} disabled={refused !== null} checked={refused === null && capabilities.includes(capability.id)} onToggle={() => setCapabilities(capabilities.includes(capability.id) ? capabilities.filter((value) => value !== capability.id) : [...capabilities, capability.id])} />
      </SettingRow>;
    })}
    <SettingRow title="Expires" description="Expired access stops working without a revoke.">
      <Select value={ttl} onValueChange={(value) => { if (value) setTtl(value); }}><SelectTrigger aria-label="Expires" id={`${id}-ttl`} />{selectOptions(ttls)}</Select>
    </SettingRow>
  </SettingRows>;
}

function ComposioSetupDialog({ open, onOpenChange, setup, onPut, onDelete }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  setup: ComposioSetupRpcView | null;
  onPut: (apiKey: string) => Promise<void>;
  onDelete: () => Promise<void>;
}) {
  const [apiKey, setApiKey] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    setPending(true);
    setError(null);
    try {
      await onPut(apiKey);
      setApiKey('');
      onOpenChange(false);
    } catch (failure) {
      setError(rpcErrorMessage(failure, 'Save integration API key'));
    } finally {
      setPending(false);
    }
  };
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{setup?.source === 'account' ? 'Replace Composio API key' : 'Set up Composio'}</DialogTitle>
        <DialogDescription>Paste an API key from your Composio dashboard. GitSpace validates it, encrypts it in the team’s vault, and never shows it again.</DialogDescription>
      </DialogHeader>
      <form id="composio-setup-form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <InputGroup className="w-full"><InputField index={0} label="Composio API key" type="password" autoComplete="off" value={apiKey} onChange={setApiKey} placeholder="Enter API key" autoFocus required /></InputGroup>
        {error ? <p role="alert" className="pt-2 text-caption text-destructive">{error}</p> : null}
      </form>
      <DialogFooter>
        {setup?.source === 'account' ? <Button variant="ghost" type="button" disabled={pending} onClick={() => { if (window.confirm('Remove your Composio API key? Connected plugins will stop working unless a platform key is available.')) settle(onDelete().then(() => onOpenChange(false))); }}>Remove</Button> : null}
        <Button variant="secondary" type="button" onClick={() => onOpenChange(false)}>Cancel</Button>
        <Button variant="primary" type="submit" form="composio-setup-form" loading={pending} disabled={apiKey.trim().length < 16}>Save API key</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

/** A device's scope as Settings names it: `user` is the whole team; a project or workspace scope shows as stored. */
export function deviceScopeName(scope: string): string {
  return scope === 'user' ? 'Whole team' : scope;
}

/** The viewer's own signed-in browsers: `devices` holds only theirs. */
function BrowserRows({ devices, onRevokeDevice, onSignOut }: Pick<SettingsPageProps, 'devices' | 'onRevokeDevice' | 'onSignOut'>) {
  if (devices === null) return <EmptyState icon={icon(Monitor01)} title="Loading signed-in browsers…" />;
  const browsers = devices.filter(device => device.kind === 'browser');
  if (browsers.length === 0) return <EmptyState icon={icon(Monitor01)} title="No signed-in browser" description="Each browser you sign in to GitSpace has its own revocable key." />;
  return <SettingRows>{browsers.map(device => <SettingRow key={device.deviceId} title={<>{device.label}{device.current ? <Badge color="green">This browser</Badge> : null}</>} description={<>{deviceScopeName(device.scope)} · enrolled {new Date(device.boundAt).toLocaleString()}{device.expiresAt ? ` · expires ${new Date(device.expiresAt).toLocaleString()}` : ''}{device.revokedAt ? ` · revoked ${new Date(device.revokedAt).toLocaleString()}` : ''}</>}>
    {device.revokedAt ? <Badge color="gray">Revoked</Badge> : !device.active ? <Badge color="amber">Inactive</Badge> : device.current
      ? <Button variant="ghost" size="compact" onClick={() => { if (window.confirm('Sign out this browser? Signed-in browsers and clients it authorized also lose access. Use your recovery key to reconnect independently.')) settle(onSignOut()); }}>Sign out</Button>
      : <Button variant="ghost" size="compact" onClick={() => { if (window.confirm(`Revoke ${device.label}? It and the signed-in browsers or clients it authorized will lose access within seconds.`)) settle(onRevokeDevice(device.deviceId)); }}>Revoke</Button>}
  </SettingRow>)}</SettingRows>;
}

/**
 * The legacy API clients the viewer sees (TEAMS-DESIGN §10): GitSpace no longer creates them, and each is revoked on
 * its date. "Make a bot for this", for those who manage bots, opens Create bot on People & roles with the client's
 * name; a bot signs in with a client secret in its place. Shown only while one is left.
 */
function LegacyApiClients({ clients, onRevokeDevice }: { clients: readonly DeviceView[] } & Pick<SettingsPageProps, 'onRevokeDevice'>) {
  const viewer = useViewer();
  const makesBots = viewer !== null && whyAccount(viewer.accountRole, 'account.bots') === null;
  return <Group title="API clients (legacy)">
    <p className="text-caption text-muted-foreground">GitSpace no longer creates API clients. Each keeps working until the date shown, then is revoked. {makesBots ? 'Make a bot for each script or service: it signs in with its own client secret, with its own roles.' : 'An Owner or Admin can make a bot to replace one: it signs in with its own client secret.'}</p>
    <SettingRows>{clients.map(device => <SettingRow key={device.deviceId} title={<span data-legacy-client={device.deviceId}>{device.label}</span>}
      description={<>{deviceScopeName(device.scope)} · enrolled {new Date(device.boundAt).toLocaleString()} · <span className="text-foreground">revoked {new Date(device.revokesAt ?? '').toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}</span>{device.active ? '' : ' · inactive'}</>}>
      {makesBots ? <Button variant="secondary" size="compact" data-make-bot={device.deviceId} onClick={() => navigateProductUrl(newBotUrl(device.label))}>Make a bot for this</Button> : null}
      <Button variant="ghost" size="compact" onClick={() => { if (window.confirm(`Revoke ${device.label}? It will lose access within seconds.`)) settle(onRevokeDevice(device.deviceId)); }}>Revoke</Button>
    </SettingRow>)}</SettingRows>
  </Group>;
}

/** One-time bearer values live only in this mounted MCP clients page. */
export function McpAccessSettings({ projects, canManageMcp, canCreateMcp, onMcpStatus, onMcpCreate, onMcpRotate, onMcpDisable, onMcpRegrant }: McpAccessActions & { projects: ReadonlyArray<{ id: string; name: string }> }) {
  const [view, setView] = useState<McpAccessView | null>(null);
  const [editing, setEditing] = useState<McpConnectionView | null>(null);
  const [action, setAction] = useState<{ kind: 'create'; inviteId: string } | { kind: 'rotate' | 'disable'; connection: McpConnectionView } | null>(null);
  const [secret, setSecret] = useState<{ token: string; endpoint: string; label: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [label, setLabel] = useState('');
  const [projectId, setProjectId] = useState('');
  const [capabilities, setCapabilities] = useState<DeviceCapability[]>(['rpc.read', 'session.prompt']);
  const [ttl, setTtl] = useState('never');
  const [recovery, setRecovery] = useState<{ stepUp: StepUp; proof: string | null } | null>(null);
  // A server that sends the person's ceiling gets the slice picker: capabilities above their roles are disabled with the
  // reason and never granted. One that predates it gets the account-wide picker.
  const ceiling = view?.ceiling ?? null;
  const refusals = ceiling ? sliceCapabilityRefusals(ceiling, projectId ? [projectId] : ceiling.wholeAccount === null ? null : []) : new Map<DeviceCapability, string>();
  const granted = capabilities.filter(capability => !refusals.has(capability));
  const ttls = ceiling ? MCP_GRANT_TTLS : UNCAPPED_GRANT_TTLS;
  // Powerful permissions take an `mcp-token.create` step-up naming the new connection's invitation, prefetched while ticked.
  const powerful = action?.kind === 'create' && granted.some(capability => MCP_STEP_UP_CAPABILITIES[capability]);
  const confirming = useStepUp(action?.kind === 'create' && powerful ? { purpose: 'mcp-token.create', targets: [action.inviteId] } : null);
  const challenge = confirming.value;
  const recovered = recovery && recovery.stepUp === challenge ? recovery : null;
  const confirmed = !powerful || (challenge !== null && (recovered !== null || challenge.passkeyAvailable));
  const alive = useRef(false);
  const status = useRef(onMcpStatus);
  status.current = onMcpStatus;
  const refresh = async (): Promise<void> => {
    setLoading(true);
    try {
      const result = await status.current();
      if (alive.current) {
        // Never allow a credential returned by a server into status state.
        const { token: _token, connectionId: _connectionId, ...next } = result;
        setView(next);
      }
    } catch (failure) {
      if (alive.current) { setView(null); setError(rpcErrorMessage(failure, 'Read MCP status')); }
    } finally {
      if (alive.current) setLoading(false);
    }
  };
  useEffect(() => {
    alive.current = true;
    if (canManageMcp) void refresh();
    else { setView(null); setLoading(false); setSecret(null); setAction(null); }
    return () => { alive.current = false; };
  }, [canManageMcp]);
  const close = (): void => { if (!pending) { setAction(null); setSecret(null); } };
  const submit = async (): Promise<void> => {
    if (!view || !action || pending) return;
    // The passkey runs first in the click: Safari runs WebAuthn only inside a gesture.
    const proof = powerful && challenge ? (recovered ? Promise.resolve(recovered.proof) : challenge.withPasskey()) : Promise.resolve(null);
    setPending(true);
    setError(null);
    try {
      const result = action.kind === 'create'
        ? await onMcpCreate(view.revision, { label: label.trim(), scope: projectId ? { kind: 'project', projectId } : { kind: 'user' }, capabilities: granted, ttlMs: ttls.find(option => option.value === ttl)?.ms ?? null, inviteId: action.inviteId, stepUp: await proof })
        : action.kind === 'rotate' ? await onMcpRotate(view.revision, action.connection.connectionId) : await onMcpDisable(view.revision, action.connection.connectionId);
      if (alive.current) {
        const { token, connectionId, ...next } = result;
        setView(next);
        const connection = next.connections.find(candidate => candidate.connectionId === connectionId);
        setSecret(token && connection ? { token, endpoint: next.endpoint, label: connection.label } : null);
        setAction(null);
      }
    } catch (failure) {
      if (alive.current) { setError(powerful ? stepUpErrorMessage(failure, 'Could not add the MCP connection.') : rpcErrorMessage(failure, 'Change MCP access')); setAction(null); }
    } finally {
      // Reconcile once, including ambiguous failures; never retry a mutation.
      if (alive.current) { await refresh(); setPending(false); }
    }
  };
  const regrant = async (connection: McpConnectionView, draft: Omit<McpAccessDraft, 'stepUp'>, proof: Promise<string | null>): Promise<void> => {
    if (!view || pending) return;
    setPending(true);
    setError(null);
    try {
      const { token: _token, connectionId: _connectionId, ...next } = await onMcpRegrant(view.revision, connection.connectionId, { ...draft, stepUp: await proof });
      if (alive.current) setView(next);
    } catch (failure) {
      if (alive.current) setError(stepUpErrorMessage(failure, 'Could not change the connection’s access.'));
    } finally {
      // Reconcile once, including ambiguous failures; never retry a mutation.
      if (alive.current) { setEditing(null); await refresh(); setPending(false); }
    }
  };
  const open = (next: NonNullable<typeof action>): void => {
    setError(null);
    setSecret(null);
    setLabel('');
    setProjectId(ceiling?.wholeAccount ? ceiling.projects[0]?.id ?? '' : '');
    setCapabilities(['rpc.read', 'session.prompt']);
    setTtl(ceiling ? '30d' : 'never');
    setRecovery(null);
    setAction(next);
  };
  const target = action && action.kind !== 'create' ? action.connection.label : '';
  const revokesOAuth = action?.kind === 'disable' && action.connection.oauth !== null;
  return <Group title="MCP">
    <SettingRows>
      <SettingRow title="GitSpace MCP" description="Your MCP clients, connected over Streamable HTTP. Each acts as you and has its own token, permissions, and revocation; others’ clients are not listed here (Owners and Admins revoke them in People). Apps that sign in with OAuth (Claude, ChatGPT, Claude Code) only need the endpoint: they ask you to allow them here.">
        {loading ? <Badge color="gray">Loading…</Badge> : view ? null : <Badge color="gray">Unavailable</Badge>}
      </SettingRow>
      {view ? <SettingRow title="Endpoint" description={view.endpoint}>{null}</SettingRow> : null}
      {view?.connections.map(connection => {
        const scope = connection.scope;
        const projectIds = scope?.kind === 'project' ? [scope.projectId] : scope?.kind === 'projects' ? scope.projectIds : [];
        const scopeText = projectIds.length === 0 ? 'Whole team' : `${projectIds.length === 1 ? 'Project' : 'Projects'}: ${projectIds.map(projectId => projects.find(project => project.id === projectId)?.name ?? projectId).join(', ')}`;
        const { oauth } = connection;
        return <SettingRow key={connection.connectionId} title={<>{connection.label}<Badge color={connection.active ? 'green' : 'amber'}>{connection.active ? 'Active' : 'Inactive grant'}</Badge>{oauth ? <Badge color="blue">OAuth</Badge> : null}</>}
          description={<>{oauth ? <span className="mb-1 block">{oauth.client.registration === 'metadata-document' ? `Connected through OAuth by ${oauth.client.host ?? oauth.client.clientId}` : `Connected through OAuth by an app that registered itself${oauth.client.host ? ` and names ${oauth.client.host}` : ''}`} · returns to {oauth.redirectHost}</span> : null}{scopeText}<span className="mt-1 block">{connection.capabilities.join(', ')}</span><span className="mt-1 block">{connection.expiresAt ? `Expires ${new Date(connection.expiresAt).toLocaleString()}` : 'Until revoked'}</span>{connection.active ? null : <span className="mt-1 block">Its grant was revoked or expired. {oauth ? 'Revoke it to remove it, then connect the app again.' : 'Disable it and add a new connection.'}</span>}</>}>
          {canManageMcp ? <div className="flex gap-2">
            <Button variant="ghost" size="compact" disabled={pending || loading || !connection.active || !canCreateMcp} onClick={() => { setError(null); setSecret(null); setEditing(connection); }}>Edit</Button>
            {oauth ? null : <Button variant="ghost" size="compact" disabled={pending || loading || !connection.active} onClick={() => open({ kind: 'rotate', connection })}>Rotate token</Button>}
            <Button variant="ghost" size="compact" disabled={pending || loading} onClick={() => open({ kind: 'disable', connection })}>{oauth ? 'Revoke' : 'Disable'}</Button>
          </div> : null}
        </SettingRow>;
      })}
    </SettingRows>
    {!canManageMcp ? <p className="text-caption text-muted-foreground">Manage MCP from an active team-wide browser with Device management permission.</p> : <>
      {!canCreateMcp ? <p className="text-caption text-muted-foreground">This browser cannot delegate access. Use a delegating browser to add a connection.</p> : null}
      <div className="flex flex-wrap gap-2 pt-3">
        <Button variant="primary" size="compact" disabled={!view || !canCreateMcp || loading || pending} onClick={() => open({ kind: 'create', inviteId: crypto.randomUUID() })}>Add connection</Button>
        <Button variant="ghost" size="compact" disabled={pending || loading} onClick={() => { setError(null); void refresh(); }}>Refresh status</Button>
      </div>
    </>}
    {error ? <p role="alert" className="mt-3 text-caption text-destructive">{error}</p> : null}
    <Dialog open={action !== null || secret !== null} onOpenChange={(next) => { if (!next) close(); }}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{secret ? `Copy the token for ${secret.label}` : action?.kind === 'create' ? 'Add an MCP connection' : action?.kind === 'rotate' ? `Rotate the token for ${target}?` : `${revokesOAuth ? 'Revoke' : 'Disable'} ${target}?`}</DialogTitle>
          <DialogDescription>{secret ? 'Shown once. Copy it now and keep it private. Closing this dialog clears the token; it cannot be retrieved later.' : action?.kind === 'create' ? 'Authorize a dedicated MCP client with the scope, permissions, and lifetime you choose. The private signing key stays in the vault.' : action?.kind === 'rotate' ? 'This connection\'s current token stops working immediately. Update the clients that use it with the new token. Other connections are unaffected.' : revokesOAuth ? 'This app\'s access and refresh tokens stop working immediately, its client grant is revoked and the connection is removed. To use it again, connect it again from the app. Other connections are unaffected.' : 'This connection\'s token stops working immediately and its client grant is revoked. Other connections are unaffected.'}</DialogDescription>
        </DialogHeader>
        {secret ? <div className="flex min-w-0 flex-col gap-4">
          <InputCopy label="Streamable HTTP URL" value={secret.endpoint} />
          <InputCopy label="Bearer token" value={secret.token} />
          <InputCopy label="MCP client configuration" value={JSON.stringify({ mcpServers: { gitspace: { type: 'http', url: secret.endpoint, headers: { Authorization: `Bearer ${secret.token}` } } } }, null, 2)} />
          <p className="text-caption text-muted-foreground">Choose Streamable HTTP in your client and send the token in the Authorization header, not the URL. Clients may use different configuration formats.</p>
        </div> : action?.kind === 'create' ? <fieldset disabled={pending} className="flex min-w-0 flex-col gap-4">
          <InputGroup className="w-full"><InputField index={0} label="Label" value={label} placeholder="Laptop, CI, Claude Desktop" onChange={setLabel} autoFocus required /></InputGroup>
          <ClientPermissions projects={projects} projectId={projectId} setProjectId={setProjectId} capabilities={capabilities} setCapabilities={setCapabilities} ttl={ttl} setTtl={setTtl} ttls={ttls} id="mcp-client" ceiling={ceiling} refusals={refusals} />
          {powerful ? <section aria-label="Confirm" className="flex flex-col gap-3">
            <p className="text-body text-foreground [text-wrap:pretty]">{challenge?.passkeyAvailable === false ? 'These permissions need a confirmation. This account has no passkey yet, so confirm with your recovery key.' : 'These permissions need your passkey: Add connection asks for it.'}</p>
            {confirming.error ? <p role="alert" className="text-caption text-destructive [overflow-wrap:anywhere]">{confirming.error}</p> : null}
            {recovered ? <p role="status" className="text-caption text-foreground">Recovery key accepted. Add the connection to finish.</p> : null}
            {challenge && !recovered ? <StepUpPrompt stepUp={challenge} recoveryOnly onProof={proof => setRecovery({ stepUp: challenge, proof })} /> : null}
          </section> : null}
        </fieldset> : null}
        <DialogFooter>
          <Button variant="secondary" disabled={pending} onClick={close}>{secret ? 'Done' : 'Cancel'}</Button>
          {!secret ? <Button variant="primary" loading={pending} disabled={pending || !view || (action?.kind === 'create' && (!canCreateMcp || granted.length === 0 || (Boolean(ceiling?.wholeAccount) && !projectId) || !label.trim() || !confirmed))} onClick={() => void submit()}>{action?.kind === 'create' ? 'Add connection' : action?.kind === 'rotate' ? 'Rotate and invalidate old token' : revokesOAuth ? 'Revoke connection' : 'Disable connection'}</Button> : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
    {editing ? <McpEditFlow connection={editing} ceiling={ceiling} projects={projects} pending={pending} onCancel={() => { if (!pending) setEditing(null); }} onSave={(draft, proof) => void regrant(editing, draft, proof)} /> : null}
  </Group>;
}

/** Edits one MCP connection's slice with the slice picker. The vault reissues the client's grant under the same
 * connection and revokes the old one, so its token or OAuth sign-in keeps working. A slice that only narrows needs no
 * passkey; one that widens (a project or capability it lacks, or a later expiry) asks for an `mcp-client.slice` step-up
 * naming the new invitation (Q-M4). */
export function McpEditFlow({ connection, ceiling, projects, pending, bot = null, onSave, onCancel }: {
  connection: McpConnectionView;
  ceiling: SliceCeiling | null;
  projects: ReadonlyArray<{ id: string; name: string }>;
  pending: boolean;
  /** The bot whose sign-in this is: widening its client secret takes a `bot.client-secret` step-up naming it. */
  bot?: string | null;
  onSave: (draft: Omit<McpAccessDraft, 'stepUp'>, stepUp: Promise<string | null>) => void;
  onCancel: () => void;
}) {
  const { scope, expiresAt } = connection;
  const [inviteId] = useState(() => crypto.randomUUID());
  const [projectId, setProjectId] = useState(scope?.kind === 'project' ? scope.projectId : scope?.kind === 'projects' ? scope.projectIds[0] ?? '' : '');
  const [capabilities, setCapabilities] = useState<DeviceCapability[]>([...connection.capabilities]);
  const [ttl, setTtl] = useState(expiresAt !== null ? 'keep' : ceiling ? '30d' : 'never');
  const [recovery, setRecovery] = useState<{ stepUp: StepUp; proof: string | null } | null>(null);
  const ttls = [...(expiresAt !== null ? [{ value: 'keep', label: `Keep: until ${new Date(expiresAt).toLocaleString()}` }] : []), ...(ceiling ? MCP_GRANT_TTLS : UNCAPPED_GRANT_TTLS)];
  const refusals = ceiling ? sliceCapabilityRefusals(ceiling, projectId ? [projectId] : ceiling.wholeAccount === null ? null : []) : new Map<DeviceCapability, string>();
  const granted = capabilities.filter(capability => !refusals.has(capability));
  const nextScope: DeviceScope = projectId ? { kind: 'project', projectId } : { kind: 'user' };
  const ttlMs = (): number | null => ttl === 'keep' && expiresAt !== null
    // A minute short of the current expiry: the new grant counts from when the browser signs it, a moment later.
    ? expiresAt - Date.now() - 60_000
    : (ceiling ? MCP_GRANT_TTLS : UNCAPPED_GRANT_TTLS).find(option => option.value === ttl)?.ms ?? null;
  const nextMs = ttl === 'keep' ? null : ttlMs();
  const widens = scope === null || sliceWidens({ scope, capabilities: connection.capabilities, expiresAt },
    { scope: nextScope, capabilities: granted, expiresAt: ttl === 'keep' ? expiresAt : nextMs === null ? null : Date.now() + nextMs });
  const confirming = useStepUp(!widens ? null : bot !== null && connection.kind === 'client-secret' ? { purpose: 'bot.client-secret', targets: [bot, inviteId] } : { purpose: 'mcp-client.slice', targets: [inviteId] });
  const challenge = confirming.value;
  const recovered = recovery && recovery.stepUp === challenge ? recovery : null;
  const confirmed = !widens || (challenge !== null && (recovered !== null || challenge.passkeyAvailable));
  const reached = scope?.kind === 'projects' && scope.projectIds.length > 1 ? scope.projectIds.length : 0;
  const save = (): void => {
    // The passkey runs first in the click: Safari runs WebAuthn only inside a gesture.
    const stepUp = widens && challenge ? (recovered ? Promise.resolve(recovered.proof) : challenge.withPasskey()) : Promise.resolve(null);
    onSave({ label: connection.label, scope: nextScope, capabilities: granted, ttlMs: ttlMs(), inviteId }, stepUp);
  };
  return <Dialog open onOpenChange={(next) => { if (!next) onCancel(); }}>
    <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>Edit {connection.label}</DialogTitle>
        <DialogDescription>Choose what this client may reach. Its {connection.oauth ? 'sign-in' : connection.kind === 'client-secret' ? 'client secret' : 'token'} keeps working: GitSpace reissues its grant and revokes the old one. Narrowing applies straight away; widening asks for your passkey.</DialogDescription>
      </DialogHeader>
      <fieldset disabled={pending} className="flex min-w-0 flex-col gap-4">
        {reached ? <p className="text-caption text-muted-foreground">This client reaches {reached} projects; saving keeps only the one you pick.</p> : null}
        <ClientPermissions projects={projects} projectId={projectId} setProjectId={setProjectId} capabilities={capabilities} setCapabilities={setCapabilities} ttl={ttl} setTtl={setTtl} ttls={ttls} id="mcp-edit" ceiling={ceiling} refusals={refusals} />
        {widens ? <section aria-label="Confirm" className="flex flex-col gap-3">
          <p className="text-body text-foreground [text-wrap:pretty]">{challenge?.passkeyAvailable === false ? 'This widens the client’s access. This account has no passkey yet, so confirm with your recovery key.' : 'This widens the client’s access: Widen access asks for your passkey.'}</p>
          {confirming.error ? <p role="alert" className="text-caption text-destructive [overflow-wrap:anywhere]">{confirming.error}</p> : null}
          {recovered ? <p role="status" className="text-caption text-foreground">Recovery key accepted. Widen access to finish.</p> : null}
          {challenge && !recovered ? <StepUpPrompt stepUp={challenge} recoveryOnly onProof={proof => setRecovery({ stepUp: challenge, proof })} /> : null}
        </section> : null}
      </fieldset>
      <DialogFooter>
        <Button variant="secondary" disabled={pending} onClick={onCancel}>Cancel</Button>
        <Button variant="primary" loading={pending} disabled={pending || granted.length === 0 || (Boolean(ceiling?.wholeAccount) && !projectId) || !confirmed} onClick={save}>{widens ? 'Widen access' : 'Save'}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

const SECURITY_KEY_TRANSPORTS: Readonly<Record<string, true>> = { usb: true, nfc: true, ble: true };
/** Enrollment failures the authenticator raised before GitSpace saw anything: the challenge and step-up proof stay usable. */
const UNSPENT_ENROLLMENT_FAILURES: Readonly<Record<string, true>> = { PASSKEY_CANCELLED: true, PASSKEY_EXISTS: true, PASSKEY_ORIGIN: true };

function passkeyKind(passkey: PasskeyView): string {
  if (passkey.backupEligible) return 'Synced passkey';
  return passkey.transports.some(transport => SECURITY_KEY_TRANSPORTS[transport] === true) ? 'Security key' : 'Device passkey';
}

function EnrollPasskeyDialog({ activeCount, onClose, onEnrolled }: { activeCount: number; onClose: () => void; onEnrolled: () => Promise<void> }) {
  const enrollment = useRenewing('enroll', preparePasskeyEnrollment, prepared => Math.min(prepared.expiresAt, prepared.stepUp?.expiresAt ?? prepared.expiresAt), 'Could not start passkey enrollment.');
  // A step-up proof answers one registration challenge: a renewed enrollment needs a new one.
  const [confirmed, setConfirmed] = useState<{ enrollment: PasskeyEnrollment; proof: string | null } | null>(null);
  const [label, setLabel] = useState(activeCount === 0 ? 'Passkey' : `Passkey ${activeCount + 1}`);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = enrollment.value;
  const ready = current !== null && (current.stepUp === null || confirmed?.enrollment === current);
  const create = () => {
    if (!current || !ready || busy || !label.trim()) return;
    const pending = current.create(label, confirmed?.enrollment === current ? confirmed.proof : null);
    setBusy(true);
    setError(null);
    pending.then(async () => { await onEnrolled(); onClose(); }, (cause: unknown) => {
      setError(stepUpErrorMessage(cause, 'Could not enroll the passkey.'));
      if (!(cause instanceof PasskeyError && UNSPENT_ENROLLMENT_FAILURES[cause.code])) enrollment.renew();
    }).finally(() => setBusy(false));
  };
  return <Dialog open onOpenChange={next => { if (!next) onClose(); }}>
    <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>{activeCount === 0 ? 'Enroll this device' : 'Add a passkey'}</DialogTitle>
        <DialogDescription>A passkey signs this account in on new browsers and confirms sensitive actions. Your device, password manager or security key keeps it; GitSpace stores only its public key.</DialogDescription>
      </DialogHeader>
      {enrollment.error ? <p role="alert" className="text-caption text-destructive">{enrollment.error}</p> : null}
      {current === null
        ? enrollment.error ? null : <p role="status" className="text-caption text-muted-foreground">Preparing…</p>
        : !ready && current.stepUp
          ? <div className="flex flex-col gap-3">
            <p className="text-caption text-foreground">Confirm with an existing passkey, or your recovery key, before adding another.</p>
            <StepUpPrompt stepUp={current.stepUp} onProof={proof => setConfirmed({ enrollment: current, proof })} />
          </div>
          : <InputGroup className="w-full"><InputField index={0} label="Passkey name" value={label} onChange={setLabel} placeholder="Laptop, phone, security key" autoComplete="off" disabled={busy} required /></InputGroup>}
      {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
      <DialogFooter>
        <Button variant="secondary" className={TAP} disabled={busy} onClick={onClose}>Cancel</Button>
        {ready ? <Button variant="primary" className={TAP} loading={busy} disabled={busy || !label.trim()} onClick={create}>Create passkey</Button> : null}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

function RevokePasskeyDialog({ passkey, onClose, onRevoked }: { passkey: PasskeyView; onClose: () => void; onRevoked: () => Promise<void> }) {
  const stepUp = useStepUp({ purpose: 'passkey.revoke', targets: [passkey.credentialId] });
  const [error, setError] = useState<string | null>(null);
  const revoke = async (proof: string | null) => {
    setError(null);
    try {
      await revokePasskey(passkey.credentialId, proof);
    } catch (cause) {
      setError(stepUpErrorMessage(cause, 'Could not revoke the passkey.'));
      stepUp.renew();
      return;
    }
    await onRevoked();
    onClose();
  };
  return <Dialog open onOpenChange={next => { if (!next) onClose(); }}>
    <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>Revoke {passkey.label || 'this passkey'}?</DialogTitle>
        <DialogDescription>Revoking stops this passkey from signing in, confirming actions and connecting browsers. Signed-in browsers it already connected keep working until you revoke them under Signed-in browsers.</DialogDescription>
      </DialogHeader>
      {stepUp.error ? <p role="alert" className="text-caption text-destructive">{stepUp.error}</p> : null}
      <StepUpPrompt stepUp={stepUp.value} onProof={revoke} />
      {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
      <DialogFooter><Button variant="secondary" className={TAP} onClick={onClose}>Cancel</Button></DialogFooter>
    </DialogContent>
  </Dialog>;
}

/** The account's passkeys, their recovery state, and enrolling or revoking one; each change asks for a step-up. */
export function PasskeySettings({ devices }: Pick<SettingsPageProps, 'devices'>) {
  const [list, setList] = useState<PasskeyListView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [enrolling, setEnrolling] = useState(false);
  const [revoking, setRevoking] = useState<PasskeyView | null>(null);
  const [supported] = useState(passkeysSupported);
  const refresh = async (): Promise<void> => {
    try { setList(await listPasskeys()); setError(null); }
    catch (cause) { setError(stepUpErrorMessage(cause, 'Could not list passkeys.')); }
  };
  useEffect(() => { void refresh(); }, []);
  const active = list?.passkeys.filter(passkey => passkey.revokedAt === null).length ?? 0;
  return <Group title="Passkeys">
    <p className="text-caption text-muted-foreground [text-wrap:pretty]">Passkeys sign this account in on new browsers and confirm sensitive actions: connecting a browser, changing passkeys, and answering secure-input requests.</p>
    {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
    {list === null
      ? error ? null : <EmptyState icon={icon(Key01)} title="Loading passkeys…" />
      : list.passkeys.length === 0
        ? <EmptyState icon={icon(Key01, 20)} title="No passkeys enrolled" description="Enroll a passkey from this device, a password manager or a security key." />
        : <SettingRows>{list.passkeys.map(passkey => <SettingRow key={passkey.credentialId}
          title={<span className="flex flex-wrap items-center gap-2"><span className="[overflow-wrap:anywhere]">{passkey.label || 'Passkey'}</span><Badge color="gray">{passkeyKind(passkey)}</Badge>{passkey.revokedAt === null ? null : <Badge color="red">Revoked</Badge>}</span>}
          description={<>Enrolled {new Date(passkey.createdAt).toLocaleDateString()} by {devices?.find(device => device.deviceId === passkey.enrolledBy)?.label ?? 'a browser no longer listed'} · {passkey.lastUsedAt === null ? 'never used' : `last used ${formatRelativeTime(new Date(passkey.lastUsedAt))}`}{passkey.revokedAt === null ? '' : ` · revoked ${new Date(passkey.revokedAt).toLocaleString()}`}</>}>
          {passkey.revokedAt === null ? <Button variant="ghost" size="compact" onClick={() => setRevoking(passkey)}>Revoke</Button> : null}
        </SettingRow>)}</SettingRows>}
    {list !== null && active === 0 ? <p role="note" className="text-caption text-foreground [text-wrap:pretty]">Enroll a passkey. Secure input needs one, and it signs you in on new browsers without a link.</p> : null}
    {list !== null && active === 1 ? <p role="note" className="text-caption text-foreground [text-wrap:pretty]">Add a second passkey, preferably from a different provider (a security key such as a YubiKey, or another platform’s passkey), or make sure you kept the recovery key. Losing every passkey and browser leaves no way back in.</p> : null}
    <SettingRows>
      <SettingRow title="Active passkeys" description="Each one can sign in on a new browser and confirm sensitive actions."><Badge color={active > 1 ? 'green' : 'amber'}><span className="tabular-nums">{list === null ? '…' : active}</span></Badge></SettingRow>
      <SettingRow title="Recovery key" description="A recovery key (gsr_…) exists for this account. GitSpace never stores it and cannot tell whether you kept it."><Badge color="gray">Not stored</Badge></SettingRow>
    </SettingRows>
    <div className="pt-3"><Button variant="secondary" size="compact" className="w-full sm:w-auto" disabled={!supported || list === null} onClick={() => setEnrolling(true)} leadingIcon={glyph(Key01)}>{active === 0 ? 'Enroll this device' : 'Add a passkey'}</Button></div>
    {supported ? null : <p className="text-caption text-muted-foreground">This browser cannot create passkeys. Open GitSpace in a browser with passkey support to enroll one.</p>}
    {enrolling ? <EnrollPasskeyDialog activeCount={active} onClose={() => setEnrolling(false)} onEnrolled={refresh} /> : null}
    {revoking ? <RevokePasskeyDialog passkey={revoking} onClose={() => setRevoking(null)} onRevoked={refresh} /> : null}
  </Group>;
}

/** Composio, the plugin provider: its account API key, set up from Plugins; `?setup=composio` opens its dialog. */
export function ComposioSettings({ composioSetup, machineViewer, onPutComposioSetup, onDeleteComposioSetup }: Pick<SettingsPageProps, 'composioSetup' | 'machineViewer' | 'onPutComposioSetup' | 'onDeleteComposioSetup'>) {
  const [composioOpen, setComposioOpen] = useState(() => typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('setup') === 'composio');
  return <Group title="Plugin providers">
    <SettingRows>
      <SettingRow title="Composio" description={composioSetup?.source === 'account' ? <>Encrypted team credential · updated {composioSetup.updatedAt?.toLocaleString() ?? 'recently'}</> : composioSetup?.source === 'platform' ? 'Provided by this GitSpace deployment' : 'Connect hosted apps without copying OAuth credentials into workspaces.'}>
        <Badge color={composioSetup?.configured ? 'green' : 'gray'}>{composioSetup?.configured ? 'Configured' : 'Not configured'}</Badge>
        {machineViewer === null || whyAccount(machineViewer.accountRole, 'account.connections') === null ? <Button variant="secondary" size="compact" onClick={() => setComposioOpen(true)}>{composioSetup?.source === 'account' ? 'Replace key' : 'Set up'}</Button> : null}
      </SettingRow>
    </SettingRows>
    <ComposioSetupDialog open={composioOpen} onOpenChange={setComposioOpen} setup={composioSetup} onPut={onPutComposioSetup} onDelete={onDeleteComposioSetup} />
  </Group>;
}

/**
 * The viewer's passkeys, signed-in browsers and, while any is left, legacy API clients: only their own, whatever their
 * role. `devices.list` gives an Owner or Admin everyone's; People & roles shows those with whose each one is.
 */
export function PasskeysAndDevicesSettings({
  devices, onRevokeDevice, onSignOut,
  canConnectBrowser, onPrepareBrowserInvitation, onCreateBrowserInvitation, onBrowserInvitationStatus, onCancelBrowserInvitation, onBrowserConnected,
}: Pick<SettingsPageProps, 'devices' | 'onRevokeDevice' | 'onSignOut'> & BrowserConnectionActions) {
  const [browserOpen, setBrowserOpen] = useState(false);
  const viewer = useViewer();
  const own = devices === null || viewer === null ? null : devices.filter(device => device.principalId === viewer.principalId);
  const legacy = own?.filter(device => device.revokesAt !== null) ?? [];
  return <>
    <PasskeySettings devices={own} />
    <Group title="Signed-in browsers">
      <p className="text-caption text-muted-foreground">Browsers signed in to GitSpace with a passkey or a link, each with its own key. The paired Chromes agents use are under Settings › Browsers.</p>
      <BrowserRows devices={own} onRevokeDevice={onRevokeDevice} onSignOut={onSignOut} />
      <div className="pt-3"><Button variant="secondary" size="compact" disabled={!canConnectBrowser} onClick={() => setBrowserOpen(true)} leadingIcon={glyph(Monitor01)}>Connect another browser</Button></div>
      {!canConnectBrowser && devices !== null ? <p className="text-caption text-muted-foreground">This browser cannot grant full team access. Use your recovery key on the other browser instead.</p> : null}
      {browserOpen ? <ConnectBrowserDialog open={browserOpen} onOpenChange={setBrowserOpen} canConnectBrowser={canConnectBrowser} onPrepareBrowserInvitation={onPrepareBrowserInvitation} onCreateBrowserInvitation={onCreateBrowserInvitation} onBrowserInvitationStatus={onBrowserInvitationStatus} onCancelBrowserInvitation={onCancelBrowserInvitation} onBrowserConnected={onBrowserConnected} /> : null}
    </Group>
    {legacy.length ? <LegacyApiClients clients={legacy} onRevokeDevice={onRevokeDevice} /> : null}
  </>;
}

function CloudImagePicker({ value, onChange }: { value: CloudImageSelection; onChange(value: CloudImageSelection): void }) {
  return <div className="space-y-3">
    <Select value={value.kind} onValueChange={(kind) => onChange(kind === 'custom' ? { kind, image: '' } : { kind: 'platform-default' })}>
      <SelectTrigger aria-label="Cloud image source" />{selectOptions([{ value: 'platform-default', label: 'Platform default (pin current digest)' }, { value: 'custom', label: 'Custom immutable OCI image' }])}
    </Select>
    {value.kind === 'custom' ? <TextField label="Immutable OCI image" value={value.image} placeholder="registry.example.com/team/image@sha256:…" onChange={(image) => onChange({ kind: 'custom', image })} /> : null}
    <p className="text-caption text-muted-foreground">Any registry image with compatible GitSpace provider and control interfaces is supported; inheriting our base is optional. Use an immutable @sha256 digest. Image choice does not change your separately selected GitSpace runtime release.</p>
    {value.kind === 'custom' && value.image && !cloudImageSelectionSchema.safeParse(value).success ? <p role="alert" className="text-caption text-destructive">Enter a registry-qualified image with a 64-character lowercase SHA-256 digest, not a tag.</p> : null}
  </div>;
}

/** Settings › Machines: the team's (`team`), with every person's own under Everyone for Owners and Admins, or the
 * viewer's own (`yours`). */
export function MachineSettings({ whose, machines, onUpdateMachine, onSetMachineAgentAttach, onSetMachineCommandSandbox, onCreateSandbox, onControlMachine, onDestroyMachine, onRemoveMachine, cloudImages, cloudImageDefault, cloudImageError, onChangeCloudImage, onRecoverCloudImage, onSetCloudImageDefault, machineViewer, machinePeople, onSetMachineOwner, machineProfileDecisions, deployment }: Pick<SettingsPageProps, 'machines' | 'onUpdateMachine' | 'onSetMachineAgentAttach' | 'onSetMachineCommandSandbox' | 'onCreateSandbox' | 'onControlMachine' | 'onDestroyMachine' | 'onRemoveMachine' | 'cloudImages' | 'cloudImageDefault' | 'cloudImageError' | 'onChangeCloudImage' | 'onRecoverCloudImage' | 'onSetCloudImageDefault' | 'machineViewer' | 'machinePeople' | 'onSetMachineOwner' | 'machineProfileDecisions' | 'deployment'> & { whose: 'team' | 'yours' }) {
  const shape = useShape();
  const [setup, setSetup] = useState(false);
  const [sandboxSetup, setSandboxSetup] = useState(false);
  // Owners and Admins manage team machines and give machines (`account.resources`); anyone manages their own.
  const manager = machineViewer === null || whyAccount(machineViewer.accountRole, 'account.resources') === null;
  const yours = (machine: SettingsMachineView) => machine.owner !== undefined && machine.owner === machineViewer?.principalId;
  // Team: the team's machines, and under Everyone (Owners and Admins) everyone else's own. Yours: the viewer's own.
  const listed = machines.filter((machine) => whose === 'yours' ? yours(machine) : machine.owner === undefined);
  const everyone = whose === 'team' && manager ? machines.filter((machine) => machine.owner !== undefined && !yours(machine)) : [];
  const [giving, setGiving] = useState<string | null>(null);
  const [recipient, setRecipient] = useState('team');
  const givingMachine = machines.find((machine) => machine.id === giving) ?? null;
  const [editing, setEditing] = useState<string | null>(null);
  const [notes, setNotes] = useState('');
  const [imageTarget, setImageTarget] = useState<string | null>(null);
  const [imageRecovery, setImageRecovery] = useState<{ machineId: string; operationId: string } | null>(null);
  const [discardCandidate, setDiscardCandidate] = useState(false);
  const [selection, setSelection] = useState<CloudImageSelection>({ kind: 'platform-default' });
  const [useAccountImage, setUseAccountImage] = useState(true);
  // Operations are tracked per key (a machine id, 'image' or 'create'): one hung machine operation never blocks another.
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  // The failing operation's key decides where its error renders: an open image panel shows its own failure beside its action.
  const [actionError, setActionError] = useState<{ key: string; message: string } | null>(null);
  const [discardRequired, setDiscardRequired] = useState<Pick<MachineDiscardRequired, 'message' | 'confirmation' | 'workspaces'> | null>(null);
  const [discardPhrase, setDiscardPhrase] = useState('');
  const operationPending = useRef(new Set<string>());
  const discardMachine = discardRequired ? machines.find((machine) => machine.id === discardRequired.confirmation.machineId) : undefined;
  const requiredPhrase = discardMachine?.label || discardRequired?.confirmation.machineId;
  const discardBusy = discardRequired !== null && pending.has(discardRequired.confirmation.machineId);
  const editingMachine = machines.find((machine) => machine.id === editing) ?? null;
  const run = async (key: string, action: () => Promise<void>) => {
    if (operationPending.current.has(key)) return;
    operationPending.current.add(key);
    setPending(new Set(operationPending.current)); setActionError(null);
    try { await action(); }
    catch (error) {
      if (rpcErrors.machineDiscardRequired.is(error) && error.data.confirmation.machineId === key) {
        setDiscardRequired(error.data);
        setDiscardPhrase('');
      } else setActionError({ key, message: rpcErrorMessage(error, 'Machine settings operation') });
    }
    finally { operationPending.current.delete(key); setPending(new Set(operationPending.current)); }
  };
  const imagePanelError = imageTarget && actionError?.key === 'image' ? actionError.message : null;
  const sectionError = imagePanelError ? cloudImageError : actionError?.message ?? cloudImageError;
  const card = (machine: SettingsMachineView) => {
        const manages = manager || yours(machine);
        const image = cloudImages.find((item) => item.machineId === machine.id);
        const active = cloudImageOperationActive(image);
        const busy = pending.has(machine.id);
        const release = machineReleaseText(deployment, machine.id);
        return <Card key={machine.id} size="compact">
          <CardMedia icon={machine.kind === 'sandbox' ? ICONS.server : ICONS.monitor} />
          <CardHeader>
            <CardTitle>{machine.label}</CardTitle>
            <CardDescription>{machine.kind === 'sandbox' ? 'Temporary cloud machine' : <span className="font-mono">{machine.id}</span>}{machine.notes ? <> · {machine.notes}</> : null}</CardDescription>
            {machine.error ? <p role="alert" className="text-caption text-destructive">{machine.error}</p> : null}
            {deployment ? <p role={release.tone === 'warning' ? 'alert' : undefined} className={`text-caption ${release.tone === 'warning' ? 'text-warning' : 'text-muted-foreground'}`}>{release.text}</p> : null}
            {machine.commandSandbox === 'off' ? <p role="alert" className="text-caption text-warning">Command sandbox off: any workspace’s commands can reach every project on this machine.</p> : null}
            {machine.kind === 'sandbox' ? <div className="space-y-1 text-caption">
              <p className="break-all">Last confirmed image: <span className="font-mono">{image?.currentImage ?? 'Not yet confirmed'}</span></p>
              {image?.desiredImage && image.desiredImage !== image.currentImage ? <p className="break-all">Desired image: <span className="font-mono">{image.desiredImage}</span></p> : null}
              {image?.operation ? <p role="status">Image operation: {image.operation.phase}{image.operation.barrier ? ' · New work blocked on this machine until recovery completes' : ''}</p> : null}
              {image?.operation?.discardApproval ? <p className="text-caption text-destructive">{image.operation.discardReceipt ? 'Candidate stop was verified after explicit discard approval. Only completed workspace checkpoints are recoverable.' : 'Discard of uncheckpointed candidate work is explicitly authorized if checkpointing fails.'}</p> : null}
              {image?.operation?.error ? <p role="alert" className="text-destructive">{image.operation.error}</p> : null}
              {active && image?.operation ? <div className="flex flex-wrap gap-2">
                <Button variant="secondary" size="compact" disabled={busy} onClick={() => void run(machine.id, () => onRecoverCloudImage(machine.id, image.operation!.id, false))}>Continue / retry recovery</Button>
                {cloudImageOperationCancellable(image) ? <Button variant="ghost" size="compact" disabled={busy} onClick={() => void run(machine.id, () => onRecoverCloudImage(machine.id, image.operation!.id, true))}>Cancel and recover original</Button> : <Button variant="secondary" size="compact" disabled={busy || pending.has('image')} onClick={() => {
                  setImageTarget(machine.id); setImageRecovery({ machineId: machine.id, operationId: image.operation!.id });
                  setDiscardCandidate(false);
                  setSelection(image.currentImage ? { kind: 'custom', image: image.currentImage } : { kind: 'platform-default' });
                }}>Recover with another image</Button>}
              </div> : null}
            </div> : null}
          </CardHeader>
          <CardFooter>
            <ScopeBadge whose={machine.owner === undefined ? 'team' : yours(machine) ? 'yours' : { name: machinePeople.find((person) => person.principalId === machine.owner)?.name ?? 'Someone' }} />
            <Badge color={machine.state === 'online' ? 'green' : machine.state === 'error' ? 'amber' : 'gray'}>{machine.state === 'sleeping' ? 'stopping' : machine.state === 'resuming' ? 'starting' : machine.provider !== 'physical' && machine.state === 'offline' && machine.desiredState === 'offline' ? 'stopped' : machine.state}</Badge>
            {manager ? <Button variant="ghost" disabled={busy} onClick={() => { setGiving(machine.id); setRecipient(machine.owner ?? 'team'); }}>Give to …</Button> : null}
            {manages ? <Button variant="ghost" onClick={() => { setEditing(machine.id); setNotes(machine.notes); }}>Notes</Button> : null}
            {manages ? <Switch label="Agents may attach" checked={machine.agentsMayAttach !== false} disabled={busy} onToggle={() => void run(machine.id, () => onSetMachineAgentAttach(machine.id, machine.agentsMayAttach === false))} /> : null}
            {manager ? <Select value={machine.commandSandbox ?? 'on'} disabled={busy} onValueChange={(value) => {
              const next = commandSandboxSettingSchema.parse(value);
              if (next === 'off' && !window.confirm(`Turn the command sandbox off on ${machine.label}?\n\nCommands in any workspace there could then read and change every project, login and key on it.`)) return;
              if (machine.commandSandbox === 'off' && next !== 'off' && !window.confirm(`Turn the command sandbox on on ${machine.label}?\n\nWhat GitSpace runs there now is outside it and is ended: commands and terminals get up to a minute, so save open work first. Declared services start again inside. Other processes people or agents started have to be started again.\n\nThe machine says Full once its computer has restarted.`)) return;
              void run(machine.id, () => onSetMachineCommandSandbox(machine.id, next));
            }}><SelectTrigger aria-label={`Command sandbox on ${machine.label}`} />{selectOptions([{ value: 'on', label: 'Sandbox: on' }, { value: 'required', label: 'Sandbox: required' }, { value: 'off', label: 'Sandbox: off' }])}</Select> : null}
            {manager && machine.kind === 'sandbox' ? <Button variant="ghost" disabled={active || busy || pending.has('image') || machine.state !== 'online'} onClick={() => { setImageTarget(machine.id); setImageRecovery(null); setSelection({ kind: 'platform-default' }); }}>Change image</Button> : null}
            {manages && machine.provider !== 'physical' && (machine.state === 'online' || machine.state === 'offline' || machine.state === 'error') ? <Button variant="ghost" disabled={active || busy} onClick={() => {
              if (machine.state === 'online' && !window.confirm(`Stop ${machine.label}?\n\nGitSpace saves supported workspace state before stopping. If saving fails, the machine stays online.\n\nStopping discards installed packages, machine-local configuration, ignored files, and other files GitSpace has not captured, including files in the machine's home directory. Start restores saved workspaces in a fresh machine environment, not the old disk.`)) return;
              void run(machine.id, () => onControlMachine(machine.state === 'online' ? 'sleep' : 'resume', machine.id));
            }}>{machine.state === 'online' ? 'Stop' : 'Start'}</Button> : null}
            {manages && machine.provider !== 'physical' && machine.state !== 'deleting' ? <Button variant="ghost" disabled={active || busy} onClick={() => { if (window.confirm(`Destroy ${machine.label}? This cannot be undone.`)) void run(machine.id, () => onDestroyMachine(machine.id)); }}>Destroy</Button> : null}
            {manages && machine.provider === 'physical' ? <Button variant="ghost" disabled={active || busy} onClick={() => {
              if (window.confirm(`Remove ${machine.label} from this team?\n\nIts workspaces are detached from it. Files on the computer stay where they are. To use it with GitSpace again, pair it again.\n\nIf you still have this computer, also run \`gitspace machine remove\` on it: that stops its GitSpace daemon.`)) void run(machine.id, () => onRemoveMachine(machine.id));
            }}>Remove</Button> : null}
          </CardFooter>
        </Card>;
  };
  const empty = whose === 'yours'
    ? <EmptyState icon={icon(Server01, 20)} title="No machines of yours" description="Add a computer and choose Mine, or ask an Owner or Admin to give you one." />
    : <EmptyState icon={icon(Server01, 20)} title="No team machines" description="Create a cloud machine or connect a computer for the team. You can also finish setup and add capacity later." />;
  return <>
    {sectionError ? <p role="alert" className="text-caption text-destructive">{sectionError}</p> : null}
    {whose === 'team' ? <Group title="Cloud image default">
      <p className="text-caption text-muted-foreground">New cloud machines use this team-owned, pinned image. Changing this default never replaces an existing machine or silently follows a platform update.</p>
      <p className="break-all font-mono text-caption">{cloudImageDefault?.image ?? 'Loading the team’s pinned image…'}</p>
      {manager ? <Button variant="secondary" disabled={pending.has('image')} onClick={() => { setImageTarget('default'); setSelection({ kind: 'platform-default' }); }}>Choose team image</Button> : null}
    </Group> : null}
    <Group title="Machines">
      <p className="text-caption text-muted-foreground">Cloud machines are temporary. Stop saves supported workspace state before discarding the machine disk. Start runs a fresh machine environment and restores saved workspaces, not installed packages or machine-local configuration.</p>
      <p className="text-caption text-muted-foreground">GitSpace does not save ignored files or other files outside its workspace checkpoints, including files in the machine&apos;s home directory. After an unexpected interruption, the last completed checkpoint is the recovery limit; uncheckpointed work may be lost. Bake persistent tools into your selected image.</p>
      <p className="text-caption text-muted-foreground">{whose === 'yours'
        ? 'A machine of yours joins only workspaces you hold and uses your own SSH key; you manage it, and Owners and Admins can give it to someone else or to the team.'
        : 'A team machine joins any workspace and uses the team SSH key; Owners and Admins manage it.'}</p>
      {listed.length ? <SettingRows>{listed.map(card)}</SettingRows> : empty}
      {everyone.length ? <section aria-label="Everyone" data-machines-everyone className="flex flex-col gap-3 pt-3">
        <h3 className="text-body font-semibold text-foreground">Everyone</h3>
        <p className="text-caption text-muted-foreground">Each person’s and bot’s own machines. Owners and Admins can give one to someone else or to the team.</p>
        <SettingRows>{everyone.map(card)}</SettingRows>
      </section> : null}
      {editingMachine ? <Panel title={`Machine notes · ${editingMachine.label}`} description="Shared purpose, tools, constraints, and credential boundaries." footer={<><Button variant="secondary" onClick={() => setEditing(null)}>Cancel</Button><Button variant="primary" onClick={() => settle(onUpdateMachine(editingMachine.id, notes).then(() => setEditing(null)))}>Save notes</Button></>}>
        <textarea aria-label="Machine notes" rows={4} value={notes} className={`${shape.input} w-full border border-border bg-surface-2 p-2 text-body text-foreground`} onChange={(event) => setNotes(event.currentTarget.value)} />
      </Panel> : null}
      {givingMachine ? <Panel title={`Give ${givingMachine.label} to …`} description="The team's machine joins any workspace and uses the team SSH key. A person's or bot's joins only workspaces they hold, uses their own SSH key, and they manage it." footer={<><Button variant="secondary" disabled={pending.has(givingMachine.id)} onClick={() => setGiving(null)}>Cancel</Button><Button variant="primary" loading={pending.has(givingMachine.id)} disabled={pending.has(givingMachine.id) || recipient === (givingMachine.owner ?? 'team')} onClick={() => void run(givingMachine.id, async () => { await onSetMachineOwner(givingMachine.id, recipient === 'team' ? null : recipient); setGiving(null); })}>Give</Button></>}>
        <Select value={recipient} onValueChange={(value) => { if (value) setRecipient(value); }}><SelectTrigger aria-label="Give to" />{selectOptions([{ value: 'team', label: 'The team' }, ...machinePeople.map((person) => ({ value: person.principalId, label: person.name }))])}</Select>
      </Panel> : null}
    </Group>
    <Dialog open={discardRequired !== null} onOpenChange={(open) => { if (!open && !(discardRequired && operationPending.current.has(discardRequired.confirmation.machineId))) { setDiscardRequired(null); setDiscardPhrase(''); } }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Unsaved work on {requiredPhrase}</DialogTitle>
          <DialogDescription>The machine was not stopped or destroyed. Save or recover this work before trying again, or explicitly discard it below. Discarding cannot be undone.</DialogDescription>
        </DialogHeader>
        {discardRequired ? <>
          <p role="alert" className="text-caption text-destructive">{discardRequired.message}</p>
          <ul className="space-y-1 text-caption">{discardRequired.workspaces.map((scope) => <li key={`${scope.projectId}:${scope.workspaceId}`} className="[overflow-wrap:anywhere]">Project {scope.projectId} · workspace {scope.workspaceId} · generation {scope.generation}: unpublished local work will be lost.</li>)}</ul>
          <p className="text-caption text-muted-foreground">Only completed checkpoints can be restored. Ignored files, installed packages, machine-local configuration, and other uncaptured files on this machine will also be lost.</p>
          <label className="flex flex-col gap-2 text-caption">Type <strong>{requiredPhrase}</strong> to confirm this loss.
            <input aria-label="Confirm machine name" autoComplete="off" value={discardPhrase} disabled={discardBusy} className={`${shape.input} min-h-10 border border-border bg-surface-2 px-3 text-body`} onChange={(event) => setDiscardPhrase(event.currentTarget.value)} />
          </label>
          <DialogFooter>
            <Button variant="secondary" disabled={discardBusy} onClick={() => { setDiscardRequired(null); setDiscardPhrase(''); }}>Cancel discard</Button>
            <Button variant="primary" disabled={discardBusy || discardPhrase !== requiredPhrase} onClick={() => {
              if (operationPending.current.has(discardRequired.confirmation.machineId) || discardPhrase !== requiredPhrase) return;
              const confirmation = discardRequired.confirmation;
              setDiscardRequired(null); setDiscardPhrase('');
              void run(confirmation.machineId, () => confirmation.action === 'sleep'
                ? onControlMachine('sleep', confirmation.machineId, confirmation)
                : onDestroyMachine(confirmation.machineId, confirmation));
            }}>{discardRequired.confirmation.action === 'sleep' ? 'Discard and stop' : 'Discard and destroy'}</Button>
          </DialogFooter>
        </> : null}
      </DialogContent>
    </Dialog>
    {imageTarget ? <Panel title={imageTarget === 'default' ? 'Choose team cloud image' : `Change image · ${machines.find(machine => machine.id === imageTarget)?.label ?? imageTarget}`} description={imageTarget === 'default' ? 'Verify the provider can prepare this image before saving it for future machines.' : 'Only this machine will checkpoint, replace its ephemeral disk, and recover saved workspaces. Ignored files and machine-local changes are not preserved.'} footer={<><Button variant="secondary" disabled={pending.has('image')} onClick={() => setImageTarget(null)}>Close</Button><Button variant="primary" loading={pending.has('image')} disabled={pending.has('image') || !cloudImageSelectionSchema.safeParse(selection).success} onClick={() => void run('image', async () => {
      if (imageTarget === 'default') await onSetCloudImageDefault(selection);
      else {
        if (!window.confirm(imageRecovery?.machineId === imageTarget && discardCandidate
          ? 'Allow discarding uncheckpointed work on the currently routed candidate if saving fails?\n\nGitSpace will verify that candidate has stopped, fence its old workspace generations, and restore the last completed checkpoints using the selected image. Uncheckpointed candidate edits and machine-local files will be lost. This cannot be undone.'
          : 'Replace this machine’s ephemeral disk after checkpointing supported workspace state?')) return;
        await onChangeCloudImage(imageTarget, selection, imageRecovery?.machineId === imageTarget ? imageRecovery.operationId : undefined, discardCandidate);
      }
      setImageTarget(null);
      setImageRecovery(null);
    })}>{imageTarget === 'default' ? 'Verify and pin default' : imageRecovery?.machineId === imageTarget ? 'Recover using selected image' : 'Checkpoint and change image'}</Button></>}>
      <CloudImagePicker value={selection} onChange={setSelection} />
      {pending.has('image') ? <p role="status" className="text-caption text-muted-foreground">{imageTarget === 'default' ? 'Verifying that the provider can prepare this image. This can take several minutes.' : 'Preparing the image and checkpointing this machine. This can take several minutes.'}</p> : null}
      {imagePanelError ? <p role="alert" className="text-caption text-destructive">{imagePanelError}</p> : null}
      {imageRecovery?.machineId === imageTarget ? <div className="space-y-3">
        <p role="status" className="text-caption">The admission barrier stays in place. GitSpace prepares this image and checkpoints the actual candidate before replacing it. Only a candidate whose container provably never started can reuse its inherited checkpoint without checkpointing candidate work.</p>
        <Switch label="Allow discarding uncheckpointed candidate work if saving fails" checked={discardCandidate} disabled={pending.has('image')} onToggle={() => setDiscardCandidate(value => !value)} />
        <p className="text-caption text-destructive">Leave this off to preserve candidate work. If the failed image cannot run its checkpoint control interface, explicit discard is the last-resort recovery path: stop the candidate, fence stale writers, and restore only its last completed workspace checkpoints. Uncheckpointed edits, ignored files, installed tools, and other machine-local changes cannot be recovered.</p>
      </div> : null}
    </Panel> : null}
    {setup ? <AddMachinePanel machines={machines} teamAllowed={manager} startMine={whose === 'yours'} onClose={() => setSetup(false)} />
      : sandboxSetup ? <Panel title="Create temporary cloud machine" description="Create a Cloudflare container using a pinned image. Runtime data not captured by workspace checkpoints is temporary. Cloudflare usage charges may apply." footer={<><Button variant="secondary" disabled={pending.has('create')} onClick={() => setSandboxSetup(false)}>Cancel</Button><Button variant="primary" loading={pending.has('create')} disabled={pending.has('create') || (!useAccountImage && !cloudImageSelectionSchema.safeParse(selection).success)} onClick={() => void run('create', async () => { await onCreateSandbox(useAccountImage ? undefined : selection); setSandboxSetup(false); })}>Create cloud machine</Button></>}>
        <Switch label="Use the team’s pinned image" checked={useAccountImage} disabled={pending.has('create')} onToggle={() => setUseAccountImage((value) => !value)} />
        {useAccountImage ? <p className="break-all font-mono text-caption">{cloudImageDefault?.image ?? 'Resolving the team’s image…'}</p> : <CloudImagePicker value={selection} onChange={setSelection} />}
      </Panel>
      : <div className="flex flex-wrap items-center gap-2"><Button variant="primary" onClick={() => setSetup(true)}>{icon(Terminal)}Add a computer</Button>{manager && whose === 'team' ? <Button variant="secondary" onClick={() => { setSandboxSetup(true); setUseAccountImage(true); setSelection({ kind: 'platform-default' }); }}>{icon(Server01)}Create cloud machine</Button> : null}</div>}
    {machineProfileDecisions?.(whose) ?? null}
  </>;
}
/** Team › Domains: the team's GitSpace handle (`TeamHandleSettings`) and the hostname it reserves. */
export function DomainsSettings({ settings, onChange }: Pick<SettingsPageProps, 'settings' | 'onChange'>) {
  const handle = useAccountHandle();
  return <>
    <TeamHandleSettings settings={settings} onChange={onChange} />
    <Group title="Team hostname">{handle
      ? <SettingRows><Card size="compact"><CardMedia icon={ICONS.globe} /><CardHeader><CardTitle>{handle}.{installDomains().account}</CardTitle><CardDescription>Reserved by your team</CardDescription></CardHeader><CardFooter><Badge color="green">Reserved</Badge></CardFooter></Card></SettingRows>
      : <EmptyState icon={icon(Globe02, 20)} title="No hostname reserved" description={`The team’s Owner reserves its ${installDomains().account} namespace with a GitSpace handle above.`} />}</Group>
  </>;
}

/** `sha ?? 'stable'` plus the running generation, as one running-row badge. */
function RunningBadge({ sha, generation }: { sha: string | null; generation: string | null }) {
  return <Badge color={sha === null ? 'gray' : 'blue'}><span className="font-mono">{sha === null ? 'stable' : shortSha(sha)}{generation ? ` · ${generation.slice(0, 8)}` : ''}</span></Badge>;
}
/** `machineName` names a machine by its label, or its id when it left the fleet. */
function ReleaseRow({ release, desired, index, machineName }: { release: ReleaseRecordView; desired: boolean; index?: number; machineName(machineId: string): string }) {
  const machines = machineRollup(release);
  return <Card size="compact" index={index}>
    <CardHeader>
      <CardTitle>{release.label}{desired ? <Badge color="blue">Desired</Badge> : null}</CardTitle>
      <CardDescription><span className="font-mono">{shortSha(release.sha)}</span> · built {new Date(release.createdAt).toLocaleString()} · {releaseSourceText(release.source)}</CardDescription>
      {release.error ? <p role="alert" className="text-caption text-destructive">{release.error}</p> : null}
      {Object.entries(release.machineErrors ?? {}).map(([machineId, error]) => <p key={machineId} role="alert" className="text-caption text-destructive">{machineName(machineId)} failed: {error}</p>)}
    </CardHeader>
    <CardFooter>
      {release.artifacts.worker ? <Badge variant="dot" color={RELEASE_STATUS_COLOR[release.status.worker]}>{RELEASE_TARGET_LABEL.worker} · {RELEASE_STATUS_LABEL[release.status.worker]}</Badge> : null}
      {release.artifacts.machine ? <Badge variant="dot" color={RELEASE_STATUS_COLOR[machines.status]}>{machines.text}</Badge> : null}
      {release.artifacts.frontend ? <Badge variant="dot" color={RELEASE_STATUS_COLOR[release.status.frontend]}>{RELEASE_TARGET_LABEL.frontend} · {RELEASE_STATUS_LABEL[release.status.frontend]}</Badge> : null}
    </CardFooter>
  </Card>;
}
/** Settings › Source. A direct install (`upgrades: 'install'`) upgrades by deploying: it shows an Upgrades row in place of
 * Back to default. */
export function SourceSettings({ deployment, machines, machineViewer, onBackToDefault, onCheckCanonical, saving }: Pick<SettingsPageProps, 'deployment' | 'machines' | 'machineViewer' | 'onBackToDefault' | 'onCheckCanonical' | 'saving'>) {
  if (!deployment) return <Group title="Running"><EmptyState icon={icon(Rocket02, 20)} title="Loading source status…" description="Asking this team what it runs." /></Group>;
  const machineName = (machineId: string) => machines.find((machine) => machine.id === machineId)?.label ?? machineId;
  const install = installManaged(deployment);
  const releases = [...deployment.releases].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  const defaultRelease = deployment.defaultRelease;
  const onDefault = RELEASE_TARGETS.every((target) => deployment.desired[target] === null || deployment.desired[target] === defaultRelease);
  const head = deployment.canonical;
  // The sources of the releases each target runs, its selection or the default.
  const selected = RELEASE_TARGETS.flatMap((target) => {
    const source = deployment.releases.find((release) => release.sha === (deployment.desired[target] ?? defaultRelease))?.source;
    return source ? [source] : [];
  });
  const runsHead = !!head && selected.length > 0 && selected.every((source) => source.kind === 'canonical' && source.commit === head.commit);
  const canonicalDescription = !head ? 'Not checked yet. Check reads the head of the GitSpace project\'s branch; launch it from the project\'s menu.'
    : `${head.branch} is at ${shortSha(head.commit)} (checked ${new Date(head.checkedAt).toLocaleString()}). ${runsHead ? 'You run it.'
      : selected.some((source) => source.kind === 'canonical') ? `You run an older ${head.branch} commit; Launch ${head.branch} from the GitSpace project's menu builds this one.`
      : selected.some((source) => source.kind === 'workspace') ? 'You run a workspace build.'
      : `You run a published release. ${head.branch} moving is not a release: launching it builds on a machine.`}`;
  // Back to default runs as a launch of the default release; it is followed here while it runs, and its failure is
  // shown until the selections change again.
  const backToDefault = deployment.launch?.source.kind === 'release' && deployment.launch.source.sha === defaultRelease ? deployment.launch : null;
  const returning = backToDefault?.status === 'running';
  const returnFailure = backToDefault?.status === 'failed' && backToDefault.updatedAt >= deployment.desired.updatedAt ? backToDefault.error ?? 'Back to default failed.' : null;
  const defaultLabel = defaultRelease === null ? null : deployment.releases.find((release) => release.sha === defaultRelease)?.label ?? shortSha(defaultRelease);
  return <>
    <Group title="Running"><SettingRows>
      <SettingRow title="Worker" description="The tenant worker answering this team, by its own version stamp."><Badge color={deployment.current.worker.sha === null ? 'gray' : 'blue'}><span className="font-mono">{deployment.current.worker.version ?? 'unknown'}</span></Badge></SettingRow>
      {deployment.current.platformWorker && deployment.current.platformWorker.version !== deployment.current.worker.version ? <SettingRow title="Platform record" description="The platform’s last recorded deployment differs from the Worker answering this request."><Badge color="gray"><span className="font-mono">{deployment.current.platformWorker.version ?? 'Not recorded'}</span></Badge></SettingRow> : null}
      {Object.entries(deployment.current.machines).map(([machineId, running]) => {
        const release = machineReleaseText(deployment, machineId);
        return <SettingRow key={machineId} title={machineName(machineId)} description={<span role={release.tone === 'warning' ? 'alert' : undefined} className={release.tone === 'warning' ? 'text-warning' : undefined}>{release.text}</span>}><RunningBadge sha={running.sha} generation={running.generation} /></SettingRow>;
      })}
    </SettingRows></Group>
    {Object.entries(deployment.machineExecution ?? {}).filter(([, execution]) => execution.admission !== 'ready').map(([machineId, execution]) => <Group key={machineId} title={execution.admission === 'blocked' ? 'Machine update blocked' : 'Updating machine'}><SettingRows>
      <SettingRow title={machineName(machineId)} description={execution.error ?? `Updating to ${execution.targetSha ? shortSha(execution.targetSha) : 'the default release'} before agent execution. Workspaces, builds, and Launch remain available.`}><Badge color={execution.admission === 'blocked' ? 'red' : 'blue'}>{execution.admission === 'blocked' ? 'Needs attention' : 'Updating'}</Badge></SettingRow>
    </SettingRows></Group>)}
    <Group title="Desired"><SettingRows>
      <SettingRow title="Default release" description={install ? 'The release this install was last deployed with. A target with no selection, and every new computer, follows it; a machine launch is a trial in front of it.'
        : defaultLabel === null ? 'None yet: launching the GitSpace project\'s branch or a published release to every target makes it the default.' : 'What the GitSpace project runs. A target with no selection, and every new computer, follows it; a workspace launch is a trial in front of it.'}>{defaultRelease === null || defaultLabel === null ? null : <Badge color="blue">{defaultLabel}{install ? <span className="font-mono"> · {shortSha(defaultRelease)}</span> : null}</Badge>}</SettingRow>
      {RELEASE_TARGETS.map((target) => <SettingRow key={target} title={RELEASE_TARGET_LABEL[target]} description={desiredLabel(deployment, target)}><Badge color={deployment.desired[target] === null || deployment.desired[target] === defaultRelease ? 'gray' : 'blue'}>{deployment.desired[target] === null || deployment.desired[target] === defaultRelease ? 'Default' : 'Trial'}</Badge></SettingRow>)}
      {install ? <SettingRow title="Upgrades" description={`${INSTALL_UPGRADES_SENTENCE} It launches to machines only.`}><Badge color="gray">From its deploy</Badge></SettingRow>
        : <SettingRow title="All targets" description={returning ? 'Going back to default: the worker swaps first, then machines and the frontend follow.'
          : returnFailure ? <span role="alert" className="text-destructive">Back to default failed: {returnFailure}</span>
          : `Selections updated ${new Date(deployment.desired.updatedAt).toLocaleString()}`}>
          <Act reason={machineViewer === null ? null : whyAccount(machineViewer.accountRole, 'account.source')} variant="secondary" size="compact" disabled={onDefault || defaultRelease === null || saving || returning} onClick={() => { if (window.confirm('Go back to the default release? The worker swaps now; machines and the frontend follow.')) settle(onBackToDefault()); }}>Back to default</Act>
        </SettingRow>}
    </SettingRows></Group>
    <Group title="GitSpace project"><SettingRows>
      <SettingRow title={head ? `${head.branch} · ${head.repository}` : 'The GitSpace project\'s branch'} description={canonicalDescription}>
        {head ? <Badge color={runsHead ? 'green' : 'gray'}><span className="font-mono">{shortSha(head.commit)}</span></Badge> : null}
        <Button variant="secondary" size="compact" disabled={saving} onClick={() => settle(onCheckCanonical())}>Check</Button>
      </SettingRow>
    </SettingRows></Group>
    <Group title="Releases">{releases.length
      ? <SettingRows>{releases.map((release) => <ReleaseRow key={release.sha} release={release} desired={RELEASE_TARGETS.some((target) => deployment.desired[target] === release.sha)} machineName={machineName} />)}</SettingRows>
      : <EmptyState icon={icon(Rocket02, 20)} title="No releases yet" description={install ? 'Each deploy of this install records the release it runs here.' : 'Launch GitSpace from a workspace of the GitSpace project to build one.'} />}</Group>
  </>;
}

/** GitHub's manifest flow starts with a real browser POST; GitHub shows its create page, then redirects back to GitSpace. */
export function submitGitHubManifest({ action, manifest }: GitHubAppManifestForm): void {
  const form = document.createElement('form');
  form.method = 'post';
  form.action = action;
  form.hidden = true;
  const field = document.createElement('input');
  field.type = 'hidden';
  field.name = 'manifest';
  field.value = manifest;
  form.append(field);
  // Browsers navigate only for forms connected to the document.
  document.body.append(form);
  form.submit();
}
const GITHUB_REQUESTED = 'Install requested: an organization owner must approve it on GitHub';
const GITHUB_CALLBACK_OUTCOMES: Record<string, string> = {
  created: 'GitHub App created',
  installed: 'Installed',
  requested: GITHUB_REQUESTED,
  'request-unrecorded': 'Recording your install request…',
  updated: 'Installation updated',
  received: 'GitHub reported an install. GitSpace keeps it if it answers one of your requests; otherwise it asks you below.',
};
/** The outcome GitHub's callbacks leave in the Settings URL. */
function githubCallbackOutcome(search: string): { error: boolean; text: string } | null {
  const params = new URLSearchParams(search);
  const outcome = params.get('github');
  if (outcome === null) return null;
  if (outcome === 'error') return { error: true, text: params.get('message') || 'GitHub did not finish the request.' };
  return Object.hasOwn(GITHUB_CALLBACK_OUTCOMES, outcome) ? { error: false, text: GITHUB_CALLBACK_OUTCOMES[outcome] } : null;
}
function githubAppSettingsUrl(app: GitHubAppView): string {
  return app.owner.kind === 'organization' ? `https://github.com/organizations/${app.owner.login}/settings/apps/${app.slug}` : `https://github.com/settings/apps/${app.slug}`;
}
/** `refusal`: why the viewer may not create the team's App (`account.source`), null when they may. */
function GitHubAppCreate({ onStartGitHubApp, refusal }: Pick<SettingsPageProps, 'onStartGitHubApp'> & { refusal: string | null }) {
  const [kind, setKind] = useState<GitHubAppOwner['kind']>('user');
  const [login, setLogin] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const organization = GitHubLoginSchema.safeParse(login.trim());
  const owner: GitHubAppOwner | null = kind === 'user' ? { kind: 'user' } : organization.success ? { kind: 'organization', login: organization.data } : null;
  const create = async () => {
    if (!owner) return;
    setPending(true);
    setError(null);
    try {
      submitGitHubManifest(await onStartGitHubApp(owner));
    } catch (cause) {
      setError(rpcErrorMessage(cause, 'Create GitHub App'));
    } finally {
      setPending(false);
    }
  };
  return <Group title="Create your GitHub App">
    <SettingRows>
      <SettingRow title="Owner" description="GitHub creates the App under this account; GitSpace keeps its private key and secrets in the team’s vault.">
        <Select value={kind} onValueChange={(value) => setKind(value === 'organization' ? 'organization' : 'user')}><SelectTrigger aria-label="GitHub App owner" />{selectOptions([{ value: 'user', label: 'My GitHub account' }, { value: 'organization', label: 'An organization I administer' }])}</Select>
      </SettingRow>
      {kind === 'organization' ? <SettingRow title="Organization" description="Its GitHub login, as in github.com/login. Only its administrators can create Apps for it.">
        <InputGroup className="w-64"><InputField index={0} label="Organization login" labelHidden value={login} placeholder="organization" autoComplete="off" onChange={setLogin} error={login.trim() && !organization.success ? 'Not a GitHub login' : undefined} /></InputGroup>
      </SettingRow> : null}
      <SettingRow title="GitHub App" description="GitHub opens its create page, where you confirm the App's name, then returns here.">
        <Act reason={refusal} variant="primary" size="compact" loading={pending} disabled={!owner} onClick={() => void create()}>Create GitHub App</Act>
      </SettingRow>
    </SettingRows>
    {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
  </Group>;
}
function GitHubKeyDialog({ open, onOpenChange, app, onRotate, onRotated }: { open: boolean; onOpenChange: (open: boolean) => void; app: GitHubAppView; onRotate: (privateKey: string) => Promise<void>; onRotated: () => void }) {
  const shape = useShape();
  const [privateKey, setPrivateKey] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    setPending(true);
    setError(null);
    try {
      await onRotate(privateKey);
      setPrivateKey('');
      onRotated();
      onOpenChange(false);
    } catch (cause) {
      setError(rpcErrorMessage(cause, 'Replace private key'));
    } finally {
      setPending(false);
    }
  };
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>Replace private key</DialogTitle>
        <DialogDescription>Generate a new private key on <a href={githubAppSettingsUrl(app)} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">the App's GitHub settings page</a>, upload it here, then delete the old key there. GitSpace switches only after GitHub accepts the new key.</DialogDescription>
      </DialogHeader>
      <form id="github-key-form" className="flex flex-col gap-3" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <input type="file" accept=".pem" aria-label="Private key file" className="text-caption text-foreground" onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          if (file) void file.text().then(setPrivateKey, () => setError('The file could not be read.'));
        }} />
        {/* FLUID-GAP: multi-line PEM input (no textarea in the registry) */}
        <textarea aria-label="Private key" rows={6} spellCheck={false} autoComplete="off" placeholder="-----BEGIN RSA PRIVATE KEY-----" value={privateKey} className={`${shape.input} w-full border border-border bg-surface-2 p-2 font-mono text-caption text-foreground`} onChange={(event) => setPrivateKey(event.currentTarget.value)} />
        {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
      </form>
      <DialogFooter>
        <Button variant="secondary" type="button" onClick={() => onOpenChange(false)}>Cancel</Button>
        <Button variant="primary" type="submit" form="github-key-form" loading={pending} disabled={!privateKey.trim()}>Replace key</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
/** `refusal`: why the viewer may not install the App or replace its key (`account.source`), null when they may. */
function GitHubAppSummary({ app, refusal, onStartGitHubInstall, onRotateGitHubKey }: { app: GitHubAppView; refusal: string | null } & Pick<SettingsPageProps, 'onStartGitHubInstall' | 'onRotateGitHubKey'>) {
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rotating, setRotating] = useState(false);
  const [rotated, setRotated] = useState(false);
  const install = async () => {
    setInstalling(true);
    setError(null);
    try {
      const url = await onStartGitHubInstall();
      rememberGitHubInstall(null);
      window.location.assign(url);
    } catch (cause) {
      setError(rpcErrorMessage(cause, 'Install GitHub App'));
    } finally {
      setInstalling(false);
    }
  };
  return <section className="flex flex-col gap-3" aria-label="Your GitHub App">
    <SettingRows>
      <Card size="compact">
        <CardMedia icon={ICONS.github} />
        <CardHeader>
          <CardTitle><a href={app.htmlUrl} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">{app.name}</a></CardTitle>
          <CardDescription>Owned by <span className="font-mono">{app.owner.login}</span> · created {githubTime(app.createdAt)} · private key {githubTime(app.keyUpdatedAt)}</CardDescription>
        </CardHeader>
        <CardFooter className="gap-2">
          <Act reason={refusal} variant="primary" size="compact" loading={installing} trailingIcon={glyph(LinkExternal01)} onClick={() => void install()}>Install on GitHub</Act>
          <Act reason={refusal} variant="ghost" size="compact" onClick={() => { setRotated(false); setRotating(true); }}>Replace private key</Act>
        </CardFooter>
      </Card>
    </SettingRows>
    <p className="text-caption text-muted-foreground">On an account you own, GitHub installs it at once. Elsewhere GitHub sends the owners a request; GitSpace asks you to confirm the install when it arrives. To give one project access, start from that project: GitSpace then knows the organization and keeps the install itself.</p>
    {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
    {rotated ? <p role="status" className="text-caption text-foreground">Private key replaced. Delete the old key on <a href={githubAppSettingsUrl(app)} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">GitHub</a>.</p> : null}
    <GitHubKeyDialog open={rotating} onOpenChange={setRotating} app={app} onRotate={onRotateGitHubKey} onRotated={() => setRotated(true)} />
  </section>;
}
/** What changes an installation, a request or the person's GitHub login; the page's state arrives again afterwards. */
export type GitHubAction =
  | { kind: 'cancel-request'; requestId: string }
  | { kind: 'confirm'; installationId: number }
  | { kind: 'uninstall'; installationId: number }
  | { kind: 'dismiss-uninstalled'; installationId: number }
  | { kind: 'clear-removed' }
  /** A request this browser made on GitHub that came back without GitSpace's state; `projectId` when it started there. */
  | { kind: 'record-request'; projectId: string | null };
/** Git identity › GitHub: the caller's own GitHub (`github.person.*`). GitHub's sign-in returns to this page with
 * `github-sign-in`, which it finishes once (`github.person.connect`), or with `github=error` and `message`. */
function PersonGitHubSettings() {
  const [person, setPerson] = useState<GitHubPerson | null>(null);
  const [login, setLogin] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const started = useRef(false);
  const run = async (operation: string, call: () => Promise<{ status: 'ok'; value: GitHubPerson } | { status: 'error'; error: unknown }>, done: string | null = null): Promise<void> => {
    setBusy(operation);
    setError(null);
    setNotice(null);
    try {
      const result = await call();
      if (result.status === 'error') throw result.error;
      setPerson(result.value);
      setLogin(result.value.login ?? '');
      setNotice(done);
    } catch (cause) { setError(rpcErrorMessage(cause, operation)); }
    finally { setBusy(null); }
  };
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const url = new URL(window.location.href);
    const state = url.searchParams.get('github-sign-in');
    const refused = url.searchParams.get('github') === 'error' ? url.searchParams.get('message') ?? 'GitHub did not finish the sign-in.' : null;
    for (const name of ['github-sign-in', 'github', 'message']) url.searchParams.delete(name);
    window.history.replaceState(window.history.state, '', url.href);
    void run(state ? 'Connect your GitHub' : 'Read your GitHub', () => state ? rpcClient.github.person.connect({ state }) : rpcClient.github.person.get({}), state ? 'GitHub connected' : null)
      .then(() => { if (refused) setError(refused); });
  }, []);
  const signIn = async () => {
    setBusy('Sign in with GitHub');
    setError(null);
    const opened = await rpcClient.github.person.signIn({});
    if (opened.status === 'error') { setError(rpcErrorMessage(opened.error, 'Sign in with GitHub')); setBusy(null); return; }
    window.location.assign(opened.value.url);
  };
  const appUser = person?.tokens.find((entry) => entry.kind === 'app-user');
  const fineGrained = person?.tokens.find((entry) => entry.kind === 'fine-grained');
  const trimmed = login.trim();
  const invalid = trimmed !== '' && !GitHubLoginSchema.safeParse(trimmed).success;
  const unchanged = person?.source !== 'app-owner' && trimmed === (person?.login ?? '');
  const connected = (entry: { login: string; connectedAt: string }) => <>@{entry.login} · connected {formatRelativeTime(new Date(entry.connectedAt))}</>;
  return <Group title="GitHub">
    <p className="text-caption text-muted-foreground">Agent commands in turns you start reach GitHub as you, on machines whose release supports it: with your sign-in where the team&apos;s GitHub App is installed, else your fine-grained token where it reaches the repository, else with the App. Your token is also their <code>GH_TOKEN</code>, for <code>gh</code>. Once you connect, a push the App would make for you is refused where your own login can&apos;t push.</p>
    {person === null && busy !== null ? <EmptyState icon={icon(GitPullRequest, 20)} title="Loading your GitHub…" description="Asking GitSpace Cloud what you connected." /> : <SettingRows>
      <SettingRow title="Sign in with GitHub" description={appUser ? connected(appUser) : person?.appName ? <>Through {person.appName}, for the repositories it is installed on.</> : 'The team has no GitHub App to sign in with.'}>
        {appUser
          ? <Button variant="secondary" size="compact" loading={busy === 'Disconnect your sign-in'} disabled={busy !== null} onClick={() => void run('Disconnect your sign-in', () => rpcClient.github.person.disconnect({ kind: 'app-user' }), 'Sign-in disconnected')}>Disconnect</Button>
          : <Button variant="secondary" size="compact" loading={busy === 'Sign in with GitHub'} disabled={busy !== null || !person?.appName} onClick={() => void signIn()}>Sign in with GitHub</Button>}
      </SettingRow>
      <SettingRow title="Fine-grained token" description={fineGrained ? connected(fineGrained) : 'A fine-grained personal access token (github_pat_…) from GitHub › Settings › Developer settings, for repositories the App does not cover.'}>
        {fineGrained
          ? <Button variant="secondary" size="compact" loading={busy === 'Disconnect your token'} disabled={busy !== null} onClick={() => void run('Disconnect your token', () => rpcClient.github.person.disconnect({ kind: 'fine-grained' }), 'Token disconnected')}>Disconnect</Button>
          : <span className="flex flex-wrap items-center gap-2">
            <TextField label="Fine-grained token" type="password" value={token} placeholder="github_pat_…" autoComplete="off" onChange={(value) => { setToken(value); setError(null); }} />
            <Button variant="secondary" size="compact" loading={busy === 'Save your token'} disabled={busy !== null || token.trim() === ''} onClick={() => void run('Save your token', () => rpcClient.github.person.token.set({ token }), 'Token connected').then(() => setToken(''))}>Save</Button>
          </span>}
      </SettingRow>
      <SettingRow title="Your GitHub login" description={<>Agents may post on GitHub as you, so automations never deliver what this login posts. Signing in saves the account you sign in as.{person?.source === 'app-owner' ? <> This one is from your GitHub App&apos;s owner.</> : null}</>}>
        <span className="flex flex-wrap items-center gap-2">
          <TextField label="Your GitHub login" value={login} placeholder="your-login" autoComplete="off" onChange={(value) => { setLogin(value); setError(null); }} />
          <Button variant="secondary" size="compact" loading={busy === 'Save GitHub login'} disabled={busy !== null || invalid || unchanged} onClick={() => void run('Save GitHub login', () => rpcClient.github.person.set({ login: trimmed === '' ? null : trimmed }))}>Save</Button>
        </span>
      </SettingRow>
    </SettingRows>}
    <p className="text-caption text-muted-foreground">Disconnecting forgets a token here; GitHub keeps its authorization until you revoke it there.</p>
    {invalid ? <p role="alert" className="text-caption text-destructive">A GitHub login has letters, digits and hyphens, at most 39, and starts with a letter or digit.</p> : null}
    {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
    {notice ? <p role="status" className="text-caption text-foreground">{notice}</p> : null}
  </Group>;
}
const GITHUB_TILES = new Map<string, IconComponent>();
/** An account's tile: its initial, one component per letter so rows keep their icons across renders. */
function githubTile(login: string | null): IconComponent {
  const letter = login ? login.slice(0, 1).toUpperCase() : '?';
  const known = GITHUB_TILES.get(letter);
  if (known) return known;
  const tile: IconComponent = ({ className }) => <span aria-hidden className={`text-[12px] font-semibold leading-none ${className ?? ''}`}>{letter}</span>;
  GITHUB_TILES.set(letter, tile);
  return tile;
}
function GitHubFact({ label, children }: { label: string; children: ReactNode }) {
  return <div className="flex gap-3 text-caption"><span className="w-28 shrink-0 text-muted-foreground">{label}</span><span className="min-w-0 text-foreground [overflow-wrap:anywhere]">{children}</span></div>;
}
/** One account the App is installed on, asked for, or was removed from: its state, what GitSpace knows, what fits. */
function GitHubOrganizationRow({ login, title, index, summary, state, children, actions }: { login: string | null; title: string; index: number; summary: string; state: ReactNode; children: ReactNode; actions: ReactNode }) {
  return <Card size="compact" index={index} className="flex-wrap">
    <CardMedia icon={githubTile(login)} />
    <CardHeader><CardTitle>{title}</CardTitle><CardDescription>{summary}</CardDescription></CardHeader>
    <CardFooter>{state}</CardFooter>
    <div className="flex basis-full flex-col gap-3 pb-3 pl-[42px] pr-3">
      <div className="flex flex-col gap-1.5">{children}</div>
      <div className="flex flex-wrap gap-2">{actions}</div>
    </div>
  </Card>;
}
export function GitHubSettings({ github, teamGitIdentity, machineViewer, onStartGitHubApp, onStartGitHubInstall, onRotateGitHubKey, onGitHubAction }: Pick<SettingsPageProps, 'github' | 'teamGitIdentity' | 'machineViewer' | 'onStartGitHubApp' | 'onStartGitHubInstall' | 'onRotateGitHubKey' | 'onGitHubAction'>) {
  // Why the viewer may not change the team's App, its installs or its requests (`account.source`): only Owners may.
  const refusal = machineViewer === null ? null : whyAccount(machineViewer.accountRole, 'account.source');
  const shape = useShape();
  const [callback, setCallback] = useState(() => typeof window === 'undefined' ? null : githubCallbackOutcome(window.location.search));
  const [unrecorded] = useState(() => typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('github') === 'request-unrecorded');
  const recording = useRef(false);
  // GitHub returned from a request without GitSpace's state: this browser records the install it started.
  useEffect(() => {
    if (!unrecorded || recording.current) return;
    recording.current = true;
    onGitHubAction({ kind: 'record-request', projectId: takeGitHubInstall()?.projectId ?? null })
      .then(() => setCallback({ error: false, text: GITHUB_REQUESTED }), (cause: unknown) => setCallback({ error: true, text: rpcErrorMessage(cause, 'Record install request') }));
  }, [unrecorded]);
  const [pending, setPending] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [uninstalling, setUninstalling] = useState<GitHubInstallationView | null>(null);
  const [cancelling, setCancelling] = useState<GitHubInstallRequestView | null>(null);
  const [reviewingRemoved, setReviewingRemoved] = useState(false);
  // The outcome shows once: a reload or a later visit must not repeat it.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has('github')) return;
    url.searchParams.delete('github');
    url.searchParams.delete('message');
    navigateProductUrl(url, 'replace');
  }, []);
  const run = async (key: string, action: GitHubAction): Promise<boolean> => {
    setPending(key);
    setActionError(null);
    try { await onGitHubAction(action); return true; }
    catch (cause) { setActionError(rpcErrorMessage(cause, 'GitHub')); return false; }
    finally { setPending(null); }
  };
  const installAgain = async () => {
    setActionError(null);
    try { const url = await onStartGitHubInstall(); rememberGitHubInstall(null); window.location.assign(url); }
    catch (cause) { setActionError(rpcErrorMessage(cause, 'Install GitHub App')); }
  };
  const banner = callback ? <p role={callback.error ? 'alert' : 'status'} className={`${shape.container} bg-surface-2 px-3 py-2 text-body shadow-surface-1 ${callback.error ? 'text-destructive' : 'text-foreground'}`}>{callback.text}</p> : null;
  const teamKey = <TeamSshKey identity={teamGitIdentity} />;
  if (!github) return <>{banner}<Group title="GitHub App"><EmptyState icon={icon(GitPullRequest, 20)} title="Loading GitHub…" description="Asking GitSpace Cloud for your GitHub App." /></Group>{teamKey}</>;
  const refusalNote = refusal ? <p data-github-refusal className="text-caption text-muted-foreground">{refusal}: Owners create and install the team’s GitHub App, replace its key and answer its installs.</p> : null;
  if (!github.app) return <>{banner}{refusalNote}<GitHubAppCreate onStartGitHubApp={onStartGitHubApp} refusal={refusal} />{teamKey}</>;
  const app = github.app;
  let index = 0;
  const rows = [
    ...github.installations.map((installation) => <GitHubOrganizationRow key={`installation:${installation.id}`} index={index++} login={installation.account.login} title={installation.account.login}
      summary={`${installation.account.kind === 'organization' ? 'Organization' : 'Account'} · ${installation.repositorySelection === 'all' ? 'all repositories' : `${installation.repositories.length} selected ${installation.repositories.length === 1 ? 'repository' : 'repositories'}`}`}
      state={<Badge variant="dot" size="compact" color="green">Installed</Badge>}
      actions={<>
        <Button variant="secondary" size="compact" trailingIcon={glyph(LinkExternal01)} onClick={() => window.open(githubInstallationUrl(installation), '_blank', 'noopener,noreferrer')}>Choose repositories on GitHub</Button>
        <Act reason={refusal} variant="ghost" size="compact" onClick={() => setUninstalling(installation)}>Uninstall…</Act>
      </>}>
      <GitHubFact label="Repositories">{installation.repositories.length ? <span className="font-mono">{installation.repositories.join(', ')}</span> : installation.repositorySelection === 'all' ? 'All repositories' : 'None selected'}</GitHubFact>
      <GitHubFact label="Projects">{installation.projects.length ? installation.projects.map((project) => project.name).join(', ') : 'No GitSpace project uses these repositories yet'}</GitHubFact>
      <GitHubFact label="Installed">{githubTime(installation.installedAt)}</GitHubFact>
    </GitHubOrganizationRow>),
    ...github.unconfirmed.map((installation) => <GitHubOrganizationRow key={`unconfirmed:${installation.id}`} index={index++} login={installation.account.login} title={installation.account.login}
      summary={`${installation.account.kind === 'organization' ? 'Organization' : 'Account'} · ${installation.repositorySelection === 'all' ? 'all repositories' : `${installation.repositories.length} selected ${installation.repositories.length === 1 ? 'repository' : 'repositories'}`}`}
      state={<Badge variant="dot" size="compact" color="amber">Is this yours?</Badge>}
      actions={<>
        <Act reason={refusal} variant="primary" size="compact" loading={pending === `confirm:${installation.id}`} disabled={pending !== null} onClick={() => void run(`confirm:${installation.id}`, { kind: 'confirm', installationId: installation.id })}>Yes, it's mine</Act>
        <Act reason={refusal} variant="ghost" size="compact" loading={pending === `uninstall:${installation.id}`} disabled={pending !== null} onClick={() => void run(`uninstall:${installation.id}`, { kind: 'uninstall', installationId: installation.id })}>Not mine: uninstall</Act>
      </>}>
      <GitHubFact label="Installed">{githubTime(installation.installedAt)} by <span className="font-mono">{installation.installedBy}</span></GitHubFact>
      <GitHubFact label="Why we ask">You have a request whose organization GitSpace doesn't know. If this install answers it, keep it and the request is resolved.</GitHubFact>
      <GitHubFact label="Repositories">{installation.repositorySelection === 'all' ? 'All repositories' : <span className="font-mono">{installation.repositories.join(', ') || 'None selected'}</span>}</GitHubFact>
      <GitHubFact label="Until you confirm">GitSpace doesn't use it: no access to its repositories, none of its events. Uninstalled {githubTime(installation.removeAt)} if not confirmed.</GitHubFact>
    </GitHubOrganizationRow>),
    ...github.uninstalled.map((installation) => <GitHubOrganizationRow key={`uninstalled:${installation.id}`} index={index++} login={installation.account.login} title={installation.account.login}
      summary={`${installation.account.kind === 'organization' ? 'Organization' : 'Account'} · not installed`}
      state={<Badge variant="dot" size="compact" color="red">Uninstalled on GitHub</Badge>}
      actions={<>
        <Act reason={refusal} variant="primary" size="compact" trailingIcon={glyph(LinkExternal01)} disabled={pending !== null} onClick={() => void installAgain()}>Install again</Act>
        <Act reason={refusal} variant="ghost" size="compact" loading={pending === `dismiss:${installation.id}`} disabled={pending !== null} onClick={() => void run(`dismiss:${installation.id}`, { kind: 'dismiss-uninstalled', installationId: installation.id })}>Dismiss</Act>
      </>}>
      <GitHubFact label="Uninstalled">{githubTime(installation.uninstalledAt)} by <span className="font-mono">{installation.uninstalledBy}</span> on GitHub</GitHubFact>
      <GitHubFact label="Affected">{installation.projects.length ? `${installation.projects.map((project) => project.name).join(', ')} can no longer sync ${installation.projects.map((project) => project.repository.slice(project.repository.indexOf('/') + 1)).join(', ')}; their workspaces keep their cloud copies.` : 'No GitSpace project used it.'}</GitHubFact>
    </GitHubOrganizationRow>),
    ...github.requests.map((request) => <GitHubOrganizationRow key={`request:${request.id}`} index={index++} login={request.organization} title={request.organization ?? 'Unknown organization'}
      summary={request.organization ? 'Organization · not installed' : 'Organization not known yet'}
      state={request.organization ? <Badge variant="dot" size="compact" color="amber">Waiting on an owner</Badge> : <Badge variant="dot" size="compact" color="gray">Requested</Badge>}
      actions={<>
        <CopyStepsButton variant={request.organization ? 'primary' : 'secondary'} text={ownerStepsText(app.name, request.organization, request.repository)} />
        {request.organization ? <Button variant="secondary" size="compact" trailingIcon={glyph(LinkExternal01)} onClick={() => window.open(githubInstallationsUrl(request.organization ?? ''), '_blank', 'noopener,noreferrer')}>I'm an owner: open on GitHub</Button> : null}
        <Act reason={refusal} variant="ghost" size="compact" disabled={pending !== null} onClick={() => setCancelling(request)}>Cancel request</Act>
      </>}>
      <GitHubFact label="Requested">by you · {githubTime(request.firstRequestedAt)}{request.times > 1 ? `, and again ${githubTime(request.lastRequestedAt)} (${request.times} requests, shown once)` : ''}</GitHubFact>
      {request.organization
        ? <>
            {request.repository ? <GitHubFact label="For">{request.project ? `${request.project.name} · ` : ''}<span className="font-mono">{request.repository}</span></GitHubFact> : null}
            <GitHubFact label="Waiting">Requested {formatRelativeTime(new Date(request.firstRequestedAt))} · GitSpace keeps the install when an owner of {request.organization} approves it, whenever that is.</GitHubFact>
          </>
        : <GitHubFact label="Note">GitHub doesn't tell GitSpace which organization a request is for. When an owner approves it, GitSpace asks you to confirm the install before using it.</GitHubFact>}
      <OwnerSteps appName={app.name} organization={request.organization} repository={request.repository} />
    </GitHubOrganizationRow>),
  ];
  const uninstallingProjects = uninstalling?.projects.map((project) => project.name).join(', ') ?? '';
  return <>
    {banner}
    {refusalNote}
    <GitHubAppSummary app={app} refusal={refusal} onStartGitHubInstall={onStartGitHubInstall} onRotateGitHubKey={onRotateGitHubKey} />
    <Group title="Organizations">
      {rows.length ? <SettingRows>{rows}</SettingRows> : <EmptyState icon={icon(GitPullRequest, 20)} title="Not installed yet" description="Install the App on GitHub and choose its repositories. GitSpace projects whose remote is one of them link automatically." />}
      {github.removed[0]
        ? <div className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
            <span>GitSpace removed {github.removed.length} {github.removed.length === 1 ? 'install' : 'installs'} it didn't expect · latest {githubTime(github.removed[0].removedAt)}</span>
            <Button variant="tertiary" size="compact" onClick={() => setReviewingRemoved(true)}>Review</Button>
          </div>
        : null}
      {actionError ? <p role="alert" className="text-caption text-destructive">{actionError}</p> : null}
    </Group>
    <Accordion type="single" collapsible>
      <AccordionItem value="deliveries" index={0}>
        <AccordionTrigger>Recent webhook deliveries · {github.deliveries.length}</AccordionTrigger>
        <AccordionContent>{github.deliveries.length
          ? <ul className="flex flex-col gap-2 text-caption">{github.deliveries.map((delivery) => <li key={delivery.id} className="flex flex-wrap gap-x-3">
              <span className="w-32 shrink-0 tabular-nums text-muted-foreground">{githubTime(delivery.receivedAt)}</span>
              <span className="font-mono text-foreground">{delivery.event}{delivery.action ? `.${delivery.action}` : ''}</span>
              <span className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">{delivery.repository ?? 'no repository'} · {delivery.outcome}</span>
            </li>)}</ul>
          : <p className="text-caption text-muted-foreground">GitHub sends webhook events here once the App is installed.</p>}</AccordionContent>
      </AccordionItem>
    </Accordion>
    <Dialog open={uninstalling !== null} onOpenChange={(open) => { if (!open) setUninstalling(null); }}>
      {uninstalling ? <DialogContent>
        <DialogHeader>
          <DialogTitle>Uninstall {app.name} from {uninstalling.account.login}?</DialogTitle>
          <DialogDescription>This removes the App from {uninstalling.account.login} on GitHub, for the whole {uninstalling.account.kind === 'organization' ? 'organization' : 'account'}. An owner can install it again later.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2 text-caption text-muted-foreground">
          <span className="font-medium text-foreground">{uninstallingProjects ? `What stops for ${uninstallingProjects}` : 'What stops'}</span>
          <span>· Cloud imports and syncing of these private repositories</span>
          <span>· Pushes, pull requests and checks GitSpace makes as the App</span>
          <span>· GitHub events for their automations</span>
          <span>Workspaces keep their cloud copies and branches; nothing is deleted.</span>
        </div>
        <DialogFooter>
          <Button variant="secondary" type="button" disabled={pending !== null} onClick={() => setUninstalling(null)}>Cancel</Button>
          <Button variant="primary" type="button" loading={pending === `uninstall:${uninstalling.id}`} disabled={pending !== null} onClick={() => void run(`uninstall:${uninstalling.id}`, { kind: 'uninstall', installationId: uninstalling.id }).then((done) => { if (done) setUninstalling(null); })}>Uninstall from {uninstalling.account.login}</Button>
        </DialogFooter>
      </DialogContent> : null}
    </Dialog>
    <Dialog open={cancelling !== null} onOpenChange={(open) => { if (!open) setCancelling(null); }}>
      {cancelling ? <DialogContent>
        <DialogHeader>
          <DialogTitle>Cancel this request?</DialogTitle>
          <DialogDescription>GitSpace forgets it. GitHub keeps the request until an owner answers it; to withdraw it there too, open the App's install page on GitHub and choose Cancel Request{cancelling.organization ? ` next to ${cancelling.organization}` : ''}.</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="ghost" type="button" trailingIcon={glyph(LinkExternal01)} onClick={() => window.open(`https://github.com/apps/${encodeURIComponent(app.slug)}/installations/select_target`, '_blank', 'noopener,noreferrer')}>Open GitHub</Button>
          <Button variant="primary" type="button" loading={pending === `cancel:${cancelling.id}`} disabled={pending !== null} onClick={() => void run(`cancel:${cancelling.id}`, { kind: 'cancel-request', requestId: cancelling.id }).then((done) => { if (done) setCancelling(null); })}>Forget request</Button>
        </DialogFooter>
      </DialogContent> : null}
    </Dialog>
    <Dialog open={reviewingRemoved} onOpenChange={setReviewingRemoved}>
      {reviewingRemoved ? <DialogContent>
        <DialogHeader>
          <DialogTitle>Installs GitSpace removed</DialogTitle>
          <DialogDescription>Each was installed with no pending request that could be for its account and not by you, or waited for your confirmation and didn't get it, so GitSpace uninstalled it. The latest {GITHUB_REMOVED_KEPT} are kept.</DialogDescription>
        </DialogHeader>
        <ul className="flex max-h-[320px] flex-col gap-2 overflow-y-auto text-caption">
          {github.removed.map((removed, position) => <li key={`${removed.account}:${removed.removedAt}:${position}`} className="flex gap-3">
            <span className="w-32 shrink-0 tabular-nums text-muted-foreground">{githubTime(removed.removedAt)}</span>
            <span className="min-w-0 flex-1 text-foreground">{removed.account}</span>
            <span className="font-mono text-muted-foreground">by {removed.installedBy}</span>
          </li>)}
        </ul>
        <p className="text-caption text-muted-foreground">Was one of these yours? Install again from Install on GitHub, or from the project that needs it, so GitSpace expects it.</p>
        <DialogFooter>
          <Button variant="secondary" type="button" onClick={() => setReviewingRemoved(false)}>Close</Button>
          <Act reason={refusal} variant="ghost" type="button" loading={pending === 'clear-removed'} disabled={pending !== null} onClick={() => void run('clear-removed', { kind: 'clear-removed' }).then((done) => { if (done) setReviewingRemoved(false); })}>Clear list</Act>
        </DialogFooter>
      </DialogContent> : null}
    </Dialog>
    {teamKey}
  </>;
}
export function DefaultsSettings({ settings, machines, onChange }: Pick<SettingsPageProps, 'settings' | 'machines' | 'onChange'>) {
  const update = (value: Partial<UserSettings['defaults']>) => onChange(replace(settings, 'defaults', { ...settings.defaults, ...value }));
  return <>
    <Group title="Placement"><SettingRows><SettingRow title="Default machine" description="New spaces open here when available."><Select value={settings.defaults.machineId ?? ''} onValueChange={(value) => update({ machineId: value || null })}><SelectTrigger aria-label="Default machine" />{selectOptions([{ value: '', label: 'Automatic' }, ...machines.map((machine) => ({ value: machine.id, label: machine.label }))])}</Select></SettingRow></SettingRows></Group>
  </>;
}
/** Reruns first-run setup, which edits the team's Default inference profile, machines and runtime: Team › Runtime. */
export function RunSetupAgain() {
  return <Group title="Setup"><SettingRows><SettingRow title="Run setup again" description="Walk through profile, machine, inference, voice, runtime, Git, and defaults from the start."><Button variant="secondary" size="compact" asChild><a href="/settings?mode=onboarding" onClick={(event) => { if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); const url = new URL(window.location.href); url.searchParams.set('mode', 'onboarding'); navigateProductUrl(url); }}>Open setup</a></Button></SettingRow></SettingRows></Group>;
}

const onboardingInfo: Record<OnboardingSection, { kicker: string; title: string; description: string }> = {
  profile: { kicker: 'Team', title: 'Your GitSpace profile', description: 'Cloud-owned identity and namespace shared by every machine.' },
  machines: { kicker: 'Machines', title: 'Machines', description: 'Live fleet state and placement notes from GitSpace Cloud.' },
  'runtime-providers': { kicker: 'Default inference', title: 'Set up Default inference', description: 'Connect providers and configure the Default profile. The same profile is available under Settings → Inference after setup.' },
  voice: { kicker: 'Voice', title: 'Pick a narration voice', description: 'The voice you hear when an agent narrates a walkthrough, saved to the Default profile’s Speech service.' },
  runtime: { kicker: 'Runtime', title: 'Shared Advanced settings', description: 'Shared runtime configuration for every inference profile. Manage Models, Agents, and Providers under Settings → Inference.' },
  git: { kicker: 'Git', title: 'Git identity', description: 'How commits from turns you start are authored, the SSH key your own machines use, and your GitHub. Team machines’ SSH key is under Settings › GitHub.' },
  defaults: { kicker: 'Defaults', title: 'Workspace defaults', description: 'Cloud-owned defaults for new work.' },
};
export function SaveState({ saving, error }: Pick<SettingsPageProps, 'saving' | 'error'>) {
  if (error) return <span role="alert" className="text-caption text-destructive">{error}</span>;
  return saving ? <span className="text-caption text-muted-foreground">Saving…</span> : null;
}
/** Saves the settings draft that Profile, Git identity and Defaults edit. */
export function SaveChanges(props: Pick<SettingsPageProps, 'saving' | 'error' | 'settings' | 'onSave'>) {
  return <><SaveState {...props} /><Button variant="primary" disabled={props.saving} onClick={() => settle(props.onSave(props.settings))}>{props.saving ? 'Saving' : 'Save changes'}</Button></>;
}
function OnboardingContent({ section, ...props }: { section: OnboardingSection } & SettingsPageProps) {
  if (section === 'runtime') return <RuntimeSettingsEditor {...props} sections={['Advanced']} tab="Advanced" />;
  if (section === 'runtime-providers') return <>{props.inferenceSetup}</>;
  if (section === 'voice') return <VoiceSetup />;
  if (section === 'git') return <GitSettings {...props} />;
  if (section === 'machines') return <MachineSettings {...props} whose="team" />;
  if (section === 'defaults') return <DefaultsSettings {...props} />;
  return <><ProfileSettings {...props} /><TeamHandleSettings {...props} /></>;
}
/** First-run setup: profile, machine, inference, voice, runtime, Git and defaults, one step at a time. */
export function OnboardingPage(props: SettingsPageProps) {
  const [step, setStep] = useState(0);
  const steps: Array<{ label: string; section: OnboardingSection }> = [{ label: 'Profile', section: 'profile' }, { label: 'Machine', section: 'machines' }, { label: 'Inference', section: 'runtime-providers' }, { label: 'Voice', section: 'voice' }, { label: 'Advanced', section: 'runtime' }, { label: 'Git', section: 'git' }, { label: 'Defaults', section: 'defaults' }];
  const current = steps[step]!;
  const info = onboardingInfo[current.section];
  const last = step === steps.length - 1;
  const profileIncomplete = step === 0 && (!props.settings.profile.displayName.trim() || !props.settings.profile.handle);
  const inferenceIncomplete = current.section === 'runtime-providers' && props.inferenceGate !== 'ready';
  // With no provider there is nothing else to do on this step; the Inbox lists the missing provider until one connects.
  const inferenceSkippable = current.section === 'runtime-providers' && props.inferenceGate === 'connect-provider';
  const advance = async () => { if (last) await props.onComplete({ ...props.settings, onboardingComplete: true }); else { await props.onSave(props.settings); setStep((value) => value + 1); } };
  return <div className="flex min-h-0 flex-1 flex-col bg-background text-foreground"><PageCanvas>
    <div className="flex items-center justify-between gap-4 pb-4">
      <span className="flex items-center gap-2 text-body font-semibold text-foreground">{icon(Zap)}GitSpace</span>
      <span className="flex items-center gap-3"><SaveState {...props} /><Badge color="gray"><span className="tabular-nums">{step + 1} of {steps.length}</span></Badge></span>
    </div>
    <PageHeader kicker={info.kicker} title={info.title} description={info.description} actions={<>
      {current.section === 'runtime' ? <RuntimeSyncBadge runtimeSync={props.runtimeSync} /> : null}
      <span aria-hidden className="flex items-center gap-1.5">{steps.map(({ label }, index) => <i key={label} className={`h-1.5 w-1.5 rounded-full ${index === step ? 'bg-foreground' : 'bg-border'}`} />)}</span>
    </>} />
    <div className="flex flex-col gap-8"><OnboardingContent section={current.section} {...props} /></div>
    {last ? <Group title="Your GitSpace source"><SettingRows><SettingRow title="GitSpace is included" description="Your team always includes the GitSpace source project. Open it on a machine when you are ready to make changes; setup does not need a running machine or GitHub authorization."><Badge color="green">Included</Badge></SettingRow></SettingRows></Group> : null}
    <footer className="mt-10 flex items-center justify-between gap-4 border-t border-border pt-6">
      <Button variant="secondary" disabled={step === 0 || props.saving} onClick={() => setStep((value) => value - 1)}>Back</Button>
      <span className="flex items-center gap-3">
        {inferenceSkippable ? <>
          <span className="text-caption text-muted-foreground">Agents can’t run until a provider is connected.</span>
          <Button variant="secondary" disabled={props.saving} onClick={() => settle(advance())}>Skip for now</Button>
        </> : null}
        <Button variant="primary" disabled={profileIncomplete || inferenceIncomplete || props.saving} onClick={() => settle(advance())}>{last ? props.saving ? 'Finishing setup…' : 'Open GitSpace' : 'Continue'}</Button>
      </span>
    </footer>
  </PageCanvas></div>;
}
