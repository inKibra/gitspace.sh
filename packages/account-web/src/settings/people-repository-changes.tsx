// A project's repository by which people who are not on the team could join it with GitHub. An Owner or Admin reads who
// before they change one themselves, and before they accept or decline one that waits: another repository somebody asked for,
// or the project's own that came into an organization that is let in. The project's own settings say that it waits.
import { Button } from '@gitspace/ui';
import { useEffect, useState } from 'react';
import { joinsByRepository, type RepositoryChangePreview, type WaitingRepositoryChange } from '@gitspace/protocol/people-contract';
import { rpcClient } from '../rpc-client.js';
import type { PeopleScene } from './people-scene.js';
import { ActionDialog, Callout, FlowDialog, FlowError, Hint, refusalOf } from './team-kit.js';

const PEOPLE_SHOWN = 5;
/** People GitHub would let join, with their login and the role they would get. */
export function JoiningPeople({ people }: { people: RepositoryChangePreview['people'] }) {
  const [all, setAll] = useState(false);
  const shown = people.length > PEOPLE_SHOWN + 1 && !all ? people.slice(0, PEOPLE_SHOWN) : people;
  return <>
    <ul className="flex flex-col gap-1 text-body">{shown.map((person) => <li key={person.login} className="flex items-baseline justify-between gap-3"><span>{person.name ? `${person.name} ` : ''}<span className="font-mono text-caption text-muted-foreground">{person.login}</span></span><span className="text-caption text-muted-foreground">{person.role}</span></li>)}</ul>
    {shown.length < people.length ? <div><Button variant="ghost" size="compact" onClick={() => setAll(true)}>Show all {people.length}</Button></div> : null}
  </>;
}

/** Who could join `project` with GitHub after the change, as GitHub said when it was asked. */
function WhoCouldJoin({ project, preview: { known, people } }: { project: string; preview: RepositoryChangePreview }) {
  return <>
    {!known ? <Callout warn title={`GitHub didn’t say who could then join ${project}.`}><span>People who aren’t on the team may get it, once GitHub answers again.</span></Callout>
      : !people.length ? <Hint>Nobody who isn’t on the team could join {project} by it.</Hint>
        : <section aria-label="Who could join" className="flex flex-col gap-1.5">
            <h3 className="text-body font-medium text-foreground">Not on the team, and could then join {project} · {people.length}</h3>
            <JoiningPeople people={people} />
          </section>}
    <Hint>Who joined with GitHub and can’t use the new repository loses {project}.</Hint>
  </>;
}

/** Accepting or declining a repository that waits. */
export function DecideRepositoryDialog({ scene, change: { changeId, projectId, project, repository, repositoryUrl, organization, askedBy }, onClose }: { scene: PeopleScene; change: WaitingRepositoryChange; onClose(): void }) {
  const [preview, setPreview] = useState<RepositoryChangePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const busy = scene.busy(`repository:${projectId}`);
  useEffect(() => {
    let live = true;
    void rpcClient.team.repositories.preview({ projectId, repositoryUrl }).then((answer) => {
      if (!live) return;
      if (answer.status === 'ok') setPreview(answer.value); else setError(refusalOf(answer.error, 'Read who could join'));
    });
    return () => { live = false; };
  }, [projectId, repositoryUrl, round]);
  const decide = async (accept: boolean) => {
    setError(null);
    const refusal = await scene.run(`repository:${projectId}`, accept ? 'Accept the change' : 'Decline the change',
      () => rpcClient.team.repositories.decide({ projectId, changeId, accept, number: preview?.number ?? null }),
      () => {
        onClose();
        if (askedBy === null) return { text: accept ? `People who can use ${repository} can join ${project}.` : `Nobody joins ${project} by ${repository}.` };
        return { text: accept ? `${project} uses ${repository} now.` : `${project} keeps its repository.` };
      });
    if (refusal === null) return;
    setError(refusal);
    setRound((now) => now + 1);
  };
  const title = askedBy === null ? `Let people join ${project} by ${repository}?` : `Use ${repository} for ${project}?`;
  const about = askedBy === null
    ? `It is in @${organization} now, whose members can join with GitHub. Until you decide, nobody joins ${project} by it or loses it.`
    : `${askedBy} asks for it. Until you decide, ${project} keeps the repository it has.`;
  return <FlowDialog id="decide-repository" title={title} description={about} onClose={onClose} footer={<>
    <Button variant="ghost" className="mr-auto" disabled={busy} onClick={() => void decide(false)}>{askedBy === null ? 'Don’t let them' : 'Decline'}</Button>
    <Button variant="ghost" onClick={onClose}>Not now</Button>
    <Button variant="primary" loading={busy} disabled={busy || preview === null} onClick={() => void decide(true)}>{askedBy === null ? 'Let them join' : 'Use it'}</Button>
  </>}>
    {preview ? <WhoCouldJoin project={project} preview={preview} /> : error === null ? <p role="status" className="text-caption text-muted-foreground">Reading from GitHub who could then join…</p> : null}
    <Hint>Whoever runs {repository} on GitHub can give it to others later. They can join {project} then too.</Hint>
    {error ? <FlowError>{error}</FlowError> : null}
  </FlowDialog>;
}

/** An Owner or Admin changes a project's repository themselves, after reading who could then join. */
export function ChangeRepositoryDialog({ project, repositoryUrl, preview, act, onClose }: { project: string; repositoryUrl: string; preview: RepositoryChangePreview; act(): Promise<string | null>; onClose(): void }) {
  return <ActionDialog id="change-repository" title={`Change ${project}’s repository?`} description={<span className="font-mono">{repositoryUrl}</span>} label="Use it" act={act} onClose={onClose}>
    <WhoCouldJoin project={project} preview={preview} />
  </ActionDialog>;
}

/** What the project's own settings say about a change that waits, or that was declined, and taking it back. */
export function WaitingRepositoryNote({ change: { changeId, projectId, project, repository, organization, people, askedBy, declinedBy }, deciders, onEnded }: { change: WaitingRepositoryChange; deciders: readonly string[]; onEnded(): void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const end = async () => {
    setBusy(true);
    setError(null);
    const answer = await rpcClient.project.withdrawRepositoryChange({ projectId, changeId });
    setBusy(false);
    if (answer.status === 'ok') onEnded(); else setError(refusalOf(answer.error, declinedBy === null ? 'Withdraw the change' : 'Dismiss this'));
  };
  const waits = askedBy === null
    ? `${repository} is in @${organization} now, whose members can join with GitHub. Nobody joins ${project} by it or loses it until an Owner or Admin${deciders.length ? ` (${deciders.join(', ')})` : ''} decides.`
    : `${repository} waits for an Owner or Admin${deciders.length ? ` (${deciders.join(', ')})` : ''}. ${joinsByRepository(project, { organization, people })} Until then ${project} keeps this repository.`;
  const declined = askedBy === null ? `${declinedBy} decided that nobody joins ${project} with GitHub by ${repository}.` : `${declinedBy} declined ${repository}, so ${project} keeps this repository.`;
  return <span role="note" className="flex flex-wrap items-center gap-x-2 gap-y-1">
    <span>{declinedBy === null ? waits : declined}</span>
    {askedBy === null ? null : <Button variant="ghost" size="compact" loading={busy} disabled={busy} onClick={() => void end()}>{declinedBy === null ? 'Withdraw' : 'Dismiss'}</Button>}
    {error ? <FlowError>{error}</FlowError> : null}
  </span>;
}
