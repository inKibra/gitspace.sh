// A profile's other models: what reads walkthroughs aloud, turns speech into text, makes and describes images, searches the
// web, and answers quick questions. Most run on Cloudflare, on GitSpace's own account, or on a connection of the team's.
import type { AvailableModel, ServiceUsageRow } from '@gitspace/protocol';
import { SEARCH_MODEL_PROVIDERS, SERVICE_OFF, defaultServiceSelector, parseModelRoleSelector, serviceSelectorsOf, unofferedServiceReason, type AiServices } from '@gitspace/protocol/inference';
import { useEffect, useState, type ReactNode } from 'react';
import { aiServiceOptions, serviceModelName } from '../inference-settings.js';
import { usd } from '../inspector/UsageView.js';
import { ModelCombobox, type ModelOption } from '../ModelCombobox.js';
import { rpcClient } from '../rpc-client.js';
import { SpeechServicePicker } from '../SpeechSettings.js';
import type { ProfileRead } from './inference-accounts.js';
import { ModelSelect, Warned } from './inference-kit.js';
import { allowedModels, allows, connectedBy, providerOf, withService, type Held, type ProfileChange } from '@gitspace/protocol/inference-model';
import { Note, Row, Rows } from './team-kit.js';

/** Days the services' spending is added up over. */
const SPENT_DAYS = 30;
/** What each service spent on a profile, as "1,204 answers, $0.42 in 30 days"; null until it is read, and for none. */
export function useServiceSpending(profileId: string | null): (service: ServiceUsageRow['service']) => string | null {
  const [rows, setRows] = useState<{ profileId: string; rows: readonly ServiceUsageRow[] } | null>(null);
  useEffect(() => {
    if (profileId === null) return;
    let live = true;
    void rpcClient.providers.serviceUsage({ profileId, days: SPENT_DAYS }).then((read) => { if (live && read.status === 'ok') setRows({ profileId, rows: read.value.rows }); });
    return () => { live = false; };
  }, [profileId]);
  return (service) => {
    if (rows === null || rows.profileId !== profileId) return null;
    const own = rows.rows.filter((row) => row.service === service), answers = own.reduce((sum, row) => sum + row.requests, 0);
    return answers === 0 ? null : `${answers.toLocaleString('en-US')} ${answers === 1 ? 'answer' : 'answers'}, ${usd(own.reduce((sum, row) => sum + row.costUsd, 0))} in ${SPENT_DAYS} days`;
  };
}

interface Runnable { models: readonly AvailableModel[]; imageModels: readonly AvailableModel[]; decisionModels: readonly AvailableModel[] }
/** What a profile's own connections run now (`providers.models`), read again when `key` changes; null until then. */
function useRunnable(profileId: string, key: string): Runnable | null {
  const [found, setFound] = useState<Runnable | null>(null);
  useEffect(() => {
    let live = true;
    void rpcClient.providers.models({ profileId, byConnection: true }).then((read) => { if (live && read.status === 'ok') setFound({ models: read.value.models, imageModels: read.value.imageModels, decisionModels: read.value.decisionModels ?? [] }); });
    return () => { live = false; };
  }, [profileId, key]);
  return found;
}

/** Cloudflare's Web Search API, run on GitSpace's account. Exa keeps some data. */
const SEARCH_ENGINES: readonly ModelOption[] = [{ value: 'cloudflare/ceramic', label: 'Ceramic · Cloudflare' }, { value: 'cloudflare/linkup', label: 'Linkup · Cloudflare' }, { value: 'cloudflare/exa', label: 'Exa, keeps some data · Cloudflare' }];
/** OpenAI's transcription models, run with an OpenAI API key of the profile once you stop speaking. */
const OPENAI_DICTATION: readonly ModelOption[] = [['gpt-transcribe', 'GPT Transcribe'], ['gpt-4o-transcribe', 'GPT-4o Transcribe'], ['gpt-4o-mini-transcribe', 'GPT-4o mini Transcribe'], ['whisper-1', 'Whisper']].map(([id, name]) => ({ value: `openai/${id}`, label: `${name}, after you stop · OpenAI API` }));

/** One of `options`, or a stored one that can't be used now, said so with `reason`. */
function ServiceSelect({ label, value, options, reason, ready, onChange }: { label: string; value: string; options: readonly ModelOption[]; reason: string | null; ready: boolean; onChange(value: string, label: string): void }) {
  const known = options.some((option) => option.value === value && !option.disabled);
  const name = serviceModelName(value.slice(value.indexOf('/') + 1)), stored: ModelOption = { value, label: ready || reason ? `${name} · can’t be used now` : name };
  const choices = known ? options : [stored, ...options.filter((option) => option.value !== value)];
  return <>
    <ModelCombobox ariaLabel={label} size="compact" options={choices} value={value} onValueChange={(next) => { const picked = choices.find((option) => option.value === next); if (picked && next !== value) onChange(next, picked.label); }} />
    {!known && (reason || ready) ? <Warn>{reason ?? 'Its connection doesn’t offer it now. Choose another.'}</Warn> : null}
  </>;
}
function Warn({ children }: { children: ReactNode }) {
  return <span role="alert" className="text-caption"><Warned>{children}</Warned></span>;
}

/** The Other models part of a profile. `save` makes a change and says `text`. */
export function OtherModels({ profileId, profile, read, ai, save, onFast }: { profileId: string; profile: Held; read: ProfileRead; ai: AiServices | null; save(text: string, change: ProfileChange): void; onFast(): void }) {
  const { settings, catalog } = profile;
  const runnable = useRunnable(profileId, JSON.stringify([settings.enabledModels, read.accounts.map(({ id, disabled }) => [id, disabled])]));
  const spent = useServiceSpending(profileId);
  const on = connectedBy(read.accounts);
  const stored = (path: string, unset: string) => serviceSelectorsOf(settings[path])[0] ?? unset;
  /** Of a model that may be at two providers, the one that has it now. */
  const now = (path: string, unset: string, models: readonly ModelOption[]) => serviceSelectorsOf(settings[path]).find((value) => models.some((model) => model.value === value)) ?? stored(path, unset);
  /** Where a model that may be at two providers goes on when the first has run out. */
  const then = (path: string) => { const next = serviceSelectorsOf(settings[path]).slice(1).map(parseModelRoleSelector).find((selector) => !selector.standIn && allows(profile, selector.selector)); return next && on(providerOf(next.selector)) ? <span className="text-caption text-muted-foreground">Goes on with the {catalog.provider(providerOf(next.selector)).name} when that has run out.</span> : null; };
  const named = (models: readonly AvailableModel[]): ModelOption[] => models.map((model) => ({ value: `${model.provider}/${model.id}`, label: `${model.name || model.id} · ${catalog.provider(model.provider).name}` }));
  const openAiKey = read.accounts.some((account) => account.provider === 'openai' && !account.disabled);
  const choose = (name: string, path: string) => (value: string, label: string) => save(value === SERVICE_OFF ? `${name} is off in ${profile.name}.` : `${name} uses ${label}.`, withService(path, value));
  const imageModels = named(runnable?.imageModels ?? []), searchModels = named((runnable?.models ?? []).filter((model) => Object.hasOwn(SEARCH_MODEL_PROVIDERS, model.provider))), decisionModels = named(runnable?.decisionModels ?? []);
  const dictation = stored('dictation', defaultServiceSelector('dictation', ai)), images = now('images', '', imageModels), search = now('search', 'cloudflare/ceramic', searchModels), decisions = now('decisions', defaultServiceSelector('decisions', ai), decisionModels);
  const cloudImages = aiServiceOptions('images', ai), automaticImage = imageModels[0]?.label ?? cloudImages.find(({ value }) => value === defaultServiceSelector('images', ai))?.label;
  const vision = parseModelRoleSelector(stored('visionFallback', ''));
  const seeing = allowedModels(profile).filter((model) => model.images);
  const visions = serviceSelectorsOf(settings.visionFallback).map((value) => parseModelRoleSelector(value).selector);
  const visionWarn = vision.selector === '' || visions.some((model) => allows(profile, model) && on(providerOf(model))) ? null : !allows(profile, vision.selector) ? 'This model isn’t allowed any more. Choose another.' : !on(providerOf(vision.selector)) ? `The team’s ${catalog.provider(providerOf(vision.selector)).name} isn’t connected now, so it doesn’t answer.` : null;
  const control = (content: ReactNode) => <span className="flex w-72 flex-col gap-1.5 max-md:w-full">{content}</span>;
  const described = (text: string, spending: string | null = null) => <span className="flex flex-col gap-0.5"><span>{text}</span>{spending ? <span>{spending}</span> : null}</span>;
  return <>
    <Rows label="Other models">
      <Row title="Voice" description="Reads walkthroughs aloud.">{control(<SpeechServicePicker value={stored('speech', '')} profileId={profileId} openAiKey={openAiKey} ai={ai} onChange={(value, text) => save(`${text} in ${profile.name}.`, withService('speech', value))} />)}</Row>
      <Row title="Dictation" description="Turns your speech into text in the message box.">{control(<ServiceSelect label="Dictation" value={dictation} ready reason={unofferedServiceReason('dictation', dictation, ai)}
        options={[...aiServiceOptions('dictation', ai), ...(openAiKey ? OPENAI_DICTATION : []), { value: SERVICE_OFF, label: 'Off: no microphone' }]} onChange={choose('Dictation', 'dictation')} />)}</Row>
      <Row title="Images" description="Makes the images agents ask for.">{control(images === '' || runnable ? <ServiceSelect label="Images" value={images === '' ? 'automatic' : images} ready={runnable !== null} reason={unofferedServiceReason('images', images, ai)}
        options={[{ value: 'automatic', label: `Automatic${automaticImage ? `: ${automaticImage}` : ''}` }, ...cloudImages, ...imageModels, { value: SERVICE_OFF, label: 'Off: agents can’t make images' }]}
        onChange={(value, label) => value === 'automatic' ? save('GitSpace chooses what makes images.', withService('images', null)) : choose('Images', 'images')(value, label)} /> : null)}</Row>
      <Row title="Web search" description="Looks things up on the web for agents.">{control(<><ServiceSelect label="Web search" value={search} ready={runnable !== null} reason={null}
        options={[...SEARCH_ENGINES, ...searchModels, { value: SERVICE_OFF, label: 'Off: agents can’t search the web' }]} onChange={choose('Web search', 'search')} />{then('search')}</>)}</Row>
      <Row title="Reading images" description="Describes images to a model that can’t see them. When it is off, such a model is told it can’t see the image.">{control(<>
        <ModelSelect label="Reading images" value={vision.selector} models={seeing} catalog={catalog} none="Off" first={[{ value: '', label: 'Off' }]} can={on}
          onChange={(value) => save(value ? `Reading images uses ${catalog.full(value)}.` : `Reading images is off in ${profile.name}.`, withService('visionFallback', value === '' ? null : vision.thinking === null ? value : `${value}:${vision.thinking}`))} />
        {visionWarn ? <Warn>{visionWarn}</Warn> : then('visionFallback')}
      </>)}</Row>
      <Row title="Decisions" description={described('Answers quick yes-or-no and pick-one questions, for agents and automations. If it fails, the Fast model answers.', spent('decision'))}>{control(<ServiceSelect label="Decisions" value={decisions} ready={runnable !== null} reason={unofferedServiceReason('decisions', decisions, ai)}
        options={[...aiServiceOptions('decisions', ai), ...decisionModels, { value: SERVICE_OFF, label: 'Off: the Fast model answers' }]} onChange={choose('Decisions', 'decisions')} />)}</Row>
      <Row title="Ghosts" description={described('Answers questions about a session from its history, without disturbing the agent in it.', spent('ghost'))}>{control(<span className="text-body text-foreground">Uses the <button type="button" className="rounded-sm underline underline-offset-2" onClick={onFast}>Fast role</button></span>)}</Row>
    </Rows>
    <Note>Spending by day is on the Usage page, outside Settings.</Note>
  </>;
}
