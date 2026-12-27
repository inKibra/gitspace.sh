// What the square's cards say. Which setup steps there are, and which are done, the server says (`settings.square`); the
// news and the tips are the page's own.
import type { IconComponent } from '@gitspace/ui';
import type { SquareStep, SquareStepView, SquareView } from '@gitspace/protocol/square';
import { BookOpen01, CheckDone01, Dataflow03, GitBranch01, Lightbulb02, Lock01, LogIn04, MessageChatCircle, MessageTextSquare01, Monitor01, Plus, PuzzlePiece01, Server01, Stars02, UserPlus01 } from '@untitledui/icons';
import type { ReactNode } from 'react';
import { glyph } from '../glyph.js';
import type { SettingsPageId } from '../routes.js';
import type { News } from './news.js';

/** Where a card's button leads: a page of Settings (`does`: what to open there), the list of what waits, or a new
 * workspace. */
export type CardAction = { label: string; to: { kind: 'settings'; page: SettingsPageId; part?: string; does?: string } | { kind: 'waits' } | { kind: 'create' } | { kind: 'link'; url: string } };
/** `kind`: `mcp` shows the address to copy. `tick`: a step of the team's own, which its person ticks (`id` as the team has
 * it). `done`: what is connected, once the step is done. */
export interface Card { id: string; kind: 'step' | 'mcp' | 'news' | 'tip'; icon: IconComponent; title: string; text: ReactNode; actions: readonly CardAction[]; done: string | null; lines: readonly string[]; tick?: string }

const settings = (label: string, page: SettingsPageId, more: { part?: string; does?: string } = {}): CardAction => ({ label, to: { kind: 'settings', page, ...more } });
/** "Darktop, MacBook and 2 more". */
export function named(names: readonly string[]): string {
  const shown = names.length > 3 ? names.slice(0, 2) : names, more = names.length - shown.length;
  return more ? `${shown.join(', ')} and ${more} more` : shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}` : shown[0] ?? '';
}

type Words = Pick<Card, 'icon' | 'title' | 'text' | 'actions'>;
/** `staff`: an Owner or Admin, who connects models for the team. */
function wordsOf({ id, about, done }: SquareStepView, staff: boolean): Words {
  switch (id satisfies SquareStep) {
    case 'answer': return { icon: glyph(MessageTextSquare01), title: 'Answer your first question', text: 'An agent waits for a decision. Pick an answer, and it goes on.', actions: [{ label: 'Show me', to: { kind: 'waits' } }] };
    case 'start': return { icon: glyph(Plus), title: 'Start your own workspace', text: 'Say what you’d like done. An agent starts, and asks when it needs you.', actions: [{ label: 'New workspace', to: { kind: 'create' } }] };
    case 'inference': return {
      icon: glyph(LogIn04), title: 'Log in to Claude or ChatGPT', text: 'Agents think with your subscription. Until one is connected, they can’t start.',
      actions: staff ? [settings('Connect', 'inference')] : [settings('Claude', 'my-inference', { does: 'connect:claude-subscription' }), settings('ChatGPT', 'my-inference', { does: 'connect:chatgpt-subscription' }), settings('API key', 'my-inference')],
    };
    case 'team-github': return { icon: glyph(GitBranch01), title: 'Connect GitHub', text: 'So agents can read your repositories, push, and open pull requests.', actions: [settings('Connect', 'github')] };
    case 'github': return { icon: glyph(GitBranch01), title: 'Connect your own GitHub', text: 'Then your agents push as you, and your commits count as yours.', actions: [settings('Connect', 'profile', { part: 'github' })] };
    case 'machine': return { icon: glyph(Server01), title: 'Add a computer', text: 'Agents run commands and show you your app on it. Yours, or a cloud one.', actions: [settings('Add one', 'machines')] };
    case 'mcp': return { icon: glyph(Dataflow03), title: 'Set up MCP', text: 'Start and steer your workspaces from the app you use already.', actions: [] };
    case 'plugin': return { icon: glyph(PuzzlePiece01), title: 'Give agents your apps', text: 'Figma, ClickUp or any MCP server. You sign in once, and agents use it as you.', actions: [settings('Connect an app', 'my-plugins')] };
    case 'secrets': return { icon: glyph(Lock01), title: about.length > 1 ? 'Add your keys' : 'Add your key', text: done ? 'Agents can use them, but never see them.' : `Your projects ask you for ${named(about)}. Agents can use ${about.length > 1 ? 'them' : 'it'}, but never see ${about.length > 1 ? 'them' : 'it'}.`, actions: [settings('Add', 'my-secrets')] };
    case 'chrome': return { icon: glyph(Monitor01), title: 'Let agents use your Chrome', text: 'For pages only you are signed in to. You see what they do, and can take over.', actions: [settings('Connect Chrome', 'my-browsers')] };
    case 'skill': return { icon: glyph(BookOpen01), title: 'Tell agents how you work', text: 'A short note they read each time. For example, how your commit messages should look.', actions: [settings('Write it', 'my-skills')] };
    case 'slack': return { icon: glyph(MessageChatCircle), title: 'Ask from Slack', text: 'Mention @GitSpace to ask how something is going. Its first answer offers a link that connects you.', actions: [] };
    case 'team-slack': return { icon: glyph(MessageChatCircle), title: 'Connect Slack', text: 'Mention @GitSpace there to ask how something is going, or to start work.', actions: [settings('Connect', 'team-slack')] };
    case 'invite': return { icon: glyph(UserPlus01), title: 'Invite someone', text: 'They answer agents, review, and start their own workspaces.', actions: [settings('Invite', 'people')] };
  }
}

const Key = ({ children }: { children: ReactNode }) => <kbd className="rounded-md bg-active px-1.5 py-0.5 text-[12px] font-semibold text-foreground">{children}</kbd>;
const Strong = ({ children }: { children: ReactNode }) => <b className="font-semibold text-foreground/85">{children}</b>;
/** `keys`: only where there is a keyboard. `acts`: only for who may message agents. */
export const TIPS: ReadonlyArray<{ id: string; title: string; text(mac: boolean): ReactNode; keys?: true; acts?: true }> = [
  { id: 'search', keys: true, title: 'Find any workspace', text: (mac) => <>Press <Key>{mac ? '⌘ K' : 'Ctrl K'}</Key> and type a few letters of its name. Or ask GitSpace a question.</> },
  { id: 'comment', acts: true, title: 'Point instead of explaining', text: () => <>Select words in an agent’s message and choose <Strong>Comment</Strong>. It goes along with your next message.</> },
  { id: 'steer', acts: true, title: 'Say it right now', text: () => <>Your message waits until the agent is done. Choose <Strong>Steer</Strong> on it, and the agent reads it at once.</> },
  { id: 'ghost', title: 'Ask without interrupting', text: () => <><Strong>Ask a ghost</Strong> answers questions about a workspace while its agent keeps working.</> },
  { id: 'board', keys: true, title: 'Jump to the Board', text: () => <>Press <Key>B</Key>. Press it again, and you’re back.</> },
  { id: 'star', title: 'Keep it on top', text: () => 'The star beside its name keeps a workspace at the top of the sidebar.' },
];

/** The cards of `view`, in order: the steps, what's new, the tips. `news`: what is new to them. */
export function deckOf(view: SquareView, news: readonly News[], { staff, acts, keyboard, mac }: { staff: boolean; acts: boolean; keyboard: boolean; mac: boolean }): Card[] {
  const step = (value: SquareStepView): Card => ({ id: value.id, kind: value.id === 'mcp' && !value.done ? 'mcp' : 'step', ...wordsOf(value, staff), done: value.done ? named(value.about) || 'Done' : null, lines: [] });
  const first = view.steps.filter(({ id }) => id === 'answer' || id === 'start');
  return [
    ...first.map(step),
    ...view.own.map(({ entry, done }): Card => ({
      id: `own:${entry.id}`, kind: 'step', icon: glyph(CheckDone01), title: entry.title, text: entry.text || `${entry.by.name} asks you to do this.`, tick: entry.id,
      actions: entry.link === null ? [] : [{ label: 'Open it', to: { kind: 'link', url: entry.link } }], done: done ? 'Done' : null, lines: [],
    })),
    ...view.steps.filter((value) => !first.includes(value)).map(step),
    ...(news.length ? [{ id: 'news', kind: 'news', icon: glyph(Stars02), title: 'What’s new', text: null, actions: [], done: null, lines: news.map(({ text }) => text) } satisfies Card] : []),
    ...view.tips.map((entry): Card => ({ id: `tip:${entry.id}`, kind: 'tip', icon: glyph(Lightbulb02), title: entry.title, text: entry.text, actions: [], done: null, lines: [] })),
    ...TIPS.filter((tip) => !view.tipsOff.includes(tip.id) && (keyboard || !tip.keys) && (acts || !tip.acts)).map((tip): Card => ({ id: `tip:${tip.id}`, kind: 'tip', icon: glyph(Lightbulb02), title: tip.title, text: tip.text(mac), actions: [], done: null, lines: [] })),
  ];
}
/** The card the square opens at: what's new, else the first step not done, else the first tip. */
export function firstCard(deck: readonly Card[]): string | null {
  return (deck.find(({ kind }) => kind === 'news') ?? deck.find(({ kind, done }) => (kind === 'step' || kind === 'mcp') && done === null) ?? deck.find(({ kind }) => kind === 'tip') ?? deck[0])?.id ?? null;
}
