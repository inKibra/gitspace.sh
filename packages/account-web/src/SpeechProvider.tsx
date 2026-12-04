// The Speech a workspace's content plays narration with (`speech.ts`): the voice of the project's inference profile,
// unless this browser picked another voice of the same model, and clips of lines in it from `speech.clip`, kept in the
// workspace's drive by the worker and here in memory per voice and text (`speech-clips.ts`: a few made at a time, a
// frame's own clip first).
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { DEFAULT_INFERENCE_PROFILE_ID, SERVICE_OFF, defaultServiceSelector, parseSpeechSelector, speechVoices } from '@gitspace/protocol/inference';
import { currentDevice } from './device-session.js';
import { useInference } from './InferenceContext.js';
import { rpcClient } from './rpc-client.js';
import { SpeechContext, type Speech, type SpeechClip } from './speech.js';
import { speechClips } from './speech-clips.js';

/** This browser's voice for an account's narration: a speech selector of the profile's model. */
export function browserVoiceKey(accountId: string): string { return `gitspace.speech.voice:${accountId}`; }

function storedVoice(accountId: string): string | null {
  try { return window.localStorage.getItem(browserVoiceKey(accountId)); } catch { return null; /* private mode */ }
}

export function SpeechProvider({ projectId, workspaceId, children }: { projectId: string; workspaceId: string; children: ReactNode }) {
  const inference = useInference();
  const state = inference?.state;
  const profileId = state?.assignments.find((assignment) => assignment.projectId === projectId)?.profileId ?? DEFAULT_INFERENCE_PROFILE_ID;
  const stored = state?.profiles.find((profile) => profile.id === profileId)?.settings.speech;
  // Unknown until the profiles load: captions until then. Unset, the voice the install's AI offers, else captions.
  const configured = state ? typeof stored === 'string' ? stored : defaultServiceSelector('speech', inference?.ai ?? null) : SERVICE_OFF;
  const [accountId, setAccountId] = useState<string | null>(null);
  const [override, setOverride] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void currentDevice().then((device) => {
      if (!live || !device) return;
      setAccountId(device.userId);
      setOverride(storedVoice(device.userId));
    }, () => { /* Storage this browser cannot read (private mode, blocked site data): the profile's voice stays, and the sign-in screen reports the storage error. */ });
    return () => { live = false; };
  }, []);
  const [clips] = useState(speechClips);
  const speech = useMemo<Speech>(() => {
    const selector = configured === SERVICE_OFF ? null : parseSpeechSelector(configured);
    const model = selector ? `${selector.provider}/${selector.model}` : '';
    const voices = selector ? speechVoices(selector.provider, selector.model).map((voice) => ({ id: `${model}:${voice.id}`, label: voice.label, ...(voice.description ? { description: voice.description } : {}) })) : [];
    const chosen = voices.find((voice) => voice.id === override) ?? voices.find((voice) => voice.id === configured);
    const voice = chosen ? { id: chosen.id, label: chosen.label } : null;
    const request = (text: string, id: string) => (): Promise<SpeechClip | null> => rpcClient.speech.clip({ workspace: { projectId, workspaceId }, text, voice: id })
      .then((result) => result.status === 'ok' ? { url: result.value.url, durationMs: result.value.durationMs } : null);
    return {
      voice, voices,
      setBrowserVoice(id) {
        setOverride(id);
        if (!accountId) return;
        try {
          if (id === null) window.localStorage.removeItem(browserVoiceKey(accountId));
          else window.localStorage.setItem(browserVoiceKey(accountId), id);
        } catch { /* private mode: the choice lasts until the page reloads */ }
      },
      async clip(text, signal) {
        if (!voice) return null;
        // Shared by every player of this line: one caller's abort does not cancel it.
        const clip = await clips.clip(`${voice.id}\n${text}`, request(text, voice.id));
        return signal.aborted ? null : clip;
      },
      prepare(texts, signal) {
        if (voice) clips.prepare(texts.map((text) => ({ key: `${voice.id}\n${text}`, request: request(text, voice.id) })), signal);
      },
    };
  }, [configured, override, accountId, projectId, workspaceId, clips]);
  return <SpeechContext.Provider value={speech}>{children}</SpeechContext.Provider>;
}
