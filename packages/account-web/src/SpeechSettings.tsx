// The voice that reads walkthroughs: its row under an inference profile's Other models (speech model, voice, sample, off)
// with the dialog that lists every voice, and the onboarding Voice step. Samples speak a fixed sentence through
// `speech.clip`.
import { Badge, Button, Card, CardDescription, CardFooter, CardGroup, CardHeader, CardTitle } from '@gitspace/ui';
import { PlayCircle, StopCircle } from '@untitledui/icons';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { SERVICE_OFF, defaultServiceSelector, parseServiceSelector, parseSpeechSelector, speechVoices, unofferedServiceReason, type AiServices } from '@gitspace/protocol/inference';
import { glyph } from './glyph.js';
import { useInference } from './InferenceContext.js';
import { aiServiceOptions, serviceModelName } from './inference-settings.js';
import { rpcClient } from './rpc-client.js';
import { rpcErrorMessage } from './rpc-error-message.js';
import { Choose, Labelled } from './settings/inference-kit.js';
import { withService } from '@gitspace/protocol/inference-model';
import { FlowDialog, FlowError, Note, RowField } from './settings/team-kit.js';

/** What a sample says. */
export const SPEECH_SAMPLE_TEXT = 'Here is what changed, one step at a time: the order is saved before the slot is held.';
const PlayGlyph = glyph(PlayCircle);
const StopGlyph = glyph(StopCircle);
/** OpenAI's speech model, which needs an OpenAI API key of the profile. */
const OPENAI_SPEECH_MODEL = { value: 'openai/gpt-4o-mini-tts', label: 'GPT-4o mini TTS · OpenAI API' };
/** Samples already spoken in this page, by profile and voice: playing one again costs nothing. */
const samples = new Map<string, Promise<string>>();

interface VoiceSample {
  /** The voice (a speech selector) whose sample is loading or playing, or null. */
  playing: string | null;
  error: string | null;
  toggle(voice: string): void;
}

/** One sample at a time, spoken by `speech.clip` in `profileId`'s account; starting another or leaving stops it. */
function useVoiceSample(profileId: string): VoiceSample {
  const [playing, setPlaying] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const turn = useRef(0);
  useEffect(() => () => { turn.current += 1; audio.current?.pause(); }, []);
  const toggle = (voice: string): void => {
    const current = ++turn.current;
    audio.current?.pause();
    audio.current = null;
    setError(null);
    if (playing === voice) { setPlaying(null); return; }
    setPlaying(voice);
    const key = `${profileId}\n${voice}`;
    let url = samples.get(key);
    if (!url) {
      url = rpcClient.speech.clip({ workspace: null, profileId, text: SPEECH_SAMPLE_TEXT, voice }).then((result) => {
        if (result.status === 'error') throw result.error;
        return result.value.url;
      });
      samples.set(key, url);
      url.catch(() => samples.delete(key));
    }
    void url.then(async (source) => {
      if (current !== turn.current) return;
      const element = new Audio(source);
      audio.current = element;
      element.addEventListener('ended', () => { if (current === turn.current) setPlaying(null); });
      await element.play();
    }).catch((cause: unknown) => {
      if (current !== turn.current) return;
      setPlaying(null);
      setError(rpcErrorMessage(cause, 'Play a voice sample'));
    });
  };
  return { playing, error, toggle };
}

function SampleButton({ voice, label, sample }: { voice: string; label: string; sample: VoiceSample }) {
  const playing = sample.playing === voice;
  return <Button variant="ghost" size="compact" type="button" aria-pressed={playing} aria-label={`${playing ? 'Stop' : 'Play'} ${label}`} leadingIcon={playing ? StopGlyph : PlayGlyph} onClick={() => sample.toggle(voice)}>{playing ? 'Stop' : 'Play'}</Button>;
}

/** The speech selector `model` (`<provider>/<model>`) gives: in `voice` when it has one of that name, else in the voice
 * of `fallback` when that is this model's, else in its first. */
function voiceOf(model: string, voice: string | undefined, fallback: string): string {
  const parsed = parseServiceSelector(model);
  if (!parsed) return SERVICE_OFF;
  const available = speechVoices(parsed.provider, parsed.id);
  const kept = available.find((entry) => entry.id === voice);
  return kept ? `${model}:${kept.id}` : fallback.startsWith(`${model}:`) ? fallback : `${model}:${available[0]?.id ?? ''}`;
}

/** Every voice of a speech model, each with a sample. */
function VoicesDialog({ models, now, sample, onUse, onClose }: { models: readonly { id: string; label: string }[]; now: string; sample: VoiceSample; onUse(voice: string, label: string): void; onClose(): void }) {
  const current = parseSpeechSelector(now);
  const [model, setModel] = useState(current ? `${current.provider}/${current.model}` : models[0]?.id ?? '');
  const [find, setFind] = useState('');
  const parsed = parseServiceSelector(model);
  const voices = parsed ? speechVoices(parsed.provider, parsed.id) : [];
  const shown = voices.filter((voice) => `${voice.label} ${voice.description ?? ''}`.toLowerCase().includes(find.trim().toLowerCase()));
  return <FlowDialog id="voices" wide title="Choose a voice" description={`Each reads the same line. ${voices.length === 1 ? 'One voice' : `${voices.length} voices`}.`} onClose={onClose} footer={<Button variant="ghost" onClick={onClose}>Close</Button>}>
    <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
      <Labelled label="Speech model"><Choose label="Speech model" value={model} choices={models} onChange={setModel} /></Labelled>
      <Labelled label="Find a voice"><RowField className="w-full" label="Find a voice" placeholder="British" value={find} onChange={setFind} /></Labelled>
    </div>
    {sample.error ? <FlowError>{sample.error}</FlowError> : null}
    <ul className="flex max-h-[360px] flex-col overflow-y-auto" aria-label="Voices">{shown.map((voice) => {
      const value = `${model}:${voice.id}`, used = value === now;
      return <li key={voice.id} data-voice={voice.id} className="flex items-center gap-2 border-t border-border py-2 first:border-t-0">
        <span className="flex min-w-0 flex-1 flex-col"><span className="text-body font-medium text-foreground">{voice.label}</span>{voice.description ? <span className="text-caption text-muted-foreground">{voice.description}</span> : null}</span>
        <SampleButton voice={value} label={voice.label} sample={sample} />
        {used ? <span className="w-[52px] text-center text-caption text-muted-foreground">In use</span> : <Button variant="tertiary" size="compact" aria-label={`Use ${voice.label}`} onClick={() => onUse(value, voice.label)}>Use</Button>}
      </li>;
    })}</ul>
    {shown.length ? null : <Note>No voice matches.</Note>}
  </FlowDialog>;
}

/** Which speech model reads walkthroughs and in which voice, or neither. The install's AI's models are offered (`ai`; null,
 * its default), and OpenAI's with the profile's API key; a stored one that isn't offered is kept and said to be so. */
export function SpeechServicePicker({ value, profileId, openAiKey, ai = null, onChange }: { value: string; profileId: string; openAiKey: boolean; ai?: AiServices | null; onChange(value: string, said: string): void }) {
  const sample = useVoiceSample(profileId);
  const [choosing, setChoosing] = useState(false);
  const fallback = defaultServiceSelector('speech', ai);
  const current = value || fallback;
  const selector = current === SERVICE_OFF ? null : parseSpeechSelector(current);
  const model = selector ? `${selector.provider}/${selector.model}` : SERVICE_OFF;
  const voice = selector ? speechVoices(selector.provider, selector.model).find((entry) => entry.id === selector.voice) : undefined;
  const unavailable = selector ? unofferedServiceReason('speech', current, ai) : null;
  // A refused model is not listed; saved, it is shown as this profile's.
  const offered = [...aiServiceOptions('speech', ai).filter((option) => !option.disabled), ...(openAiKey || selector?.provider === 'openai' ? [OPENAI_SPEECH_MODEL] : [])].map((option) => ({ id: option.value, label: option.label }));
  const models = selector && !offered.some(({ id }) => id === model) ? [{ id: model, label: `${serviceModelName(selector.model)} · can’t be used now` }, ...offered] : offered;
  return <span className="flex w-full flex-col gap-1.5">
    <Choose label="Voice" value={model} choices={[...models, { id: SERVICE_OFF, label: 'Off: captions only' }]} onChange={(next) => {
      const label = models.find(({ id }) => id === next)?.label;
      onChange(next === SERVICE_OFF ? SERVICE_OFF : voiceOf(next, selector?.voice, fallback), label ? `Voice uses ${label}` : 'Voice is off');
    }} />
    {selector ? <span className="flex flex-wrap items-center gap-1.5">
      <Button variant="tertiary" size="compact" aria-label={`Choose a voice. Now ${voice?.label ?? selector.voice}`} onClick={() => setChoosing(true)}>Voice: {voice?.label ?? selector.voice}…</Button>
      {voice && !unavailable ? <SampleButton voice={current} label={voice.label} sample={sample} /> : null}
    </span> : null}
    {unavailable ? <FlowError>{unavailable}</FlowError> : null}
    {voice?.description ? <span className="text-caption text-muted-foreground">{voice.description}</span> : null}
    {sample.error && !choosing ? <FlowError>{sample.error}</FlowError> : null}
    {choosing ? <VoicesDialog models={offered} now={current} sample={sample} onClose={() => setChoosing(false)} onUse={(next, label) => { setChoosing(false); onChange(next, `Walkthroughs are read by ${label}`); }} /> : null}
  </span>;
}

/** The onboarding Voice step: what narration is, every voice of the install's default speech model with a sample, and
 * Off, saved to the team's default profile. Nothing here blocks Continue. */
export function VoiceSetup(): ReactNode {
  const inference = useInference();
  const profile = inference?.state?.profiles.find((entry) => entry.id === inference.state?.defaultProfileId);
  const sample = useVoiceSample(profile?.id ?? '');
  const [error, setError] = useState<string | null>(null);
  const ai = inference?.ai ?? null;
  const stored = profile?.settings.speech;
  const fallback = defaultServiceSelector('speech', ai);
  const selected = typeof stored === 'string' ? stored : fallback;
  const speaker = fallback === SERVICE_OFF ? null : parseSpeechSelector(fallback);
  const voices = speaker ? speechVoices(speaker.provider, speaker.model).map((voice) => ({ ...voice, value: `${speaker.provider}/${speaker.model}:${voice.id}` })) : [];
  const choose = (value: string): void => {
    if (!inference || !profile || value === selected) return;
    setError(null);
    void inference.save(profile.id, withService('speech', value)).catch((cause: unknown) => setError(rpcErrorMessage(cause, 'Save the voice')));
  };
  return <>
    <p className="text-body text-muted-foreground">Agents can read walkthroughs aloud. Pick the voice you’ll hear, or captions only. You can change it later under Inference, in Other models.</p>
    <section aria-label="Narration voice" className="flex flex-col gap-3">
      <h2 className="text-subtitle font-semibold text-foreground">Voice</h2>
      {!profile ? <p role="status" className="text-caption text-muted-foreground">Loading the team’s default profile…</p> : <CardGroup orientation="inline" border="outlined" separated>
        {voices.map((voice, index) => {
          const value = voice.value;
          return <Card key={voice.id} index={index} size="compact" selected={selected === value} onClick={() => choose(value)} label={`Narrate with ${voice.label}`}>
            <CardHeader><CardTitle>{voice.label}{value === fallback ? <Badge size="compact" color="gray">Default</Badge> : null}{selected === value ? <Badge size="compact" color="blue">Selected</Badge> : null}</CardTitle><CardDescription>{voice.description}</CardDescription></CardHeader>
            <CardFooter><SampleButton voice={value} label={voice.label} sample={sample} /></CardFooter>
          </Card>;
        })}
        <Card index={voices.length} size="compact" selected={selected === SERVICE_OFF} onClick={() => choose(SERVICE_OFF)} label="Captions only, no voice">
          <CardHeader><CardTitle>Off (captions only){selected === SERVICE_OFF ? <Badge size="compact" color="blue">Selected</Badge> : null}</CardTitle><CardDescription>Walkthroughs play silently. Each line shows as a caption.</CardDescription></CardHeader>
        </Card>
      </CardGroup>}
      {error ?? sample.error ? <p role="alert" className="text-caption text-destructive">{error ?? sample.error}</p> : null}
    </section>
  </>;
}
