import { describe, expect, it } from 'bun:test';
import { archiveRestack, disbandStack, leaveStack, leaveStackRefusal, type RestackItem, type StackMove, type WorkspacePhase } from '@gitspace/protocol-workspace';

const item = (name: string, phase: WorkspacePhase, stackedOn: string | null, open = true): RestackItem => ({ id: name, name, phase, stackedOn, open });

/** Billing export heads a fork: Invoices and Ledger on it, Refunds on Invoices, Tax on Ledger, and Receipts on Old
 * export, an archived member. */
const fork: readonly RestackItem[] = [
  item('Billing export', 'ship', null), item('Invoices', 'code', 'Billing export'), item('Ledger', 'code', 'Billing export'),
  item('Refunds', 'plan', 'Invoices'), item('Tax', 'plan', 'Ledger'), item('Old export', 'review', 'Billing export', false), item('Receipts', 'plan', 'Old export'),
  item('Search index', 'code', null),
];
/** A chain: Billing export, Invoices on it, Ledger on Invoices, Refunds on Ledger. */
const chain: readonly RestackItem[] = [item('Billing export', 'ship', null), item('Invoices', 'review', 'Billing export'), item('Ledger', 'review', 'Invoices'), item('Refunds', 'plan', 'Ledger')];

describe('leaveStack', () => {
  it.each<{ case: string; items: readonly RestackItem[]; newHead: string; moves: StackMove[] }>([
    {
      case: 'a fork: the chosen member heads, the other direct member moves onto it, their own members stay',
      items: fork, newHead: 'Invoices',
      moves: [{ workspaceId: 'Invoices', from: 'Billing export', to: null }, { workspaceId: 'Ledger', from: 'Billing export', to: 'Invoices' }],
    },
    {
      case: 'a deep chain: only the direct member moves, under the chosen one',
      items: chain, newHead: 'Invoices',
      moves: [{ workspaceId: 'Invoices', from: 'Billing export', to: null }],
    },
    {
      case: 'a member of a member: it leaves its parent first, then the direct member moves onto it',
      items: chain, newHead: 'Ledger',
      moves: [{ workspaceId: 'Ledger', from: 'Invoices', to: null }, { workspaceId: 'Invoices', from: 'Billing export', to: 'Ledger' }],
    },
    {
      case: 'a member through an archived one: archived members neither move nor head',
      items: fork, newHead: 'Receipts',
      moves: [{ workspaceId: 'Receipts', from: 'Old export', to: null }, { workspaceId: 'Invoices', from: 'Billing export', to: 'Receipts' }, { workspaceId: 'Ledger', from: 'Billing export', to: 'Receipts' }],
    },
    { case: 'an archived member is no choice', items: fork, newHead: 'Old export', moves: [] },
    { case: 'a workspace outside the stack is no choice', items: fork, newHead: 'Search index', moves: [] },
  ])('$case', ({ items, newHead, moves }) => {
    expect(leaveStack(items, 'Billing export', newHead)).toEqual(moves);
  });
});

describe('leaveStackRefusal', () => {
  it.each([
    { case: 'a new head no moved member is ahead of', items: fork, newHead: 'Ledger', refusal: null },
    { case: 'a member in an earlier phase than the moved members, grouped by phase', items: fork, newHead: 'Refunds', refusal: 'Refunds is in Plan; Invoices and Ledger are in Code' },
    { case: 'members in different phases, each phase named', items: [...fork, item('Docs', 'review', 'Billing export')], newHead: 'Tax', refusal: 'Tax is in Plan; Docs is in Review; Invoices and Ledger are in Code' },
    { case: 'a member of a member whose parent is further along', items: chain.map(entry => entry.id === 'Ledger' ? { ...entry, phase: 'code' as const } : entry), newHead: 'Ledger', refusal: 'Ledger is in Code; Invoices is in Review' },
    { case: 'archived members weigh nothing', items: fork, newHead: 'Invoices', refusal: null },
    { case: 'no open member: nothing to refuse', items: fork, newHead: 'Old export', refusal: null },
  ])('$case', ({ items, newHead, refusal }) => {
    expect(leaveStackRefusal(items, 'Billing export', newHead)).toBe(refusal);
  });
});

describe('disbandStack', () => {
  it.each<{ case: string; items: readonly RestackItem[]; moves: StackMove[] }>([
    {
      case: 'a fork: every open member at any depth goes to the top level, archived ones stay',
      items: fork,
      // Old export (Review) is first in sibling order: its open member Receipts goes first.
      moves: [
        { workspaceId: 'Receipts', from: 'Old export', to: null },
        { workspaceId: 'Invoices', from: 'Billing export', to: null }, { workspaceId: 'Refunds', from: 'Invoices', to: null },
        { workspaceId: 'Ledger', from: 'Billing export', to: null }, { workspaceId: 'Tax', from: 'Ledger', to: null },
      ],
    },
    {
      case: 'a deep chain, in stack order',
      items: chain,
      moves: [{ workspaceId: 'Invoices', from: 'Billing export', to: null }, { workspaceId: 'Ledger', from: 'Invoices', to: null }, { workspaceId: 'Refunds', from: 'Ledger', to: null }],
    },
    { case: 'a workspace with nothing stacked on it', items: [item('Search index', 'code', null)], moves: [] },
  ])('$case', ({ items, moves }) => {
    expect(disbandStack(items, items[0]?.id ?? '')).toEqual(moves);
  });
});

describe('archiveRestack', () => {
  it('promotes the furthest member of an archived head and moves the others onto it, as leaving to that member does', () => {
    const archived = fork.map(entry => entry.id === 'Billing export' ? { ...entry, open: false } : entry);
    expect(archiveRestack(archived, 'Billing export')).toEqual(leaveStack(fork, 'Billing export', 'Invoices'));
  });
  it('stacks a member further along than its new parent on nothing instead', () => {
    const member = [item('Parent', 'code', null), item('Head', 'code', 'Parent', false), item('Early', 'plan', 'Head'), item('Late', 'review', 'Head')];
    expect(archiveRestack(member, 'Head')).toEqual([{ workspaceId: 'Late', from: 'Head', to: null }, { workspaceId: 'Early', from: 'Head', to: 'Parent' }]);
  });
});
