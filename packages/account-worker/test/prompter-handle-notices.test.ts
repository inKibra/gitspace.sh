import { describe, expect, it } from 'vitest';
import { formatHandleChangeNotice, formatPrompterHeader } from '../src/turn-starters.js';

describe('prompter and handle change notices', () => {
  it('formats prompter-change headers for both switch and initial shared-handle prompts', () => {
    expect(formatPrompterHeader('Henry Ho', 'Brad Leatherwood')).toBe('[Prompter changed: now Henry Ho (was Brad Leatherwood).]');
    expect(formatPrompterHeader('Henry Ho', null)).toBe('[Prompter changed: now Henry Ho.]');
  });

  it('formats handle-change notices for free, single-holder, and shared handles', () => {
    expect(formatHandleChangeNotice([])).toBe('Workspace handle is now free (no current holders).');
    expect(formatHandleChangeNotice([{ name: 'Henry Ho' }])).toBe('Workspace handle changed: Henry Ho now holds this workspace.');
    expect(formatHandleChangeNotice([{ name: 'Brad Leatherwood' }, { name: 'Henry Ho' }])).toBe(
      "Workspace handle changed: Brad Leatherwood, Henry Ho now share this workspace's handle.",
    );
  });
});
