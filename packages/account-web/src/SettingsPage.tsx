// What Team › Inference still draws from here: an inference profile's editor (its models, providers and services).
// Settings' pages are in settings/pages.tsx.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { AvailableModel, RuntimeSettingValue } from '@gitspace/protocol';
import { BUILT_IN_MODEL_ROLES, DEFAULT_INFERENCE_PROFILE_ID, MIN_CONTEXT_LIMIT, MODEL_ROLE_LABELS, SEARCH_MODEL_PROVIDERS, SERVICE_OFF, contextLimitsSchema, defaultServiceSelector, inferenceSettingSection, parseModelRoleSelector, unofferedServiceReason, type AiServices } from '@gitspace/protocol/inference';
import { rpcErrorMessage } from './rpc-error-message.js';
import {
  Accordion, AccordionContent, AccordionItem, AccordionTrigger, Button, Card, CardDescription, CardFooter, CardGroup, CardHeader, CardTitle,
  InputField, InputGroup, Select, SelectContent, SelectItem, SelectTrigger, Slider, TabsSubtle, TabsSubtleItem, TabsSubtlePanel, useShape,
} from '@gitspace/ui';
import { ProvidersSection, type ProvidersSectionProps } from './ProvidersSection.js';
import { ServiceUsageSection } from './ServiceUsage.js';
import { ModelCombobox, modelOptions, type ModelOption } from './ModelCombobox.js';
import { SpeechServicePicker } from './SpeechSettings.js';
import { aiServiceOptions } from './inference-settings.js';
import type { SettingsPageProps } from './settings/props.js';

const SETTINGS_TABS = ['Models', 'Providers', 'Services'] as const;
export type SettingsTab = (typeof SETTINGS_TABS)[number];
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
  }
  const tabIndex = sections.indexOf(tab);
  return <>
    {subtleTabs(sections, tab, (value) => onTabChange?.(sections.find((section) => section === value) ?? tab), 'omp-tabs')}
    <TabsSubtlePanel index={tabIndex} selectedIndex={tabIndex} idPrefix="omp-tabs" className="flex flex-col gap-8">{content}</TabsSubtlePanel>
  </>;
}
