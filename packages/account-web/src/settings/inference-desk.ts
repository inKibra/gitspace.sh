// What every part and dialog of Team › Inference works from: the team's profiles with their models and connections, the
// projects that use them by name, and saving a change to a profile, which says what it did with an Undo.
import type { PersonModel, TeamInference, TeamProfile } from '@gitspace/protocol/inference-profiles';
import { useEffect, useState } from 'react';
import { useInference, type InferenceController } from '../InferenceContext.js';
import { rpcClient } from '../rpc-client.js';
import { useAccountDirectorySnapshot } from '../SynchronizationProvider.js';
import { useProfileReads, type ProfileRead, type ProfileReads } from './inference-accounts.js';
import { connectedBy, held, profileNamed, undoing, type Held, type ProfileChange, type Running } from '@gitspace/protocol/inference-model';
import { refusalOf } from './team-kit.js';

/** A profile with what it can have and what the team connected in it, once that is read. */
export interface OpenProfile extends Running { stored: TeamProfile; read: ProfileRead }
export interface Desk {
  team: TeamInference;
  inference: InferenceController;
  reads: ProfileReads;
  /** The projects that have a profile, by id. */
  projectIds: readonly string[];
  nameOf(projectId: string): string;
  /** The viewer's own choices of models. */
  choices: readonly PersonModel[];
  /** Null until its models and connections are read. */
  open(profileId: string): OpenProfile | null;
  /** The projects that use a profile. */
  usedIn(profileId: string): string[];
  /** Runs a change and says `text` with its Undo; answers the refusal, which the change line says too. */
  act(change: () => Promise<unknown>, text: string, undo?: () => Promise<void>): Promise<string | null>;
  /** Changes a profile's form, with an Undo that is made on what the profile holds by then. */
  save(profileId: string, text: string, change: ProfileChange): Promise<string | null>;
  said(text: string, undo?: () => Promise<void>): void;
  failed(text: string): void;
}

/** The own model choices of whom `client` acts as; `keep` takes the answer of a change. */
export function usePersonModels(client: typeof rpcClient): { choices: readonly PersonModel[]; error: string | null; keep(choices: readonly PersonModel[]): void } {
  const [choices, setChoices] = useState<readonly PersonModel[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void client.personal.models.list({}).then((read) => {
      if (!live) return;
      if (read.status === 'ok') setChoices(read.value.choices); else setError(refusalOf(read.error, 'Read your models'));
    });
    return () => { live = false; };
  }, [client]);
  return { choices, error, keep: setChoices };
}

/** A project's name, as far as the viewer may know it: an Admin sees the names of projects they aren't in. */
function useProjectNames(projects: readonly { id: string; name: string }[]): (projectId: string) => string {
  const joinable = useAccountDirectorySnapshot().value?.joinable ?? [];
  return (projectId) => projects.find(({ id }) => id === projectId)?.name ?? joinable.find((entry) => entry.projectId === projectId)?.name ?? 'a project you can’t see';
}

/** Null until the profiles are read. `read`: the profiles whose models and connections are wanted; every one by default. */
export function useDesk({ projects, said, failed, wanted }: { projects: readonly { id: string; name: string }[]; said(text: string, undo?: () => Promise<void>): void; failed(text: string): void; wanted?: readonly string[] }): Desk | null {
  const inference = useInference();
  const team = inference?.state ?? null;
  const reads = useProfileReads(wanted ?? team?.profiles.map(({ id }) => id) ?? []);
  const { choices } = usePersonModels(rpcClient);
  const nameOf = useProjectNames(projects);
  if (!inference || !team) return null;
  const act: Desk['act'] = async (change, text, undo) => {
    try { await change(); } catch (cause) { const refusal = refusalOf(cause, 'Save the change'); failed(refusal); return refusal; }
    said(text, undo);
    return null;
  };
  return {
    team, inference, reads, choices, nameOf, said, failed, act,
    projectIds: team.assignments.map(({ projectId }) => projectId),
    open: (profileId) => {
      const stored = profileNamed(team, profileId), read = reads.reads.get(profileId);
      return stored && read ? { stored, read, profile: held(stored.name, stored, read.catalog), on: connectedBy(read.accounts) } : null;
    },
    usedIn: (profileId) => team.assignments.filter((assignment) => assignment.profileId === profileId).map(({ projectId }) => projectId),
    save: async (profileId, text, change) => {
      try {
        const { before, after } = await inference.save(profileId, change);
        said(text, async () => { await inference.save(profileId, undoing(before, after)); });
        return null;
      } catch (cause) { const refusal = refusalOf(cause, 'Save the profile'); failed(refusal); return refusal; }
    },
  };
}
/** `profile` as it would be after `change`. */
export function changed({ stored, read }: OpenProfile, change: ProfileChange): Held {
  return held(stored.name, change({ settings: stored.settings, roleNotes: stored.roleNotes, ownModels: stored.ownModels }), read.catalog);
}
