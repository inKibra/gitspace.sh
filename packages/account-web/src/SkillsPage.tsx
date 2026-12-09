import type { SkillListScope, SkillScope, SkillView } from '@gitspace/protocol/skills-contract';
import {
  Badge,
  Button,
  Card,
  CardDescription,
  CardFooter,
  CardGroup,
  CardHeader,
  CardMedia,
  CardTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  InputField,
  InputGroup,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  Switch,
  TabsSubtlePanel,
} from '@gitspace/ui';
import { BookOpen01, SearchMd, Stars01 } from '@untitledui/icons';
import { useEffect, useMemo, useRef, useState } from 'react';
import { glyph } from './glyph.js';
import { EmptyState, PageCanvas, PageHeader } from './GitSpaceShell.js';
import { ProjectAssignmentMatrix } from './ProjectAssignmentMatrix.js';
import { rpcErrorMessage } from './rpc-error-message.js';
import { useToasts } from './toasts.js';
import { ScopeBadge, ScopeTabs, useSettingsScope } from './settings/scope.js';

export interface SkillsPageProps {
  /** The header's kicker: the team's name, whose Settings group holds the page. */
  kicker: string;
  projects: readonly { id: string; name: string }[];
  /** The team's skill list and the viewer's own. */
  skills: Readonly<Record<SkillListScope, readonly SkillView[]>>;
  /** Why the viewer can't change the team's skills (`account.connections`), or null when they can. */
  teamRefusal: string | null;
  loading?: boolean;
  error?: string | null;
  update(list: SkillListScope, skill: SkillView, changes: { enabled: boolean; scope: SkillScope; exceptions: string[]; assignments: SkillView['assignments'] }): Promise<SkillView>;
}

const SCOPE_LABEL: Record<SkillScope, string> = { project: 'Project agent', workspaces: 'Workspace agents', all: 'All agents' };
const SearchGlyph = glyph(SearchMd);
const SkillGlyph = glyph(Stars01);

export function SkillsPage(props: SkillsPageProps) {
  const [query, setQuery] = useState('');
  // Team | Yours, as on Machines: Owners and Admins open on the team's skills, everyone else on their own.
  const { scope, choose } = useSettingsScope(props.teamRefusal === null);
  const whose: SkillListScope = scope === 'Yours' ? 'personal' : 'team';
  const [lists, setLists] = useState<Record<SkillListScope, SkillView[]>>({ team: [...props.skills.team], personal: [...props.skills.personal] });
  useEffect(() => setLists({ team: [...props.skills.team], personal: [...props.skills.personal] }), [props.skills]);
  const records = lists[whose];
  const editable = whose === 'personal' || props.teamRefusal === null;
  const savingRef = useRef(false);
  const [saving, setSaving] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const visible = useMemo(() => records.filter((skill) => `${skill.name} ${skill.description}`.toLowerCase().includes(query.trim().toLowerCase())), [query, records]);
  const expandedSkill = expanded === null ? null : records.find((skill) => skill.id === expanded) ?? null;
  const save = async (skill: SkillView, changes: Partial<Pick<SkillView, 'enabled' | 'scope' | 'exceptions' | 'assignments'>>): Promise<void> => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(skill.id);
    setActionError(null);
    try {
      const updated = await props.update(whose, skill, { enabled: changes.enabled ?? skill.enabled, scope: changes.scope ?? skill.scope, exceptions: changes.exceptions ?? skill.exceptions, assignments: changes.assignments ?? skill.assignments });
      setLists((current) => ({ ...current, [whose]: current[whose].map((candidate) => candidate.id === updated.id ? updated : candidate) }));
    } catch (error) {
      setActionError(rpcErrorMessage(error, 'Update skill'));
    } finally {
      savingRef.current = false;
      setSaving(null);
    }
  };
  const error = actionError ?? props.error;
  // The open dialog shows the same error inline.
  useToasts([error && expandedSkill === null ? { key: `skills:${error}`, tone: 'error', message: error, onDismiss: () => setActionError(null) } : null]);
  return <PageCanvas>
    <PageHeader
      kicker={props.kicker}
      title="Skills"
      description="The team’s skill library and your own, and which project and workspace agents discover each skill."
    />

    <div className="flex flex-col gap-2 pb-4">
      <ScopeTabs scope={scope} idPrefix="skill-scope" onChoose={(next) => { choose(next); setExpanded(null); }} />
      <p data-skills-owner={whose} className="text-body text-muted-foreground">{whose === 'personal'
        ? 'Your own skills: on in turns you start and in workspaces you hold, as well as the team’s. Turn one on here to use it where the team’s is off.'
        : props.teamRefusal === null
          ? 'The team’s skills: on in every workspace where their projects turn them on, for every turn, automations included.'
          : `${props.teamRefusal}: Owners and Admins turn the team’s skills on and off. Under Yours, turn one on for turns you start and workspaces you hold.`}</p>
    </div>

    <div className="flex items-center gap-3 pb-4">
      <InputGroup className="w-full max-w-sm"><InputField index={0} label="Filter skills" labelHidden icon={SearchGlyph} placeholder="Search skills" value={query} onChange={setQuery} /></InputGroup>
      <span className="ml-auto text-caption tabular-nums text-muted-foreground">{visible.length} of {records.length}</span>
    </div>

    <TabsSubtlePanel index={whose === 'personal' ? 1 : 0} selectedIndex={whose === 'personal' ? 1 : 0} idPrefix="skill-scope" className="flex flex-col gap-3">
    {props.loading
      ? <EmptyState title="Loading skills…" />
      : visible.length
        ? <CardGroup orientation="inline" border="outlined" separated>
          {visible.map((skill) => <Card size="compact" key={skill.id}>
            <CardMedia icon={SkillGlyph} />
            <CardHeader>
              <CardTitle>{skill.name}</CardTitle>
              <CardDescription>{skill.description}</CardDescription>
              <span className="text-caption tabular-nums text-muted-foreground">revision {skill.revision}{skill.exceptions.length ? ` · ${skill.exceptions.length} project exceptions` : ''}</span>
            </CardHeader>
            <CardFooter className="gap-2">
              <ScopeBadge whose={whose === 'team' ? 'team' : 'yours'} />
              <Badge variant="dot" color="gray">{skill.source === 'gitspace' ? 'GitSpace' : 'User'}</Badge>
              <Badge color={skill.assignments.length ? 'blue' : 'gray'}>{SCOPE_LABEL[skill.scope]}{skill.assignments.length ? ` · ${skill.assignments.length} custom` : ''}</Badge>
              <Button variant="ghost" onClick={() => setExpanded(skill.id)}>{editable ? 'Manage access' : 'View access'}</Button>
              {editable ? <Switch checked={skill.enabled} label={skill.enabled ? 'Enabled' : 'Disabled'} disabled={saving !== null} onToggle={() => void save(skill, { enabled: !skill.enabled })} /> : <Badge color={skill.enabled ? 'green' : 'gray'}>{skill.enabled ? 'On' : 'Off'}</Badge>}
            </CardFooter>
          </Card>)}
        </CardGroup>
        : <EmptyState icon={<BookOpen01 width={22} height={22} strokeWidth={1.5} />} title="No matching skills" description="Change the filter to see the installed catalog." />}
    </TabsSubtlePanel>

    <p className="mt-6 text-caption text-muted-foreground">Assignments control discovery, not authorization. Tools and project secrets keep their own capability checks.</p>

    <Dialog open={expandedSkill !== null} onOpenChange={(open) => { if (!open) setExpanded(null); }}>
      {expandedSkill ? <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>{expandedSkill.name}</DialogTitle>
          <DialogDescription>Default scope: {SCOPE_LABEL[expandedSkill.scope]}. Override which agents in each project discover this skill.</DialogDescription>
        </DialogHeader>
        {editable ? <Select value={expandedSkill.scope} disabled={saving !== null} onValueChange={(scope) => void save(expandedSkill, { scope: scope as SkillScope })}><SelectTrigger aria-label="Default skill scope" /><SelectContent>{(['project', 'workspaces', 'all'] as const).map((scope, index) => <SelectItem key={scope} value={scope} index={index}>{SCOPE_LABEL[scope]}</SelectItem>)}</SelectContent></Select> : null}
        {!expandedSkill.enabled ? <p className="text-caption text-muted-foreground">{whose === 'team' ? 'Disabled team-wide.' : 'Off in your own skills, where the team’s still applies.'} Assignments are preserved and take effect when this skill is enabled.</p> : null}
        <ProjectAssignmentMatrix
          projects={props.projects}
          assignments={[...expandedSkill.assignments.filter((assignment) => !expandedSkill.exceptions.includes(assignment.projectId)), ...expandedSkill.exceptions.map((projectId) => ({ projectId, projectSpaceEnabled: false, workspacesEnabled: false }))]}
          defaultProjectSpaceEnabled={expandedSkill.scope === 'project' || expandedSkill.scope === 'all'}
          defaultWorkspacesEnabled={expandedSkill.scope === 'workspaces' || expandedSkill.scope === 'all'}
          disabled={saving !== null}
          onReset={editable ? (projectId) => void save(expandedSkill, { assignments: expandedSkill.assignments.filter((assignment) => assignment.projectId !== projectId), exceptions: expandedSkill.exceptions.filter((id) => id !== projectId) }) : undefined}
          onChange={editable ? (assignment) => void save(expandedSkill, { assignments: [...expandedSkill.assignments.filter((candidate) => candidate.projectId !== assignment.projectId), assignment], exceptions: expandedSkill.exceptions.filter((id) => id !== assignment.projectId) }) : undefined}
        />
        {!props.projects.length ? <p className="text-caption text-muted-foreground">Create a project to override inherited defaults. The team’s library is available without one.</p> : null}
        {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
        <DialogFooter><Button variant="secondary" onClick={() => setExpanded(null)}>Done</Button></DialogFooter>
      </DialogContent> : null}
    </Dialog>
  </PageCanvas>;
}
