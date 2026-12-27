// What a Review Guide shows of its change, in the guide's order: each before beside its after, and the pictures that have
// no before. They are the ones the guide already has: its opening captures, the MediaCompare, Image and MediaGallery
// blocks of its Markdown, and the pictures its sections cite as evidence.
import { browserCaptureFolder, guideCaptureKind, type ChangeGuideSection, type EvidenceReference } from '@gitspace/protocol';
import { extractBlocks, fenceSpec, gitspaceUiCatalog, isRecord } from '@gitspace/protocol/gitspace-ui';

/** One picture: a drive file or a browser capture (`capture:<id>`), at the version `hash` where the guide pins one. */
export interface GuidePicture { src: string; hash: string | null; label: string }
export interface GuidePictureItem {
  /** What it shows, in a line; '' where the guide says no more than "before" and "after". */
  line: string;
  before: GuidePicture | null;
  after: GuidePicture;
  /** The section it belongs to; null for the guide's opening. */
  sectionId: string | null;
}
type Found = Omit<GuidePictureItem, 'sectionId'>;

const { MediaCompare, Image, MediaGallery } = gitspaceUiCatalog.components;
/** "Before: the basket", "The basket (after)", "basket-before.png". "Before payment" says when, not which side. */
const SIDE_FIRST = /^(before|after)\s*(?:[:_–—·,-]\s*|$)/iu, SIDE_LAST = /(?:^|[\s:_–—·,(-])(before|after)\)?$/iu;

/** Which side of a change a picture's label names, and the rest of the label; null where it names neither. */
function sideOf(label: string): { side: string; line: string } | null {
  const text = label.replace(/\.[a-z0-9]{2,4}$/iu, '').trim();
  const match = SIDE_FIRST.exec(text) ?? SIDE_LAST.exec(text);
  if (!match?.[1]) return null;
  return { side: match[1].toLowerCase(), line: text.replace(match[0], '').replace(/[\s:_–—·,(-]+$/u, '').trim() };
}

/** Puts each "before" beside the "after" whose label says the same otherwise, where the first of the two stands. */
function paired(found: readonly Found[]): Found[] {
  const waiting = new Map<string, number>();
  const items: (Found | null)[] = [...found];
  for (const [index, item] of found.entries()) {
    const own = item.before === null ? sideOf(item.after.label) : null;
    if (!own) continue;
    const line = own.line.toLowerCase(), key = `${own.side} ${line}`, other = `${own.side === 'before' ? 'after' : 'before'} ${line}`;
    const at = waiting.get(other), first = at === undefined ? undefined : found[at];
    if (at === undefined || first === undefined) { waiting.set(key, index); continue; }
    const [before, after] = own.side === 'after' ? [first.after, item.after] : [item.after, first.after];
    items[at] = { line: own.line, before: { ...before, label: 'Before' }, after: { ...after, label: 'After' } };
    items[index] = null;
    waiting.delete(other);
  }
  return items.filter((item) => item !== null);
}

function single(src: string, label: string, hash: string | null = null): Found {
  return { line: label, before: null, after: { src, hash, label } };
}

/** The pictures of a spec's elements, a Sequence's frames included. */
function inSpec(value: unknown): Found[] {
  if (Array.isArray(value)) return value.flatMap(inSpec);
  if (!isRecord(value)) return [];
  if (value.type === 'MediaCompare') {
    const { data } = MediaCompare.props.safeParse(value.props);
    return data?.kind === 'image' ? [{
      line: data.title ?? data.caption ?? '',
      before: { src: data.before.src, hash: null, label: data.before.label }, after: { src: data.after.src, hash: null, label: data.after.label },
    }] : [];
  }
  if (value.type === 'Image') {
    const { data } = Image.props.safeParse(value.props);
    return data ? [single(data.src, data.caption ?? data.alt)] : [];
  }
  if (value.type === 'MediaGallery') {
    const { data } = MediaGallery.props.safeParse(value.props);
    return data?.items.flatMap((item) => (item.kind ?? 'image') === 'image' ? [single(item.src, item.title ?? item.alt)] : []) ?? [];
  }
  return Object.values(value).flatMap(inSpec);
}

function inMarkdown(markdown: string | undefined): Found[] {
  if (!markdown) return [];
  return extractBlocks(markdown).flatMap((block) => {
    const read = block.kind === 'gitspace-ui' && block.closed ? fenceSpec(block.body, block.info) : null;
    return read && 'spec' in read ? inSpec(read.spec) : [];
  });
}

function inReferences(references: readonly EvidenceReference[] | undefined): Found[] {
  return (references ?? []).flatMap((reference) => {
    if (reference.kind !== 'artifact') return [];
    const kind = guideCaptureKind(reference);
    if (kind === 'image') return [single(reference.url, reference.label, reference.hash)];
    const capture = kind === 'browser-capture' ? /^drive:\/\/workspace\/.*\/([^/]+)$/u.exec(browserCaptureFolder(reference.url) ?? '')?.[1] : undefined;
    return capture ? [single(`capture:${capture}`, reference.label)] : [];
  });
}

/** Every picture once: one the opening shows and a section too belongs to the section. */
export function guidePictures(guide: { intro?: string | undefined; captures?: readonly EvidenceReference[] | undefined; sections: readonly ChangeGuideSection[] }): GuidePictureItem[] {
  const all = [
    ...paired([...inMarkdown(guide.intro), ...inReferences(guide.captures)]).map((item): GuidePictureItem => ({ ...item, sectionId: null })),
    ...guide.sections.flatMap((section) => paired([
      ...[section.summary, section.why, ...(section.callouts ?? []).map((callout) => callout.text), section.diagram, section.explanation].flatMap(inMarkdown), ...inReferences(section.evidence),
    ]).map((item): GuidePictureItem => ({ ...item, sectionId: section.id }))),
  ];
  const kept = new Map<string, GuidePictureItem>();
  for (const item of all) {
    const key = `${item.before?.src ?? ''} ${item.after.src}`, known = kept.get(key);
    if (!known) kept.set(key, item);
    else if (known.sectionId === null) known.sectionId = item.sectionId;
  }
  const inPairs = new Set([...kept.values()].flatMap((item) => item.before ? [item.before.src, item.after.src] : []));
  return [...kept.values()].filter((item) => item.before !== null || !inPairs.has(item.after.src));
}
