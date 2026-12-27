// Global Cmd+K / Ctrl+K command palette: instant fuzzy search across projects, workspaces/sessions, branches and PRs,
// plus inline "Ask GitSpace" Q&A backed by `rpcClient.assistant.ask` (same engine as @GitSpace in Slack).
import { useEffect, useMemo, useRef, useState } from 'react';
import { CornerDownLeft, Folder, MessageChatSquare, SearchMd, Star01, Stars02, XClose } from '@untitledui/icons';
import type { SidebarProject, SidebarWorkspace } from './AppSidebar.js';
import type { AppView, SettingsPageId } from './routes.js';
import { rpcClient } from './rpc-client.js';
import { usePersonalStars } from './personal-stars.js';

export interface AssistantAskFn {
  (input: { question: string; thread?: string | null; projectId?: string | null }): Promise<{
    readonly answer: string;
    readonly thread: string;
    readonly subject: { readonly kind: 'workspace' | 'project'; readonly id: string } | null;
    readonly suggestions: readonly { readonly tool: string; readonly arguments: Record<string, unknown>; readonly why: string; readonly task: { readonly projectId: string; readonly workspaceId: string; readonly requestId: string } | null }[];
  }>;
}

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
  /** Injectable for tests; defaults to `rpcClient.assistant.ask`. */
  askAssistant?: AssistantAskFn;
}

type SearchResult =
  | { kind: 'workspace'; id: string; projectId: string; projectName: string; workspace: SidebarWorkspace; prs: number[]; score: number }
  | { kind: 'project'; id: string; projectId: string; projectName: string; workspaceCount: number; score: number }
  | { kind: 'view'; id: string; label: string; view: AppView | 'settings'; score: number }
  | { kind: 'ask'; id: string; question: string; score: number };

interface AskExchange {
  id: string;
  question: string;
  answer: string | null;
  error: string | null;
  subject: { kind: 'workspace' | 'project'; id: string } | null;
  suggestions: Array<{ tool: string; why: string }>;
}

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

/** Extracts any in-app GitSpace workspace/project links embedded in a Markdown answer. */
function extractAppLinks(text: string): Array<{ label: string; projectId: string; workspaceId: string | null }> {
  const found = new Map<string, { label: string; projectId: string; workspaceId: string | null }>();
  const linkPattern = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gu;
  for (const match of text.matchAll(linkPattern)) {
    const label = match[1]?.trim() ?? '';
    const href = match[2] ?? '';
    try {
      const url = new URL(href);
      const projectId = url.searchParams.get('project');
      const workspaceId = url.searchParams.get('workspace');
      if (projectId) {
        const key = `${projectId}:${workspaceId ?? ''}`;
        if (!found.has(key)) found.set(key, { label: label || workspaceId || projectId, projectId, workspaceId });
      }
    } catch { /* ignore invalid URLs */ }
  }
  return [...found.values()];
}

const defaultAsk: AssistantAskFn = async (input) => {
  const result = await rpcClient.assistant.ask({
    question: input.question,
    ...(input.thread ? { thread: input.thread } : {}),
    ...(input.projectId ? { projectId: input.projectId } : {}),
  });
  if (result.status === 'error') {
    const err = result.error as { message?: string; data?: { message?: string } };
    throw new Error(err.data?.message ?? err.message ?? 'GitSpace assistant could not answer.');
  }
  return result.value;
};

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
  askAssistant = defaultAsk,
}: CommandKModalProps) {
  const { isStarred } = usePersonalStars();
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [mode, setMode] = useState<'search' | 'ask'>('search');
  const [threadId, setThreadId] = useState<string | null>(null);
  const [exchanges, setExchanges] = useState<AskExchange[]>([]);
  const [asking, setAsking] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const askEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setSelectedIndex(0);
    setMode('search');
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [open]);

  useEffect(() => {
    if (mode === 'ask') askEndRef.current?.scrollIntoView({ block: 'end' });
  }, [mode, exchanges, asking]);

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
      if (limited.length === 0 || looksLikeQuestion) return [askItem, ...limited];
      return [...limited, askItem];
    }
    return limited;
  }, [projects, query, currentProjectId, currentWorkspaceId, isStarred]);

  useEffect(() => {
    setSelectedIndex((idx) => (results.length === 0 ? 0 : Math.min(idx, results.length - 1)));
  }, [results.length]);

  const submitQuestion = async (rawQuestion: string): Promise<void> => {
    const question = rawQuestion.trim();
    if (!question || asking) return;
    const exchangeId = `ex-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setMode('ask');
    setQuery('');
    setAsking(true);
    setExchanges((prev) => [...prev, { id: exchangeId, question, answer: null, error: null, subject: null, suggestions: [] }]);
    try {
      const reply = await askAssistant({ question, thread: threadId, projectId: currentProjectId ?? null });
      setThreadId(reply.thread);
      setExchanges((prev) => prev.map((ex) => ex.id === exchangeId ? {
        ...ex,
        answer: reply.answer,
        subject: reply.subject,
        suggestions: reply.suggestions.map((s) => ({ tool: s.tool, why: s.why })),
      } : ex));
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      setExchanges((prev) => prev.map((ex) => ex.id === exchangeId ? { ...ex, error: msg } : ex));
    } finally {
      setAsking(false);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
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
    } else {
      void submitQuestion(item.question);
    }
  };

  const workspaceLookup = useMemo(() => {
    const map = new Map<string, { projectId: string; projectName: string; name: string }>();
    for (const p of projects) {
      for (const w of p.workspaces) map.set(w.id, { projectId: p.id, projectName: p.name, name: w.name });
    }
    return map;
  }, [projects]);

  const projectLookup = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Search or ask GitSpace"
      data-command-k=""
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/45 px-4 pt-[12vh] backdrop-blur-[1px]"
      onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <div className="flex max-h-[72vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-border bg-surface-1 shadow-2xl">
        <div className="flex items-center gap-2.5 border-b border-border px-3.5 py-2.5">
          {mode === 'ask' ? <Stars02 className="shrink-0 text-muted-foreground" width={16} height={16} strokeWidth={1.6} /> : <SearchMd className="shrink-0 text-muted-foreground" width={16} height={16} strokeWidth={1.6} />}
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
              if (mode === 'ask') {
                if (event.key === 'Enter' && query.trim() !== '') {
                  event.preventDefault();
                  void submitQuestion(query);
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
            placeholder={mode === 'ask' ? 'Ask a follow-up question…' : (placeholder ?? 'Search workspaces, branches, PRs, or ask GitSpace…')}
            aria-label="Search or ask GitSpace"
            className="min-w-0 flex-1 bg-transparent text-body text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          {mode === 'ask' ? (
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => { setMode('search'); requestAnimationFrame(() => inputRef.current?.focus()); }}
                className="rounded-md px-2 py-1 text-caption text-muted-foreground hover:bg-hover hover:text-foreground"
              >
                Search
              </button>
              <button
                type="button"
                onClick={() => { setThreadId(null); setExchanges([]); requestAnimationFrame(() => inputRef.current?.focus()); }}
                className="rounded-md px-2 py-1 text-caption text-muted-foreground hover:bg-hover hover:text-foreground"
              >
                New
              </button>
            </div>
          ) : exchanges.length > 0 ? (
            <button
              type="button"
              onClick={() => { setMode('ask'); requestAnimationFrame(() => inputRef.current?.focus()); }}
              className="shrink-0 rounded-md px-2 py-1 text-caption text-muted-foreground hover:bg-hover hover:text-foreground"
            >
              Answer ({exchanges.length})
            </button>
          ) : null}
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
          <div className="flex-1 space-y-3 overflow-y-auto p-3.5">
            {exchanges.map((ex) => {
              const links = ex.answer ? extractAppLinks(ex.answer) : [];
              const subjectWs = ex.subject?.kind === 'workspace' ? workspaceLookup.get(ex.subject.id) : null;
              const subjectProjName = ex.subject?.kind === 'project' ? projectLookup.get(ex.subject.id) : null;
              return (
                <div key={ex.id} className="space-y-2">
                  <div className="text-caption font-medium text-muted-foreground">You: {ex.question}</div>
                  {ex.error ? (
                    <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-body text-red-400">{ex.error}</div>
                  ) : ex.answer === null ? (
                    <div className="rounded-lg bg-surface-2 px-3 py-2 text-body text-muted-foreground">Checking GitSpace…</div>
                  ) : (
                    <div className="space-y-2 rounded-lg bg-surface-2 px-3 py-2.5 text-body text-foreground">
                      <div className="whitespace-pre-wrap break-words leading-relaxed">{ex.answer}</div>
                      {(links.length > 0 || subjectWs || subjectProjName) ? (
                        <div className="flex flex-wrap gap-1.5 pt-1">
                          {subjectWs ? (
                            <button
                              type="button"
                              onClick={() => { onSelectWorkspace(subjectWs.projectId, ex.subject!.id); onClose(); }}
                              className="rounded-md border border-border bg-surface-1 px-2 py-1 text-caption font-medium text-foreground hover:bg-hover"
                            >
                              Open {subjectWs.name}
                            </button>
                          ) : subjectProjName && ex.subject ? (
                            <button
                              type="button"
                              onClick={() => { onSelectProject(ex.subject!.id); onClose(); }}
                              className="rounded-md border border-border bg-surface-1 px-2 py-1 text-caption font-medium text-foreground hover:bg-hover"
                            >
                              Open {subjectProjName}
                            </button>
                          ) : null}
                          {links.map((link) => (
                            <button
                              key={`${link.projectId}:${link.workspaceId ?? ''}`}
                              type="button"
                              onClick={() => {
                                if (link.workspaceId) onSelectWorkspace(link.projectId, link.workspaceId);
                                else onSelectProject(link.projectId);
                                onClose();
                              }}
                              className="rounded-md border border-border bg-surface-1 px-2 py-1 text-caption font-medium text-foreground hover:bg-hover"
                            >
                              {link.label}
                            </button>
                          ))}
                        </div>
                      ) : null}
                      {ex.suggestions.length > 0 ? (
                        <div className="border-t border-border/60 pt-2 text-caption text-muted-foreground">
                          Suggested: {ex.suggestions.map((s) => `${s.tool} — ${s.why}`).join('; ')}
                        </div>
                      ) : null}
                    </div>
                  )}
                </div>
              );
            })}
            <div ref={askEndRef} />
          </div>
        )}

        <div className="flex items-center justify-between border-t border-border px-3.5 py-1.5 text-[11px] text-muted-foreground">
          <span>{mode === 'ask' ? 'Enter to ask follow-up · Esc to close' : '↑↓ navigate · Enter open · ⇧Enter ask GitSpace'}</span>
          <span className="font-mono">⌘K</span>
        </div>
      </div>
    </div>
  );
}
