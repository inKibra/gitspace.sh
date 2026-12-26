// The skills Settings › Skills shows: the team's list and the viewer's own, read from the account, and the changes the page
// makes to them. Each change reads the skill as it is at that moment (`latest`), so an Undo pressed later still names the
// current revision.
import { rpcErrors } from '@gitspace/protocol/rpc-contract';
import type { LibrarySkill, SkillListScope } from '@gitspace/protocol/skills-contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { rpcClient } from '../rpc-client.js';
import { valueOf, type Answer } from './page-parts.js';
import { placeOf, switchesOf, type Place } from './on-in.js';
import { refusalOf } from './team-kit.js';

/** Where a project has a skill on; null where it follows the skill's default. */
export function skillPlace(skill: LibrarySkill, projectId: string): Place | null {
  const set = skill.assignments.find((assignment) => assignment.projectId === projectId);
  return set === undefined ? null : placeOf(set);
}
/** Of `projects`, those a skill is on in, or would be again once it is turned back on. */
export function skillOn(skill: LibrarySkill, projects: readonly { id: string }[]): ReadonlySet<string> {
  return new Set(projects.filter(({ id }) => (skillPlace(skill, id) ?? placeOf(skill.standard)) !== 'off').map(({ id }) => id));
}
/** `skill`'s projects with `projectIds` set to `place`, or, null, following the default again. */
export function placedIn(skill: LibrarySkill, projectIds: readonly string[], place: Place | null): LibrarySkill['assignments'] {
  const others = skill.assignments.filter(({ projectId }) => !projectIds.includes(projectId));
  return place === null ? others : [...others, ...projectIds.map((projectId) => ({ projectId, ...switchesOf(place) }))];
}

export type SkillLists = Readonly<Record<SkillListScope, readonly LibrarySkill[]>>;
/** What a list keeps of a skill beside its text. */
export type SkillReach = Pick<LibrarySkill, 'enabled' | 'standard' | 'assignments' | 'offered'>;
export interface SkillData {
  /** Null while they are first read. */
  lists: SkillLists | null;
  /** Why they could not be read. */
  problem: string | null;
  reload(): Promise<void>;
  /** Whether a change to this skill runs. */
  busy(list: SkillListScope, id: string): boolean;
  /** Changes where a skill of a list is on, or whether it is offered. */
  configure(list: SkillListScope, id: string, change: Partial<SkillReach>, done: string): void;
  /** Turns a team skill on or off in one project, or, null, has the project follow its default. Answers its refusal. */
  assign(id: string, projectId: string, place: Place | null, done: string): Promise<string | null>;
  /** Makes any other change to a skill, then reads the lists again; answers its refusal. `work` is given its revision. */
  change(list: SkillListScope, id: string, operation: string, work: (revision: number) => Promise<unknown>, done: string): Promise<string | null>;
}

/** `said` and `failed`: the page's change line. */
export function useSkills({ said, failed }: { said(text: string, undo?: () => Promise<void>): void; failed(text: string): void }): SkillData {
  const [lists, setLists] = useState<SkillLists | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const running = useRef(new Set<string>());
  const latest = useRef<SkillLists>({ team: [], personal: [] });
  const reading = useRef(0);
  const keep = (next: SkillLists) => { latest.current = next; setLists(next); };
  const reload = useCallback(async () => {
    const round = ++reading.current;
    try {
      const [team, personal] = await Promise.all([valueOf(rpcClient.skills.library({ scope: 'team' })), valueOf(rpcClient.skills.library({ scope: 'personal' }))]);
      if (round !== reading.current) return;
      keep({ team, personal });
      setProblem(null);
    } catch (error) { if (round === reading.current) setProblem(refusalOf(error, 'Read skills')); }
  }, []);
  useEffect(() => { void reload(); }, [reload]);

  const now = (list: SkillListScope, id: string): LibrarySkill => {
    const found = latest.current[list].find((skill) => skill.id === id);
    if (!found) throw new Error('This skill was deleted.');
    return found;
  };
  /** The skill a change answers takes its place in the list; one refused because it changed meanwhile reads both again. */
  const save = async (list: SkillListScope, request: Promise<Answer<LibrarySkill>>) => {
    try {
      const next = await valueOf(request);
      keep({ ...latest.current, [list]: latest.current[list].map((skill) => skill.id === next.id ? next : skill) });
    } catch (error) {
      if (!rpcErrors.skillConflict.is(error)) throw error;
      await reload();
      throw new Error('Someone changed it meanwhile. This page now shows how it is. Try again.');
    }
  };
  const run = async (list: SkillListScope, id: string, operation: string, work: () => Promise<unknown>, done: string, undo?: () => Promise<void>): Promise<string | null> => {
    const key = `${list}:${id}`;
    if (running.current.has(key)) return 'Something else is still running on it. Try again when that is done.';
    running.current.add(key);
    setPending(new Set(running.current));
    try {
      await work();
      said(done, undo);
      return null;
    } catch (error) {
      const refusal = refusalOf(error, operation);
      failed(refusal);
      return refusal;
    } finally {
      running.current.delete(key);
      setPending(new Set(running.current));
    }
  };
  const writeReach = async (list: SkillListScope, id: string, change: Partial<SkillReach>) => {
    const { enabled, standard, assignments, offered, revision } = now(list, id);
    await save(list, rpcClient.skills.configure({ scope: list, id, expectedRevision: revision, enabled, standard, assignments, offered, ...change }));
  };
  const writePlace = (id: string, projectId: string, place: Place | null) =>
    save('team', rpcClient.skills.assign({ projectId, id, expectedRevision: now('team', id).revision, place: place === null ? null : switchesOf(place) }));

  return {
    lists, problem, reload, busy: (list, id) => pending.has(`${list}:${id}`),
    configure(list, id, change, done) {
      const { enabled, standard, assignments, offered } = now(list, id);
      void run(list, id, `Change ${id}`, () => writeReach(list, id, change), done, () => writeReach(list, id, { enabled, standard, assignments, offered }));
    },
    assign(id, projectId, place, done) {
      const before = skillPlace(now('team', id), projectId);
      return run('team', id, `Turn ${id} on or off`, () => writePlace(id, projectId, place), done, () => writePlace(id, projectId, before));
    },
    change: (list, id, operation, work, done) => run(list, id, operation, async () => { await work(now(list, id).revision); await reload(); }, done),
  };
}
