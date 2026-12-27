// Cmd+K / Ctrl+K: finds workspaces, projects, branches and pull requests at once from what the browser holds, and is the
// one place to talk to GitSpace: Tab turns the same field to the person's own chat (`CommandChat.tsx`) and back. Search
// also lists workspaces found by what their work was about (`workspace.search`), archived ones too, and what was said in
// that chat, below everything else.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Clock, CornerDownLeft, Folder, MessageChatSquare, SearchMd, Star01, Stars02, XClose } from '@untitledui/icons';
import { CHAT_QUESTION_MAX, type ChatEntry, type ChatHit, type ChatPlace } from '@gitspace/protocol/assistant-chat';
import type { WorkspaceFound, WorkspaceFoundIn } from '@gitspace/protocol/workspace-search';
import type { SidebarProject, SidebarWorkspace } from './AppSidebar.js';
import { shortTime } from './chat/time.js';
import { chatClient, useCommandChat, type ChatClient } from './command-chat.js';
import { CommandChat, entryRow, SureDelete } from './CommandChat.js';
import type { AppView, SettingsPageId } from './routes.js';
import { usePersonalStars } from './personal-stars.js';

export interface CommandKModalProps {
  open: boolean;
  onClose: () => void;
  projects: readonly SidebarProject[];
  currentProjectId?: string | null;
  currentWorkspaceId?: string | null;
  onSelectProject: (projectId: string) => void;
  onSelectWorkspace: (projectId: string, workspaceId: string) => void;
  onNavigateView?: (view: AppView) => void;
  onOpenSettings?: (page?: SettingsPageId) => void;
  /** Optional custom placeholder when opened from the tab strip's + button. */
  placeholder?: string;
  /** Starts a workspace in a project from an exchange of the chat; without it no answer offers one. */
  onStartWorkspace?: (projectId: string, entry: ChatEntry) => void;
  /** The person's chat; tests and the mock page bring their own. */
  client?: ChatClient;
}

type SearchResult =
  | { kind: 'workspace'; id: string; projectId: string; projectName: string; workspace: SidebarWorkspace; prs: number[]; score: number }
  | { kind: 'project'; id: string; projectId: string; projectName: string; workspaceCount: number; score: number }
  | { kind: 'view'; id: string; label: string; view: AppView | 'settings'; score: number }
  | { kind: 'found'; id: string; workspace: WorkspaceFound; score: number }
  | { kind: 'said'; id: string; hit: ChatHit; score: number }
  | { kind: 'ask'; id: string; question: string; score: number };

const PHASE_BADGE: Record<string, string> = {
  plan: 'Plan',
  code: 'Work',
  review: 'Review',
  ship: 'Ship',
};

const QUICK_VIEWS: ReadonlyArray<{ id: string; label: string; keywords: string; view: AppView | 'settings' }> = [
  { id: 'view:inbox', label: 'Inbox', keywords: 'inbox questions reviews approvals waiting', view: 'inbox' },
  { id: 'view:board', label: 'Board', keywords: 'board overview kanban', view: 'board' },
  { id: 'view:automations', label: 'Automations', keywords: 'automations github webhooks triggers', view: 'automations' },
  { id: 'view:machines', label: 'Machines', keywords: 'machines ec2 cloud sandbox', view: 'machines' },
  { id: 'view:settings', label: 'Settings', keywords: 'settings profile slack team inference', view: 'settings' },
];

/** Simple token-based relevance score: 0 means no match; higher is better. */
export function matchScore(query: string, fields: readonly string[]): number {
  const q = query.trim().toLowerCase();
  if (q === '') return 1;
  const tokens = q.split(/\s+/u).filter(Boolean);
  const joined = fields.join(' ').toLowerCase();
  let score = 0;
  for (const token of tokens) {
    if (!joined.includes(token)) return 0;
    const primary = (fields[0] ?? '').toLowerCase();
    if (primary === token) score += 20;
    else if (primary.startsWith(token)) score += 12;
    else if (primary.includes(token)) score += 8;
    else score += 4;
  }
  return score;
}

const MODES = [{ which: 'search', label: 'Search' }, { which: 'chat', label: 'Chat' }] as const;
/** Letters typed before GitSpace searches too (a number at once), how long after the last one, and how many exchanges of
 * the chat and workspaces of its own are listed. */
const SEARCH_MIN = 3;
const SEARCH_DELAY_MS = 200;
const CHAT_HITS_SHOWN = 5;
const WORKSPACES_SHOWN = 5;
/** Where a workspace was found, before the words. */
const FOUND_IN: Record<WorkspaceFoundIn, string> = { goal: 'Goal', message: 'First message', guide: 'Review Guide', pullRequest: 'Pull request', issue: 'Issue', file: 'File' };

export function CommandKModal({
  open,
  onClose,
  projects,
  currentProjectId = null,
  currentWorkspaceId = null,
  onSelectProject,
  onSelectWorkspace,
  onNavigateView,
  onOpenSettings,
  placeholder,
  onStartWorkspace,
  client = chatClient,
}: CommandKModalProps) {
  const { isStarred } = usePersonalStars();
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [mode, setMode] = useState<'search' | 'chat'>('search');
  const [hits, setHits] = useState<{ query: string; found: readonly ChatHit[] }>({ query: '', found: [] });
  const [context, setContext] = useState<{ query: string; found: readonly WorkspaceFound[] }>({ query: '', found: [] });
  const [found, setFound] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  const chat = useCommandChat(client);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const selectedRef = useRef<HTMLButtonElement>(null);
  const place = useMemo<ChatPlace | null>(() => currentProjectId === null ? null : { projectId: currentProjectId, workspaceId: currentWorkspaceId === currentProjectId ? null : currentWorkspaceId }, [currentProjectId, currentWorkspaceId]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setSelectedIndex(0);
    setMode('search');
    setClearing(false);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [open]);

  const results = useMemo<SearchResult[]>(() => {
    const trimmed = query.trim();
    const out: SearchResult[] = [];
    const activeProjects = projects.filter((p) => p.lifecycle !== 'archived' && p.lifecycle !== 'deleting');

    for (const project of activeProjects) {
      const prsByWorkspace = project.graph?.pullRequests ?? {};
      for (const workspace of project.workspaces) {
        if (workspace.closedAt !== null) continue;
        const prs = (prsByWorkspace[workspace.id] ?? []).map((pr) => pr.number);
        const prTokens = prs.map((n) => `#${n} pr ${n}`).join(' ');
        const score = matchScore(trimmed, [workspace.name, workspace.branch, project.name, workspace.phase ?? '', prTokens, workspace.id]);
        if (score === 0) continue;
        const boost = (isStarred(workspace.id) ? 6 : 0) + (workspace.id === currentWorkspaceId ? 2 : 0) + (project.id === currentProjectId ? 1 : 0);
        out.push({ kind: 'workspace', id: `ws:${workspace.id}`, projectId: project.id, projectName: project.name, workspace, prs, score: score + boost });
      }
      const pScore = matchScore(trimmed, [project.name, project.id, 'project']);
      if (pScore > 0) {
        out.push({
          kind: 'project',
          id: `proj:${project.id}`,
          projectId: project.id,
          projectName: project.name,
          workspaceCount: project.workspaces.filter((w) => w.closedAt === null).length,
          score: pScore + (project.id === currentProjectId ? 1 : 0),
        });
      }
    }

    for (const quick of QUICK_VIEWS) {
      const vScore = matchScore(trimmed, [quick.label, quick.keywords]);
      if (vScore > 0 && (trimmed !== '' || quick.view === 'board')) {
        out.push({ kind: 'view', id: quick.id, label: quick.label, view: quick.view, score: vScore });
      }
    }

    out.sort((a, b) => b.score - a.score);
    const limited = out.slice(0, trimmed === '' ? 12 : 14);
    if (trimmed !== '') {
      // Put "Ask GitSpace" first when it reads like a question or nothing matched; otherwise at the bottom of matches.
      const looksLikeQuestion = trimmed.endsWith('?') || /^(what|why|how|who|when|where|which|did|does|do|is|are|can|should|show|find|list|check|summarize)\b/iu.test(trimmed);
      const askItem: SearchResult = { kind: 'ask', id: 'ask:query', question: trimmed, score: 0 };
      const said = hits.query === trimmed ? hits.found.map((hit): SearchResult => ({ kind: 'said', id: `said:${hit.id}`, hit, score: 0 })) : [];
      const listed = new Set(limited.flatMap((item) => item.kind === 'workspace' ? [item.workspace.id] : []));
      const more = context.query === trimmed ? context.found.filter(({ workspaceId }) => !listed.has(workspaceId)) : [];
      const about = more.slice(0, WORKSPACES_SHOWN).map((workspace): SearchResult => ({ kind: 'found', id: `found:${workspace.workspaceId}`, workspace, score: 0 }));
      // The workspace of the very pull request or issue typed is what was looked for, when the browser held none.
      if (more[0]?.exact && listed.size === 0) return [...about, ...limited, askItem, ...said];
      if (limited.length === 0 || looksLikeQuestion) return [askItem, ...limited, ...about, ...said];
      return [...limited, askItem, ...about, ...said];
    }
    return limited;
  }, [projects, query, currentProjectId, currentWorkspaceId, isStarred, hits, context]);

  useEffect(() => {
    setSelectedIndex((idx) => (results.length === 0 ? 0 : Math.min(idx, results.length - 1)));
  }, [results.length]);
  useEffect(() => { selectedRef.current?.scrollIntoView({ block: 'nearest' }); }, [selectedIndex]);

  // What GitSpace finds by what the work was about, and what was said in the chat, come below what the browser found by
  // itself, a moment later.
  useEffect(() => {
    const wanted = query.trim();
    if (!open || mode !== 'search' || (wanted.length < SEARCH_MIN && !/^#?\d+$/u.test(wanted))) return;
    let current = true;
    const timer = setTimeout(() => {
      client.search(wanted).then((said) => { if (current) setHits({ query: wanted, found: said.slice(0, CHAT_HITS_SHOWN) }); }, () => { /* The workspaces are found without it. */ });
      client.find(wanted).then((workspaces) => { if (current) setContext({ query: wanted, found: workspaces }); }, () => { /* What the browser holds is found without it. */ });
    }, SEARCH_DELAY_MS);
    return () => { current = false; clearTimeout(timer); };
  }, [open, mode, query, client]);

  const toField = useCallback(() => { requestAnimationFrame(() => inputRef.current?.focus()); }, []);
  /** Turns to the chat, at its end or at the exchange a search found. */
  const toChat = (at?: string): void => {
    setMode('chat');
    setFound(at ?? null);
    if (at !== undefined) setQuery('');
    void chat.open(at);
  };

  const submitQuestion = async (rawQuestion: string): Promise<void> => {
    const question = rawQuestion.trim();
    if (!question) return;
    setMode('chat');
    setFound(null);
    setQuery('');
    toField();
    // One that was not taken goes back into the field, unless something else is there by now.
    if (!await chat.ask(question, place)) setQuery((now) => now === '' ? question : now);
  };

  const activate = (item: SearchResult): void => {
    if (item.kind === 'workspace') {
      onSelectWorkspace(item.projectId, item.workspace.id);
      onClose();
    } else if (item.kind === 'project') {
      onSelectProject(item.projectId);
      onClose();
    } else if (item.kind === 'view') {
      if (item.view === 'settings') onOpenSettings?.();
      else onNavigateView?.(item.view);
      onClose();
    } else if (item.kind === 'found') {
      onSelectWorkspace(item.workspace.projectId, item.workspace.workspaceId);
      onClose();
    } else if (item.kind === 'said') {
      toChat(item.hit.id);
    } else {
      void submitQuestion(item.question);
    }
  };

  const projectLookup = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);
  const startIn = useMemo(() => onStartWorkspace === undefined ? [] : projects.filter((project) => project.lifecycle === 'active').map(({ id, name }) => ({ id, name })), [projects, onStartWorkspace]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Search or ask GitSpace"
      data-command-k=""
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/45 px-4 pt-[12vh] backdrop-blur-[1px] max-sm:p-0"
      onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
      onKeyDown={(event) => {
        // The focus stays in the dialog: past its last button it is the field's turn, and before the field the last one's.
        if (event.key !== 'Tab' || event.defaultPrevented) return;
        const stops = [...event.currentTarget.querySelectorAll<HTMLElement>('a[href], button:not(:disabled), input')];
        const [first, last] = [stops[0], stops.at(-1)];
        if (document.activeElement === (event.shiftKey ? first : last)) { event.preventDefault(); (event.shiftKey ? last : first)?.focus(); }
      }}
    >
      <div className="flex max-h-[72vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-border bg-surface-1 shadow-2xl max-sm:h-dvh max-sm:max-h-dvh max-sm:rounded-none max-sm:border-0">
        <div className="flex items-center gap-2.5 border-b border-border px-3.5 py-2.5">
          {mode === 'chat' ? <Stars02 className="shrink-0 text-muted-foreground" width={16} height={16} strokeWidth={1.6} /> : <SearchMd className="shrink-0 text-muted-foreground" width={16} height={16} strokeWidth={1.6} />}
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(event) => { setQuery(event.target.value); if (mode === 'search') setSelectedIndex(0); }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                onClose();
                return;
              }
              if (event.key === 'Tab' && !event.shiftKey) {
                event.preventDefault();
                if (mode === 'chat') setMode('search');
                else toChat();
                return;
              }
              if (mode === 'chat') {
                if (event.key === 'Enter' && query.trim() !== '') {
                  event.preventDefault();
                  void submitQuestion(query);
                } else if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  entryRow(listRef.current)?.focus();
                }
                return;
              }
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                setSelectedIndex((idx) => (results.length === 0 ? 0 : (idx + 1) % results.length));
              } else if (event.key === 'ArrowUp') {
                event.preventDefault();
                setSelectedIndex((idx) => (results.length === 0 ? 0 : (idx - 1 + results.length) % results.length));
              } else if (event.key === 'Enter') {
                event.preventDefault();
                if ((event.shiftKey || event.metaKey || event.ctrlKey) && query.trim() !== '') {
                  void submitQuestion(query);
                } else {
                  const chosen = results[selectedIndex];
                  if (chosen) activate(chosen);
                }
              }
            }}
            placeholder={mode === 'chat' ? 'Ask GitSpace…' : (placeholder ?? 'Search workspaces, branches, PRs, or ask GitSpace…')}
            aria-label="Search or ask GitSpace"
            maxLength={CHAT_QUESTION_MAX}
            enterKeyHint={mode === 'chat' ? 'send' : 'go'}
            className="min-w-0 flex-1 bg-transparent text-body text-foreground placeholder:text-muted-foreground focus:outline-none max-sm:text-[16px]"
          />
          <div role="group" aria-label="Search or chat" className="flex shrink-0 rounded-md bg-surface-2 p-0.5">
            {MODES.map(({ which, label }) => <button key={which} type="button" aria-pressed={mode === which} title={mode === which ? undefined : `${label} (Tab)`}
              onClick={() => { if (which === 'chat') toChat(); else setMode('search'); toField(); }}
              className={`rounded px-2 py-0.5 text-caption max-sm:py-1 ${mode === which ? 'bg-active text-foreground' : 'text-muted-foreground hover:text-foreground'}`}>{label}</button>)}
          </div>
          <button
            type="button"
            aria-label="Close search"
            onClick={onClose}
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground"
          >
            <XClose width={14} height={14} strokeWidth={1.6} />
          </button>
        </div>

        {mode === 'search' ? (
          <div className="flex-1 overflow-y-auto p-1.5" role="listbox" aria-label="Search results">
            {results.length === 0 ? (
              <div className="px-3 py-6 text-center text-caption text-muted-foreground">
                No active workspaces yet. Type a question and press Enter to ask GitSpace.
              </div>
            ) : (
              results.map((item, idx) => {
                const active = idx === selectedIndex;
                return (
                  <button
                    key={item.id}
                    ref={active ? selectedRef : undefined}
                    type="button"
                    role="option"
                    aria-selected={active}
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => activate(item)}
                    className={`flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left text-body transition-colors ${active ? 'bg-active text-foreground' : 'text-foreground hover:bg-hover'}`}
                  >
                    {item.kind === 'workspace' ? (
                      <>
                        <div className="flex min-w-0 items-center gap-2.5">
                          <MessageChatSquare className="shrink-0 text-muted-foreground" width={15} height={15} strokeWidth={1.5} />
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              {isStarred(item.workspace.id) ? <Star01 width={12} height={12} strokeWidth={2} className="shrink-0 fill-amber-400 text-amber-500" /> : null}
                              <span className="truncate font-medium">{item.workspace.name}</span>
                              {item.workspace.phase ? (
                                <span className="shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground">
                                  {PHASE_BADGE[item.workspace.phase] ?? item.workspace.phase}
                                </span>
                              ) : null}
                              {item.prs.slice(0, 2).map((pr) => (
                                <span key={pr} className="shrink-0 font-mono text-[11px] text-muted-foreground">#{pr}</span>
                              ))}
                            </div>
                            <div className="truncate text-caption text-muted-foreground">
                              {item.projectName} · <span className="font-mono">{item.workspace.branch}</span>
                            </div>
                          </div>
                        </div>
                        {active ? <CornerDownLeft className="shrink-0 text-muted-foreground" width={13} height={13} /> : null}
                      </>
                    ) : item.kind === 'project' ? (
                      <>
                        <div className="flex min-w-0 items-center gap-2.5">
                          <Folder className="shrink-0 text-muted-foreground" width={15} height={15} strokeWidth={1.5} />
                          <div className="min-w-0">
                            <div className="truncate font-medium">{item.projectName}</div>
                            <div className="text-caption text-muted-foreground">Project · {item.workspaceCount} active</div>
                          </div>
                        </div>
                        {active ? <CornerDownLeft className="shrink-0 text-muted-foreground" width={13} height={13} /> : null}
                      </>
                    ) : item.kind === 'view' ? (
                      <>
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span className="text-caption text-muted-foreground">Go to</span>
                          <span className="font-medium">{item.label}</span>
                        </div>
                        {active ? <CornerDownLeft className="shrink-0 text-muted-foreground" width={13} height={13} /> : null}
                      </>
                    ) : item.kind === 'found' ? (
                      <>
                        <div className="flex min-w-0 items-center gap-2.5">
                          <MessageChatSquare className="shrink-0 text-muted-foreground" width={15} height={15} strokeWidth={1.5} />
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="truncate font-medium">{item.workspace.name}</span>
                              {item.workspace.archived || item.workspace.phase ? (
                                <span className="shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground">
                                  {item.workspace.archived ? 'Archived' : PHASE_BADGE[item.workspace.phase ?? ''] ?? item.workspace.phase}
                                </span>
                              ) : null}
                              {item.workspace.pullRequests.slice(0, 2).map((pr) => <span key={pr} className="shrink-0 font-mono text-[11px] text-muted-foreground">#{pr}</span>)}
                            </div>
                            <div className="truncate text-caption text-muted-foreground">
                              {item.workspace.projectName} · {item.workspace.found[0] ? `${FOUND_IN[item.workspace.found[0].in]}: ${item.workspace.found[0].text}` : <span className="font-mono">{item.workspace.branch}</span>}
                            </div>
                          </div>
                        </div>
                        {active ? <CornerDownLeft className="shrink-0 text-muted-foreground" width={13} height={13} /> : null}
                      </>
                    ) : item.kind === 'said' ? (
                      <div className="flex min-w-0 items-center gap-2.5">
                        <Clock className="shrink-0 text-muted-foreground" width={15} height={15} strokeWidth={1.5} />
                        <div className="min-w-0">
                          <div className="truncate font-medium">{item.hit.question}</div>
                          <div className="truncate text-caption text-muted-foreground">You asked {shortTime(new Date(item.hit.askedAt))}{item.hit.excerpt ? ` · ${item.hit.excerpt}` : ''}</div>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="flex min-w-0 items-center gap-2.5">
                          <Stars02 className="shrink-0 text-muted-foreground" width={15} height={15} strokeWidth={1.6} />
                          <div className="min-w-0">
                            <div className="truncate font-medium">Ask GitSpace: “{item.question}”</div>
                            <div className="text-caption text-muted-foreground">
                              Searches workspaces, PRs, and ghosts{currentProjectId && projectLookup.has(currentProjectId) ? ` · ${projectLookup.get(currentProjectId)}` : ''}
                            </div>
                          </div>
                        </div>
                        <span className="shrink-0 rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground">⇧↵</span>
                      </>
                    )}
                  </button>
                );
              })
            )}
          </div>
        ) : (
          <CommandChat chat={chat} place={place} projects={startIn} found={found} list={listRef}
            onOpenWorkspace={(projectId, workspaceId) => { onSelectWorkspace(projectId, workspaceId); onClose(); }}
            onOpenProject={(projectId) => { onSelectProject(projectId); onClose(); }}
            onStartWorkspace={(projectId, entry) => { onStartWorkspace?.(projectId, entry); onClose(); }}
            onAsk={(question) => { void submitQuestion(question); }} onLeave={onClose} onField={toField} />
        )}

        <div className={`flex min-h-8 items-center justify-between gap-3 border-t border-border px-3.5 py-1.5 text-[11px] text-muted-foreground max-sm:pb-[max(0.375rem,env(safe-area-inset-bottom))] ${mode === 'search' ? 'pointer-coarse:hidden' : ''}`}>
          {clearing && mode === 'chat' ? <div className="min-w-0 flex-1"><SureDelete what="Delete the whole chat for good? What was changed or started from it stays." onKeep={() => { setClearing(false); toField(); }} onDelete={() => { setClearing(false); toField(); void chat.clear(); }} /></div> : <>
            <span className="pointer-coarse:hidden">{mode === 'chat' ? 'Enter ask · ↑ go through it · Tab search · Esc close' : '↑↓ navigate · Enter open · Tab chat · ⇧Enter ask GitSpace'}</span>
            {mode === 'chat' && chat.entries?.length ? <button type="button" onClick={() => setClearing(true)} className="ml-auto shrink-0 rounded-md px-1.5 py-0.5 hover:bg-hover hover:text-foreground">Delete all…</button>
              : <span className="ml-auto font-mono pointer-coarse:hidden">⌘K</span>}
          </>}
        </div>
      </div>
    </div>
  );
}
