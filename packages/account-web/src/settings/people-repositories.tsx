// What People & roles asks an Owner or Admin about the projects' repositories, from a row of Needs you: a repository's name
// that another repository has on GitHub now decides nothing until somebody says which is right.
import { Button } from '@gitspace/ui';
import type { ChangedRepository } from '@gitspace/protocol/people-contract';
import { navigateProductUrl, projectSettingsUrl } from '../routes.js';
import { rpcClient } from '../rpc-client.js';
import type { PeopleScene } from './people-scene.js';
import { ActionDialog, Hint } from './team-kit.js';

/** Says the repository that has the name now is the project's, or goes to choose another. An Admin changes only a project
 * they are in. */
export function SettleRepositoryDialog({ scene, changed: { projectId, project, repository, number }, onClose }: { scene: PeopleScene; changed: ChangedRepository; onClose(): void }) {
  return <ActionDialog id="settle-repository" title={`Is ${repository} still ${project}’s repository?`} label="Use this one" onClose={onClose}
    act={() => scene.run(`repository:${projectId}`, `Use ${repository}`, () => rpcClient.team.repositories.confirm({ projectId, repository, number }), () => { onClose(); return { text: `${project} uses ${repository}.` }; })}>
    <p className="text-body text-foreground">Another repository has this name on GitHub now. Open <a className="underline underline-offset-2" href={`https://github.com/${repository}`} target="_blank" rel="noreferrer">{repository}</a> and check that it is {project}’s code.</p>
    <Hint>If you use it, who can use it on GitHub decides who joins {project}, who joined and can’t use it loses the project, and agents can read and push to it.</Hint>
    {scene.projects.some(({ id }) => id === projectId) ? <div className="flex flex-wrap items-center gap-2"><Hint>If it isn’t, point {project} at the right one.</Hint>
      <Button variant="tertiary" size="compact" onClick={() => navigateProductUrl(projectSettingsUrl(projectId, 'repositories'))}>Choose another…</Button></div> : null}
  </ActionDialog>;
}
