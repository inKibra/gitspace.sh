// Who reads Needs you, and what every source of its rows shares: their team role, their projects and roles there, and
// the names of people. Each is one call, made once a read however many sources use it.
import type { NeedPage, NeedPart, SettingsNeed } from '@gitspace/protocol/needs-you';
import type { PersonView } from '@gitspace/protocol/rpc-contract';
import type { ProjectAction } from '@gitspace/protocol/teams';
import { accountLiveKey } from '@gitspace/protocol/live-notice';
import { accountObject } from '../account-objects.js';
import { notifyBrowsers } from '../live-notices.js';
import type { ProjectViewer, ViewerProject } from '../project-authority.js';

/** A row as a source gives it: what most rows leave out is null. */
export type NeedRow = Pick<SettingsNeed, 'id' | 'page' | 'title' | 'text' | 'action'> & Partial<SettingsNeed>;

/** One part's rows. It reads the facts and stores nothing, in a number of calls that does not grow with the projects or
 * workspaces of the team. */
export interface NeedsSource { part: NeedPart; read(reader: NeedsReader): Promise<readonly NeedRow[]> }

/** The team's page of a kind of thing, and a person's own. */
const PAGES = {
  inference: ['inference', 'my-inference'], plugins: ['plugins', 'my-plugins'], browsers: ['browsers', 'my-browsers'],
  secrets: ['secrets', 'my-secrets'], scripts: ['approved-scripts', 'my-scripts'], machines: ['machines', 'my-machines'], people: ['people', 'my-people'],
} as const satisfies Readonly<Record<string, readonly [NeedPage, NeedPage]>>;

/** Open pages read Needs you again: something it lists came or went. */
export async function needsYouChanged(env: Env): Promise<void> {
  await notifyBrowsers(env, [{ ...accountLiveKey('needs-you'), version: Date.now() }]);
}
/** What a sentence calls somebody: their first name. */
export const calledBy = (name: string): string => name.split(/[\s@]/u)[0] || name;
const and = new Intl.ListFormat('en-GB', { type: 'conjunction' }), or = new Intl.ListFormat('en-GB', { type: 'disjunction' });
/** "Riverbend Bakery, Storefront and Oven Ops". */
export const joined = (items: readonly string[], word: 'and' | 'or' = 'and'): string => (word === 'and' ? and : or).format(items);

export class NeedsReader {
  private projectsRead: Promise<ReadonlyMap<string, ViewerProject>> | undefined;

  /** `people`: everybody on the team, its bots and those who left, read with the list. */
  constructor(readonly env: Env, readonly userId: string, readonly viewer: ProjectViewer, readonly people: readonly PersonView[]) {}

  /** An Owner or Admin: what is the team's is theirs to fix. */
  get staff(): boolean {
    return this.viewer.accountRole !== 'member';
  }

  /** The projects the reader is in, each with what their role there allows. */
  projects(): Promise<ReadonlyMap<string, ViewerProject>> {
    this.projectsRead ??= accountObject(this.env.USER_PROJECTS, this.userId).viewerProjects(this.viewer).then((projects) => new Map(projects.map((project) => [project.id, project])));
    return this.projectsRead;
  }

  async may(projectId: string, action: ProjectAction): Promise<boolean> {
    return (await this.projects()).get(projectId)?.allowed.includes(action) ?? false;
  }

  nameOf(principalId: string): string {
    const person = this.people.find((entry) => entry.principalId === principalId);
    return person?.displayName ?? person?.email ?? principalId;
  }

  /** Where the reader fixes a thing of `owner`'s (null: the team's or a project's): what is their own, and everything for
   * a Member, who sees no Team page, is on their own page. */
  pageOf(kind: keyof typeof PAGES, owner: string | null = null): NeedPage {
    return PAGES[kind][this.staff && owner !== this.viewer.principalId ? 0 : 1];
  }
}
