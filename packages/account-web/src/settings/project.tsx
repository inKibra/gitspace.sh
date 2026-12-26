// A project's own settings, a full page like Settings: it replaces the app sidebar, with "← Back to <project>" and the
// project picker at the top of its own nav, then the project's pages. Every page is one entry of PROJECT_SETTINGS_PAGES,
// addressed as `/settings?project=<id>&page=<id>`; the picker keeps the page and changes the project.
import { Select, SelectContent, SelectItem, SelectTrigger, type IconComponent } from '@gitspace/ui';
import { GitBranch01, Mail01, Stars01, Terminal, Zap } from '@untitledui/icons';
import type { JoinableProject } from '@gitspace/protocol/account-directory';
import type { CloudProjectOperation } from '@gitspace/protocol';
import type { ReactNode } from 'react';
import { ProjectRepositories, SettingRow, type AccountWorkPagesProps } from '../AccountWorkPages.js';
import type { CopyMachine } from '../GitHubAccess.js';
import { EmptyState, PageCanvas, PageHeader, type ProjectLifecycleView } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import { useInference } from '../InferenceContext.js';
import { ProjectInferenceSelector } from '../InferencePage.js';
import { PROJECT_SETTINGS_PAGE_IDS, PROJECT_SETTINGS_PAGE_LABELS, SETTINGS_PAGE_PARAM, type ProjectSettingsPageId } from '../routes.js';
import { FullPage, NavGroup, NavItem } from './frame.js';

/** The pages the app renders from its own data. */
export type ProjectSurfaceId = Exclude<ProjectSettingsPageId, 'repositories' | 'inference'>;

/** A page's nav icon, and the description under its header; null for a page that draws its own header. */
const PROJECT_SETTINGS_PAGES: Readonly<Record<ProjectSettingsPageId, { icon: IconComponent; description: string | null }>> = {
  repositories: { icon: glyph(GitBranch01), description: 'The project\'s repositories: their addresses, base branch and origin, and how GitSpace reaches them.' },
  inference: { icon: glyph(Stars01), description: 'The inference profile every workspace in this project uses. Models, agents and credentials are under Settings › Inference.' },
  contacts: { icon: glyph(Mail01), description: null },
  environment: { icon: glyph(Terminal), description: null },
  automations: { icon: glyph(Zap), description: null },
};

export interface ProjectSettingsPageProps {
  /** The account's projects the picker offers; the page shows `projectId`'s. */
  projects: readonly ProjectLifecycleView[];
  loading: boolean;
  projectId: string;
  page: ProjectSettingsPageId;
  /** Every project's operations (the account directory's), newest first. */
  operations: readonly CloudProjectOperation[];
  /** The account's online machines, which can copy in a repository GitSpace cannot read itself. */
  machines: readonly CopyMachine[];
  onSetBaseBranch?: AccountWorkPagesProps['actions']['onSetProjectBaseBranch'];
  surfaces: Readonly<Record<ProjectSurfaceId, ReactNode>>;
  /** The projects an Admin is not in, by name. Their settings are their Environment page (`surfaces.environment`), whose
   * Instructions Owners and Admins edit in every project; an Admin joins one on People & roles. */
  joinable: readonly JoinableProject[];
  /** The address names no page: a phone shows the menu alone. */
  atMenu: boolean;
  /** Opens `page`, or (null) the menu, of `projectId`'s settings: the nav keeps the project, the picker keeps the page. */
  onOpen(projectId: string, page: ProjectSettingsPageId | null): void;
  /** Back to the project. */
  onBack(): void;
}

/** Project settings: the picker and nav beside the page the URL names. */
export function ProjectSettingsPage({ projects, loading, projectId, page, atMenu, operations, machines, onSetBaseBranch, surfaces, joinable, onOpen, onBack }: ProjectSettingsPageProps) {
  const inference = useInference();
  const choices = projects.filter((candidate) => candidate.lifecycle !== 'deleting');
  const project = choices.find((candidate) => candidate.id === projectId);
  const outside = joinable.find((candidate) => candidate.projectId === projectId);
  const onMenu = () => onOpen(projectId, null);
  if (!project && outside) return <FullPage back="Back to work" onBack={onBack} atMenu={atMenu} onMenu={onMenu} nav={<NavGroup id="project" title={`${outside.name} settings`}>
    <NavItem id="environment" label={PROJECT_SETTINGS_PAGE_LABELS.environment} icon={PROJECT_SETTINGS_PAGES.environment.icon} href={`/settings?project=${encodeURIComponent(outside.projectId)}&${SETTINGS_PAGE_PARAM}=environment`} active onOpen={() => onOpen(outside.projectId, 'environment')} />
  </NavGroup>}>
    <div data-settings-page="environment" className="flex min-h-0 flex-1 flex-col">{surfaces.environment}</div>
  </FullPage>;
  if (!project) return <FullPage back="Back to work" onBack={onBack} atMenu={atMenu} onMenu={onMenu} nav={null}><PageCanvas>
    {loading ? <p className="py-10 text-body text-muted-foreground">Loading projects…</p> : <EmptyState title="Project not found" description="It may have been deleted. Choose another project from the sidebar." />}
  </PageCanvas></FullPage>;
  const entry = PROJECT_SETTINGS_PAGES[page];
  const nav = <>
    <Select value={project.id} onValueChange={(id) => onOpen(id, page)}><SelectTrigger aria-label="Project" />
      <SelectContent>{choices.map((candidate, index) => <SelectItem key={candidate.id} value={candidate.id} index={index}>{candidate.name}</SelectItem>)}</SelectContent>
    </Select>
    <NavGroup id="project" title={`${project.name} settings`}>
      {PROJECT_SETTINGS_PAGE_IDS.map((candidate) => <NavItem key={candidate} id={candidate} label={PROJECT_SETTINGS_PAGE_LABELS[candidate]} icon={PROJECT_SETTINGS_PAGES[candidate].icon}
        href={`/settings?project=${encodeURIComponent(project.id)}&${SETTINGS_PAGE_PARAM}=${candidate}`} active={candidate === page} onOpen={() => onOpen(project.id, candidate)} />)}
    </NavGroup>
  </>;
  const content = page === 'repositories'
    ? <ProjectRepositories key={project.id} project={project} operations={operations.filter((operation) => operation.projectId === project.id)} onSetBaseBranch={onSetBaseBranch} machines={machines} onAttachMachine={() => onOpen(project.id, 'environment')} />
    : page === 'inference'
      ? inference ? <SettingRow label="Inference profile" hint="Running work keeps its admitted profile; new work uses the new assignment." value={<ProjectInferenceSelector key={project.id} projectId={project.id} projectName={project.name} />} /> : <p className="text-caption text-muted-foreground">Inference is unavailable.</p>
      : surfaces[page];
  return <FullPage back={`Back to ${project.name}`} onBack={onBack} atMenu={atMenu} onMenu={onMenu} nav={nav}>
    <div key={`${project.id}:${page}`} data-settings-page={page} className="flex min-h-0 flex-1 flex-col">
      {entry.description === null ? content : <PageCanvas>
        <PageHeader kicker={`${project.name} · Project settings`} title={PROJECT_SETTINGS_PAGE_LABELS[page]} description={entry.description} />
        <div className="flex flex-col gap-8">{content}</div>
      </PageCanvas>}
    </div>
  </FullPage>;
}
