import type { ToolCallBlock, TurnBlock } from '@gitspace/blocks';
import { chatAttachmentTag } from '@gitspace/protocol-runtime/chat-attachments';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ToolGroup } from './ToolGroup.js';
import { TurnTranscript } from './TurnTranscript.js';
import { HandleContext, type HandleApi } from '../handle.js';
import { PayerLine, type Payer } from '../PayerLine.js';

describe('TurnTranscript', () => {
  it('says under the last turn whose account paid its latest model request, naming the holder', () => {
    const turn = (id: string): TurnBlock => ({ id, type: 'turn', status: 'done', items: [{ id: `${id}:reply`, type: 'message', role: 'assistant', text: 'Done.' }], sideAgents: [] });
    const handle: HandleApi = { principalId: 'p-ada', viewerName: 'Ada', nameOf: (principalId) => principalId === 'p-maya' ? 'Maya' : 'Someone', sponsors: new Map(), mayAssign: () => true, claim: async () => [], release: async () => [] };
    const providers = [{ id: 'bakery-server', name: 'Bakery server', hasAuth: true }];
    const paid = (payer: Payer) => renderToStaticMarkup(<HandleContext.Provider value={handle}>
      <TurnTranscript turns={[turn('first'), turn('last')]} transport={[]} payer={<PayerLine payer={payer} providers={providers} />} />
    </HandleContext.Provider>);
    const line = (html: string) => /data-payer="[^"]*"[^>]*>.*?<span[^>]*>(.*?)<\/span>/u.exec(html)?.[1];
    const articles = paid({ provider: 'claude-subscription', principalId: 'p-maya' }).split('<article').slice(1);
    expect(articles.map(line)).toEqual([undefined, 'Using Maya’s own Claude subscription account']);
    expect(line(paid({ provider: 'bakery-server', principalId: 'p-ada' }))).toBe('Using your own Bakery server account');
    // A provider the profile no longer lists is named by its id.
    expect(line(paid({ provider: 'old-server', principalId: null }))).toBe('Using the team’s old-server account');
  });
  it('identifies the admitted Chrome for each persisted relay action in its open tool group', () => {
    const calls: ToolCallBlock[] = [
      { id: 'a', type: 'tool-call', toolCallId: 'a', tool: 'browser', status: 'done', details: { browser: { pairingId: '00000000-0000-4000-8000-000000000001', name: 'Staging admin Chrome' } } },
      { id: 'b', type: 'tool-call', toolCallId: 'b', tool: 'browser', status: 'done', details: { browser: { pairingId: '00000000-0000-4000-8000-000000000002', name: 'Customer account Chrome' } } },
    ];
    const html = renderToStaticMarkup(<ToolGroup calls={calls.map((block) => ({ block, complete: true }))} state={{ open: true }} />);
    expect(html).toContain('Staging admin Chrome');
    expect(html).toContain('Customer account Chrome');
  });
  it('renders persisted user and tool image attachments', () => {
    const turns: TurnBlock[] = [{
      id: 'turn-1',
      type: 'turn',
      status: 'done',
      user: {
        id: 'turn-1:user',
        type: 'message',
        role: 'user',
        text: 'Inspect this image.',
        images: [{ mimeType: 'image/png', data: 'aW1hZ2U=' }],
      },
      items: [{
        id: 'turn-1:tool:read-1',
        type: 'tool-call',
        toolCallId: 'read-1',
        tool: 'read',
        target: 'screenshot.png',
        status: 'done',
        result: [{
          id: 'turn-1:tool:read-1:image:0',
          type: 'image',
          url: 'data:image/webp;base64,dG9vbA==',
          alt: 'Tool output image 1',
        }],
      }],
      sideAgents: [],
    }];

    const html = renderToStaticMarkup(<TurnTranscript turns={turns} transport={[]} />);

    expect(html).toContain('src="data:image/png;base64,aW1hZ2U="');
    expect(html).toContain('src="data:image/webp;base64,dG9vbA=="');
  });

  it('keeps completed thinking as a collapsed transcript block', () => {
    const turn = (status: TurnBlock['status']): TurnBlock => ({
      id: `turn-${status}`,
      type: 'turn',
      status,
      items: [{ id: `thinking-${status}`, type: 'thinking', text: 'Reasoning retained after reload.' }],
      sideAgents: [],
    });

    const completed = renderToStaticMarkup(<TurnTranscript turns={[turn('done')]} transport={[]} />);
    expect(completed).toContain('Reasoning retained after reload.');
    expect(completed).toContain('aria-expanded="false"');

    const running = renderToStaticMarkup(<TurnTranscript turns={[turn('running')]} transport={[]} />);
    expect(running).toContain('Reasoning');
    expect(running).toContain('reload.');
    expect(running).toContain('aria-expanded="true"');
    expect(running).toContain('role="status"');
  });
  it('shows the tabs a sent message connected as chips of their site and Chrome, not as the text the agent reads', () => {
    const turns: TurnBlock[] = [{
      id: 'turn-tab', type: 'turn', status: 'done', sideAgents: [], items: [],
      user: { id: 'turn-tab:user', type: 'message', role: 'user', text: '[Connected tab "Hacker News" (https://news.ycombinator.com/item?id=1) on Studio desktop, pairingId 00000000-0000-4000-8000-000000000001, targetId tab-a; use web_browser with source "relay" and this pairingId]\nCan you summarise the top comments?' },
    }];
    const html = renderToStaticMarkup(<TurnTranscript turns={turns} transport={[]} />);
    expect(html).toContain('news.ycombinator.com</strong>');
    expect(html).toContain('· Studio desktop');
    expect(html).toContain('Can you summarise the top comments?');
    expect(html).not.toContain('Connected tab');
  });
  it('shows the captures a sent message mentions as chips, not the summaries the workspace added for the agent', () => {
    const captureId = '6f0c2a7e-1b2c-4d3e-8f90-a1b2c3d4e5f6';
    const turns: TurnBlock[] = [{
      id: 'turn-capture', type: 'turn', status: 'done', sideAgents: [], items: [],
      user: { id: 'turn-capture:user', type: 'message', role: 'user', text: `capture://${captureId}\nMake a skill of it\n\n<capture-summary id="${captureId}" name="Order a &quot;large&quot; pizza">\nSteps (number, time on the capture, what):\n3. 0:02 fill getByLabel('Password') «secret»\n</capture-summary>` },
    }];
    const html = renderToStaticMarkup(<TurnTranscript turns={turns} transport={[]} />);
    expect(html).toContain('Order a &quot;large&quot; pizza</strong>');
    expect(html).toContain('Make a skill of it');
    expect(html).not.toContain('getByLabel');
    expect(html).not.toContain('capture://');
  });
  it('shows a sent message\'s attachments as chips that open their drive files, not as their tags', () => {
    const hash = `sha256:${'a'.repeat(64)}`;
    const text = ['Compare these', chatAttachmentTag({ name: 'shot.png', url: 'drive://workspace/uploads/2026-11-13/shot.png', type: 'image/png', size: 2048, hash }), chatAttachmentTag({ name: 'report.pdf', url: 'drive://workspace/uploads/2026-11-13/report.pdf', type: 'application/pdf', size: 10, hash })].join('\n\n');
    const turns: TurnBlock[] = [{ id: 'turn-files', type: 'turn', status: 'done', sideAgents: [], items: [], user: { id: 'turn-files:user', type: 'message', role: 'user', text } }];
    const html = renderToStaticMarkup(<TurnTranscript turns={turns} transport={[]} />);
    expect(html).toContain('Compare these');
    // One link to the PDF: its chip, not the tag's text turned into a link as well.
    expect(html.split(`href="#gitspace-resource=${encodeURIComponent('drive://workspace/uploads/2026-11-13/report.pdf')}"`)).toHaveLength(2);
    expect(html).toContain('report.pdf</span>');
    expect(html).toContain('application/pdf · 10 B');
    expect(html).toContain(`href="#gitspace-resource=${encodeURIComponent('drive://workspace/uploads/2026-11-13/shot.png')}"`);
    expect(html).not.toContain('attachment name');
    expect(html).not.toContain(hash);
  });
});
