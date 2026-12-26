// The team's inference in the browser (`inference.team`): its profiles, which one is the default, which each project uses
// and what the assistant answers with. Changes run one after the other. One to a profile is a function of its form, made
// on the newest form when its turn comes, and shows at once.
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { AiServices } from '@gitspace/protocol/inference';
import type { ProfileForm, TeamInference, TeamProfile } from '@gitspace/protocol/inference-profiles';
import { rpcErrors } from '@gitspace/protocol/rpc-contract';
import { rpcClient } from './rpc-client.js';
import { rpcErrorMessage } from './rpc-error-message.js';
import type { ProfileChange } from '@gitspace/protocol/inference-model';
import { useAccountInference, useAiServices } from './SynchronizationProvider.js';

export interface InferenceController {
  state: TeamInference | null;
  /** What the install's AI binding offers the Cloudflare services; null or absent, every option. */
  ai?: AiServices | null;
  loading: boolean;
  /** Why the profiles could not be read. */
  error: string | null;
  refresh(): Promise<void>;
  /** Makes a profile and gives it to projects; answers its id. */
  create(name: string, form: ProfileForm, projectIds: readonly string[]): Promise<string>;
  /** Changes a profile at its newest revision; answers its form before and after. */
  save(profileId: string, change: ProfileChange, name?: string): Promise<{ before: ProfileForm; after: ProfileForm }>;
  remove(profileId: string): Promise<void>;
  makeDefault(profileId: string): Promise<void>;
  /** Gives a project a profile, or (null) lets it follow the team's default. */
  use(projectId: string, profileId: string | null): Promise<void>;
  /** Renames a role, or (`to` null) deletes it; answers how many automations changed and the projects whose automations
   * still name it. */
  changeRole(profileId: string, role: string, to: string | null): Promise<{ automations: number; missed: readonly string[] }>;
  /** `then`: where the model goes on once its provider has run out. */
  setAssistant(profileId: string | null, model: string | null, then?: readonly string[]): Promise<void>;
}

export const InferenceContext = createContext<InferenceController | null>(null);
export function useInference(): InferenceController | null { return useContext(InferenceContext); }

type Answer<T> = { status: 'ok'; value: T } | { status: 'error'; error: Error };
interface Draft { id: number; profileId: string; change: ProfileChange }

const formOf = ({ settings, roleNotes, ownModels }: TeamProfile): ProfileForm => ({ settings, roleNotes, ownModels });
/** `team` with the changes on their way made in it. */
function drafted(team: TeamInference, drafts: readonly Draft[]): TeamInference {
  if (!drafts.length) return team;
  return { ...team, profiles: team.profiles.map((profile) => ({ ...profile, ...drafts.filter(({ profileId }) => profileId === profile.id).reduce((form, { change }) => change(form), formOf(profile)) })) };
}

/** The browser's one copy of the team's inference. */
export function InferenceProvider({ children }: { children: ReactNode }) {
  const query = useAccountInference();
  const ai = useAiServices();
  const [committed, setCommitted] = useState<TeamInference | null>(null);
  const [drafts, setDrafts] = useState<readonly Draft[]>([]);
  const currentQuery = useRef(query);
  currentQuery.current = query;
  useEffect(() => {
    const refresh = () => { void currentQuery.current.refetch(); };
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    window.addEventListener('gitspace:account-directory-changed', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
      window.removeEventListener('gitspace:account-directory-changed', refresh);
    };
  }, []);
  const loaded = query.state === 'success' ? query.value : null;
  const state = query.state === 'failure' ? null : committed && (!loaded || committed.revision > loaded.revision) ? committed : loaded;
  const newest = useRef(state);
  newest.current = state;
  const commit = (team: TeamInference): void => { newest.current = team; setCommitted(team); void currentQuery.current.refetch(); };
  const reread = async (): Promise<void> => {
    const read = await rpcClient.inference.team({});
    if (read.status === 'error') throw read.error;
    commit(read.value);
  };

  const line = useRef<Promise<unknown>>(Promise.resolve());
  /** Runs `operation` once those before it ended. A refused one reads the team again, so the next starts from what is
   * there. */
  const inTurn = <T,>(operation: () => Promise<T>): Promise<T> => {
    const turn = line.current.then(async () => {
      try { return await operation(); }
      catch (cause) { await reread().catch(() => undefined); throw cause; }
    });
    line.current = turn.catch(() => undefined);
    return turn;
  };
  const keep = async <T,>(call: Promise<Answer<T>>): Promise<T> => {
    const answer = await call;
    if (answer.status === 'error') throw answer.error;
    return answer.value;
  };
  const profileNow = (profileId: string): TeamProfile => {
    const profile = newest.current?.profiles.find(({ id }) => id === profileId);
    if (!profile) throw new Error('This profile isn’t there any more. Someone may have deleted it.');
    return profile;
  };
  const nextDraft = useRef(0);
  const value: InferenceController = {
    state: state && drafted(state, drafts),
    ai,
    loading: query.state === 'pending',
    error: query.state === 'failure' ? rpcErrorMessage(query.error, 'Read the inference profiles') : null,
    refresh: async () => { await query.refetch(); },
    create: (name, form, projectIds) => inTurn(async () => {
      const made = await keep(rpcClient.inference.profile.create({ name, form, projectIds: [...projectIds] }));
      commit(made.team);
      return made.profileId;
    }),
    save: (profileId, change, name) => {
      const id = nextDraft.current++;
      setDrafts((now) => [...now, { id, profileId, change }]);
      return inTurn(async () => {
        const attempt = async () => {
          const profile = profileNow(profileId), before = formOf(profile), after = change(before);
          return { before, after, answer: await rpcClient.inference.profile.save({ profileId, expectedRevision: profile.revision, name: name ?? profile.name, form: after }) };
        };
        let made = await attempt();
        // Somebody saved in between: the change is made on what they left.
        if (made.answer.status === 'error' && rpcErrors.settingsConflict.is(made.answer.error)) { await reread(); made = await attempt(); }
        if (made.answer.status === 'error') throw made.answer.error;
        commit(made.answer.value);
        return { before: made.before, after: made.after };
      }).finally(() => setDrafts((now) => now.filter((draft) => draft.id !== id)));
    },
    remove: (profileId) => inTurn(async () => {
      await keep(rpcClient.inference.delete({ profileId, expectedRevision: profileNow(profileId).revision }));
      await reread();
    }),
    makeDefault: (profileId) => inTurn(async () => commit(await keep(rpcClient.inference.profile.default({ profileId })))),
    use: (projectId, profileId) => inTurn(async () => {
      const assignment = newest.current?.assignments.find((entry) => entry.projectId === projectId);
      if (!assignment) throw new Error('This project isn’t there any more.');
      commit(await keep(rpcClient.inference.profile.project({ projectId, profileId, expectedRevision: assignment.revision })));
    }),
    changeRole: (profileId, role, to) => inTurn(async () => {
      const { team, automations, missed } = await keep(rpcClient.inference.role.change({ profileId, expectedRevision: profileNow(profileId).revision, role, to }));
      commit(team);
      return { automations, missed };
    }),
    setAssistant: (profileId, model, then = []) => inTurn(async () => commit(await keep(rpcClient.inference.assistant.set({ profileId, model, ...(then.length ? { then: [...then] } : {}) })))),
  };
  return <InferenceContext.Provider value={value}>{children}</InferenceContext.Provider>;
}
