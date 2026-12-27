// @vitest-environment happy-dom
// The pictures at the top of a Review Guide: which ones, which belong together, and the way from one to its section.
import type { ChangeGuideSection, EvidenceReference } from '@gitspace/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ResourceNavigation } from '../ResourceNavigation.js';
import { ResourceFiles, type ResourceFile } from '../resource-files.js';
import { guidePictures } from './guide-pictures.js';
import { GuidePictures } from './GuidePictures.js';

const hash = (digit: number) => `sha256:${String(digit).repeat(64)}`;
const capture = (path: string, label: string, digit = 1, mediaType: string | null = 'image/png'): EvidenceReference => ({ kind: 'artifact', url: `drive://workspace/${path}`, hash: hash(digit), generation: 1, label, mediaType });
const section = (id: string, title: string, more: Partial<ChangeGuideSection> = {}): ChangeGuideSection => ({ id, title, kind: 'behavior', explanation: '', why: '', requirementIds: [], exhibits: [], ...more });
const block = (component: string, props: object) => `\`\`\`gitspace-ui ${component}\n${JSON.stringify(props)}\n\`\`\``;
const compare = (name: string, title?: string) => block('MediaCompare', { kind: 'image', ...(title ? { title } : {}), before: { src: `drive://workspace/${name}-1.png`, label: 'Before' }, after: { src: `drive://workspace/${name}-2.png`, label: 'After' } });
const brief = (guide: Parameters<typeof guidePictures>[0]) => guidePictures(guide).map((item) => [item.sectionId, item.line, item.before?.src.split('/').at(-1) ?? null, item.after.src.split('/').at(-1)]);

describe('the pictures of a guide', () => {
  it('puts a before beside its after, whichever way the labels say it', () => {
    expect(brief({ sections: [], captures: [
      capture('basket-old.png', 'Before: the basket'), capture('till.png', 'The till'), capture('basket-new.png', 'After: the basket'),
      capture('r2.png', 'Receipt (after)'), capture('r1.png', 'Receipt (before)'), capture('m1.png', 'menu-before.png'), capture('m2.png', 'menu-after.png'),
    ] })).toEqual([[null, 'the basket', 'basket-old.png', 'basket-new.png'], [null, 'The till', null, 'till.png'], [null, 'Receipt', 'r1.png', 'r2.png'], [null, 'menu', 'm1.png', 'm2.png']]);
  });

  it('leaves alone what has no other side, and what says when rather than which', () => {
    expect(brief({ sections: [], captures: [capture('a.png', 'After: the new page'), capture('b.png', 'Before payment'), capture('c.png', 'After payment')] }))
      .toEqual([[null, 'After: the new page', null, 'a.png'], [null, 'Before payment', null, 'b.png'], [null, 'After payment', null, 'c.png']]);
  });

  it('keeps two versions of one file apart', () => {
    expect(guidePictures({ sections: [], captures: [capture('menu.png', 'Before', 1), capture('menu.png', 'After', 2)] }))
      .toEqual([{ sectionId: null, line: '', before: { src: 'drive://workspace/menu.png', hash: hash(1), label: 'Before' }, after: { src: 'drive://workspace/menu.png', hash: hash(2), label: 'After' } }]);
  });

  it('finds them in the opening and the sections, in their order, each once and with its section', () => {
    expect(brief({
      intro: `Why.\n\n${compare('pay', 'Paying')}`, captures: [capture('van.png', 'The van')],
      sections: [
        section('pay', 'Pay by card', { diagram: compare('pay', 'Paying'), explanation: block('Image', { src: 'drive://workspace/pay-2.png', alt: 'The card' }) }),
        section('van', 'The van', { explanation: block('MediaGallery', { items: [{ src: 'drive://workspace/van.png', alt: 'The van' }, { src: 'drive://workspace/horn.mp3', kind: 'audio', alt: 'The horn' }] }), evidence: [
          capture('log.json', 'The run', 1, 'application/json'), capture('browser/captures/c1/capture.json', 'Checkout', 1, 'application/json'),
        ] }),
      ],
    })).toEqual([['pay', 'Paying', 'pay-1.png', 'pay-2.png'], ['van', 'The van', null, 'van.png'], ['van', 'Checkout', null, 'capture:c1']]);
  });

  it('has none without pictures', () => {
    expect(guidePictures({ intro: 'Only words.', sections: [section('a', 'A', { explanation: 'More words.', diagram: '```gitspace-ui Image\nnot JSON\n```' })] })).toEqual([]);
  });
});

describe('the pictures at a glance', () => {
  let root: Root, container: HTMLDivElement, animations: PropertyDescriptor | undefined;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    animations = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
    if (!animations) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
    container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  });
  afterEach(async () => { await act(() => root.unmount()); container.remove(); if (!animations) Reflect.deleteProperty(Element.prototype, 'getAnimations'); vi.unstubAllGlobals(); });
  const button = (name: string) => [...document.querySelectorAll('button')].find((node) => node.getAttribute('aria-label') === name || node.textContent === name);
  const press = async (name: string) => { expect(button(name), name).toBeDefined(); await act(async () => button(name)?.click()); };
  const dialog = () => document.querySelector('[role="dialog"]');

  it('opens one large, goes on to the next, and leads to its section', async () => {
    const sections = [section('pay', 'Pay by card', { diagram: compare('pay', 'Paying') }), section('van', 'The van', { evidence: [capture('van.png', 'A van', 3)] })];
    const read = vi.fn(async (uri: string, version: string | null): Promise<ResourceFile> => ({ url: `https://files.example/${uri.split('/').at(-1)}?${version ?? 'now'}`, downloadUrl: '', size: 1, mediaType: 'image/png', expiresAt: '2099-01-01T00:00:00.000Z' }));
    const onOpenSection = vi.fn(), openResource = vi.fn();
    await act(async () => root.render(<ResourceNavigation.Provider value={openResource}><ResourceFiles.Provider value={read}><GuidePictures items={guidePictures({ sections })} sections={sections} onOpenSection={onOpenSection} /></ResourceFiles.Provider></ResourceNavigation.Provider>));
    expect([...container.querySelectorAll('li')].map((item) => item.textContent)).toEqual(['BeforeAfterPaying1. Pay by card', 'A van2. The van']);
    // The version the guide names, where it names one.
    expect([...container.querySelectorAll('img')].map((image) => image.getAttribute('src'))).toEqual(['https://files.example/pay-1.png?now', 'https://files.example/pay-2.png?now', `https://files.example/van.png?${hash(3)}`]);

    await press('Open Paying, before and after');
    expect([...dialog()?.querySelectorAll('img') ?? []].map((image) => image.alt)).toEqual(['Before', 'After']);
    await press('Next');
    expect([...dialog()?.querySelectorAll('img') ?? []].map((image) => image.alt)).toEqual(['A van']);
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' })); });
    expect(dialog()?.textContent).toContain('1 of 2');
    await press('1. Pay by card');
    expect(onOpenSection).toHaveBeenCalledExactlyOnceWith('pay');

    // The large picture opens in the viewer, at the version shown, where it takes comments.
    await press('Open A van');
    await press('Open A van to comment');
    expect(openResource).toHaveBeenCalledExactlyOnceWith({ uri: 'drive://workspace/van.png', hash: hash(3) });
  });

  it('shows twelve, and the rest when asked', async () => {
    const captures = Array.from({ length: 15 }, (_, index) => capture(`${index}.png`, `Loaf ${index}`));
    await act(async () => root.render(<GuidePictures items={guidePictures({ captures, sections: [] })} sections={[]} onOpenSection={() => undefined} />));
    expect(container.querySelectorAll('li')).toHaveLength(12);
    await press('Show all 15');
    expect(container.querySelectorAll('li')).toHaveLength(15);
  });
});
