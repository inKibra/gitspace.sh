import { createContext } from 'react';
import type { SiteAnswer } from '@gitspace/protocol/browser-sites';
import type { BrowserSiteLevel } from '@gitspace/protocol-environment';
import { questionState, type QuestionClosedAs, type RuntimeAnswerInput, type RuntimeQuestion } from '@gitspace/protocol-runtime';
import type { RuntimeSessionCommand, RuntimeSessionResult } from '@gitspace/protocol-runtime/session-controls';

/** The project an ask_site card is about, and its answer, which changes the project's and the person's lists of sites. */
export interface SiteAnswers {
  projectId: string;
  projectName: string;
  answer(questionId: string, answer: SiteAnswer, level: BrowserSiteLevel): Promise<void>;
}

/** What a transcript needs to show the question cards agents post (ask and propose_plan cards, ask_takeover,
 * ask_secure_input, ask_site, an `environment` run's lifecycle approval, the requests a person's MCP server makes during a
 * call, and the approvals above the composer): the workspace's questions (each card finds its own and shows its state),
 * the conversation's session commands (an ask's answer, Dismiss, the take-over actions, a secure input's Decline, an MCP
 * request's answer), an approval's or lifecycle approval's answer, and a site's. */
export interface QuestionCards {
  questions: readonly RuntimeQuestion[];
  request(command: RuntimeSessionCommand): Promise<RuntimeSessionResult>;
  /** Answers an approval (`{ approved, note }`) or a lifecycle approval as the person; approving a lifecycle approval
   * needs their lifecycle control. */
  answer(questionId: string, answer: RuntimeAnswerInput['answer']): Promise<void>;
  /** Absent where sites can't be decided: an ask_site call then shows as a plain tool call. */
  sites?: SiteAnswers;
}
/** Absent outside a cloud workspace's transcript: ask_takeover, ask_secure_input and environment calls then show as
 * plain tool calls, a call an MCP server paused shows without its request cards, and ask cards answer through the
 * transcript's `onAnswer`. */
export const QuestionCardsContext = createContext<QuestionCards | null>(null);

/** What a card that closed unanswered says about why, by `questionClosedAs`. */
export const CLOSED_REASON: Readonly<Record<QuestionClosedAs, string>> = {
  dismissed: 'Dismissed',
  stopped: 'Closed: the conversation was stopped or reset',
  expired: 'Expired',
  replied: 'You replied in chat',
  replaced: 'Replaced by a newer question',
  withdrawn: 'Withdrawn by the agent',
};

/** Whether `question` is a plan conversation `conversationId` proposed: its approval that gates no tool. */
export function isPlan(question: RuntimeQuestion, conversationId: string | undefined): boolean {
  return question.conversationId === conversationId && question.kind === 'approval' && question.tool === undefined;
}

/** The proposed plan conversation `conversationId` waits on the person to approve. */
export function waitingPlan(questions: readonly RuntimeQuestion[], conversationId: string): RuntimeQuestion | undefined {
  return questions.find((question) => isPlan(question, conversationId) && questionState(question) === 'open');
}
