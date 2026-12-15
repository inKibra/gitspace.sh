// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { planQuestions, type AskBlock } from '@gitspace/blocks';
import type { PendingAskAnswer } from '@gitspace/protocol';
import { AskBlockView } from './AskCards.js';

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement('div'); document.body.append(container); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); container.remove(); });

function render(item: AskBlock): void { act(() => root.render(<AskBlockView item={item} />)); }
function row(text: string): Element {
  const found = [...container.querySelectorAll('li')].find((item) => item.textContent?.includes(text));
  if (!found) throw new Error(`No row ${text}`);
  return found;
}

describe('an answered ask', () => {
  it('stays as its card, read only: the options picked are marked, written answers shown, a skipped question says so', () => {
    render({ id: 'ask-1', type: 'ask', toolCallId: 'ask-1', status: 'answered', questions: [
      { id: 'runtime', prompt: 'Choose a runtime', options: [{ id: 'Bun', title: 'Bun' }, { id: 'Node', title: 'Node' }], answer: 'Bun' },
      { id: 'checks', prompt: 'Which checks?', multiple: true, options: [{ id: 'Types', title: 'Types' }], answer: ['Types', 'Browser smoke'] },
      { id: 'anything', prompt: 'Anything else?' },
    ] });
    expect(container.querySelector('section')?.getAttribute('aria-label')).toBe('Questions, answered');
    expect(row('Bun').querySelector('[aria-label="Chosen"]')).not.toBeNull();
    expect(row('Node').querySelector('[aria-label="Chosen"]')).toBeNull();
    expect(row('Types').querySelector('[aria-label="Chosen"]')).not.toBeNull();
    expect(row('Browser smoke').querySelector('[aria-label="Chosen"]')).not.toBeNull();
    expect(row('Skipped')).toBeDefined();
    expect(container.querySelector('textarea, input, button')).toBeNull();
  });

  it('shows a plan its call answered (the decision and the note on its two questions) as the plan\'s message and one line: Approved or Not approved, with the note', () => {
    const questions = planQuestions('## Loyalty stamps\n\nOne stamp per paid order.');
    render({ id: 'plan', type: 'ask', kind: 'plan', toolCallId: 'plan', status: 'answered', questions: questions.map((question) => question.id === 'decision' ? { ...question, answer: 'Approve' } : { ...question, answer: 'Ship the stamp card first.' }) });
    expect(container.querySelector('[data-plan-message] h2')?.textContent).toBe('Loyalty stamps');
    expect(container.querySelector('[data-plan-message]')?.textContent).toContain('One stamp per paid order.');
    expect(container.querySelector('[data-plan-outcome] p')?.textContent).toBe('Approved');
    expect(container.querySelector('[data-plan-outcome] blockquote')?.textContent).toBe('Ship the stamp card first.');
    expect(container.querySelector('section')).toBeNull();
    expect(container.querySelector('li, textarea, input, button')).toBeNull();
    expect(container.textContent).not.toContain('Reject');
    expect(container.textContent).not.toContain('Anything to add?');

    render({ id: 'plan', type: 'ask', kind: 'plan', toolCallId: 'plan', status: 'answered', questions: questions.map((question) => question.id === 'decision' ? { ...question, answer: 'Reject' } : { ...question, answer: 'Keep the stamp card behind the flag.' }) });
    expect(container.querySelector('[data-plan-outcome] p')?.textContent).toBe('Not approved');
    expect(container.querySelector('[data-plan-outcome] blockquote')?.textContent).toBe('Keep the stamp card behind the flag.');

    // A note that was skipped leaves no quote; one the call ended without an answer says so.
    render({ id: 'plan', type: 'ask', kind: 'plan', toolCallId: 'plan', status: 'answered', questions: questions.map((question) => question.id === 'decision' ? { ...question, answer: 'Approve' } : question) });
    expect(container.querySelector('[data-plan-outcome]')?.textContent).toBe('Approved');
    render({ id: 'plan', type: 'ask', kind: 'plan', toolCallId: 'plan', status: 'dismissed', questions });
    expect(container.querySelector('[data-plan-outcome]')?.textContent).toBe('Dismissed');
  });

  it('draws the plan\'s leading heading as its title, outside any box that scrolls, and names who answered for the person', () => {
    render({ id: 'plan', type: 'ask', kind: 'plan', toolCallId: 'plan', status: 'answered', answeredBy: { by: 'project-agent', at: '2026-11-07T10:00:00.000Z', for: 'Maya' }, questions: planQuestions('### Loyalty stamps\n\nOne stamp per order.').map((question) => question.id === 'decision' ? { ...question, answer: 'Approve' } : question) });
    expect(container.querySelector('[data-ask-origin]')).toBeNull();
    const title = container.querySelector('h2');
    expect(title?.textContent).toBe('Loyalty stamps');
    expect(title?.className).toContain('text-display');
    expect(title?.closest('[class*="max-h-"], [class*="overflow-y-auto"]')).toBeNull();
    expect(container.textContent).not.toContain('###');
    expect(container.querySelector('[data-plan-outcome] p')?.textContent?.startsWith('Approved by the project agent for Maya·')).toBe(true);
    expect(container.querySelector('[data-plan-outcome] time')?.getAttribute('datetime')).toBe('2026-11-07T10:00:00.000Z');
  });

  it('says the project agent answered a question it answered in the person\'s place', () => {
    const question = { id: 'question-1', prompt: 'Which bucket?', options: [{ id: 'assets', title: 'assets' }, { id: 'uploads', title: 'uploads' }], answer: 'uploads' };
    render({ id: 'ask-2', type: 'ask', toolCallId: 'ask-2', status: 'answered', answeredBy: { by: 'project-agent', at: '2026-11-07T10:00:00.000Z' }, questions: [question] });
    expect(container.querySelector('[data-ask-origin]')?.textContent).toBe('Questionasked by the workspace agent· Answered by the project agent');
    // A person's answer carries no attribution and reads as before.
    render({ id: 'ask-3', type: 'ask', toolCallId: 'ask-3', status: 'answered', questions: [question] });
    expect(container.querySelector('[data-ask-origin]')?.textContent).toBe('Questionasked by the workspace agent· answered');
  });
});

describe('a pending ask', () => {
  it('says above the card that it waits for the person', () => {
    render({ id: 'q', type: 'ask', toolCallId: 'q', status: 'pending', questions: [{ id: 'runtime', prompt: 'Choose a runtime', options: [{ id: 'Bun', title: 'Bun' }] }] });
    expect(container.querySelector('[data-ask-origin]')?.textContent).toBe('Questionasked by the workspace agentWaiting for you');
  });

  it('a pending plan with no workspace question waits with its bar, and Approve plan answers through the transcript: the first option of its decision, no note', async () => {
    const answers: PendingAskAnswer[][] = [];
    const pending: AskBlock = { id: 'plan', type: 'ask', kind: 'plan', toolCallId: 'plan', status: 'pending', questions: planQuestions('## Loyalty stamps\n\nOne stamp per paid order.') };
    act(() => root.render(<AskBlockView item={pending} onAnswer={async (given) => { answers.push(given); }} />));
    expect(container.querySelector('[data-ask-origin]')?.textContent).toBe('Plan waiting for your approvalasked by the workspace agent');
    expect([...container.querySelectorAll('button')].map((button) => button.textContent?.trim())).toEqual(['Approve plan']);
    await act(async () => { container.querySelector('button')!.click(); });
    expect(answers).toEqual([[{ id: 'decision', selectedOptions: ['Approve'], customInput: null }, { id: 'note', selectedOptions: [], customInput: null }]]);

    // With no way to answer it, the plan shows waiting and offers nothing to press.
    render(pending);
    expect(container.querySelector('button')).toBeNull();
  });
});
