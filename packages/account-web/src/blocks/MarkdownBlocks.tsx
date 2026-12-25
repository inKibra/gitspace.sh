// How GitSpaceMarkdown draws ```gitspace-ui, ```svg and ```mermaid fences: a quiet placeholder while the fence is still
// streaming, then the block. The block code (json-render, the registry, Mermaid) loads on the first fence, so Markdown
// without blocks does not load it.
import { Suspense, lazy } from 'react';
import type { CustomRenderer, CustomRendererProps } from 'streamdown';
import { BlockPlaceholder } from './BlockFrames.js';
import { CorrectedMark } from './BlockCorrections.js';
import { PartBoundary } from '../on-demand.js';

const FencedBlock = lazy(async () => ({ default: (await import('./UiBlock.js')).FencedBlock }));
const MermaidFence = lazy(async () => ({ default: (await import('./MermaidDiagram.js')).MermaidFence }));

function BlockFence({ code, isIncomplete, language, meta }: CustomRendererProps) {
  if (isIncomplete) return <BlockPlaceholder />;
  return <><CorrectedMark code={code} /><PartBoundary what="This block"><Suspense fallback={<BlockPlaceholder />}><FencedBlock kind={language === 'svg' ? 'svg' : 'gitspace-ui'} body={code} info={meta?.trim() ?? ''} /></Suspense></PartBoundary></>;
}

function DiagramFence(props: CustomRendererProps) {
  if (props.isIncomplete) return <BlockPlaceholder />;
  return <><CorrectedMark code={props.code} /><PartBoundary what="This diagram"><Suspense fallback={<BlockPlaceholder />}><MermaidFence {...props} /></Suspense></PartBoundary></>;
}

export const BLOCK_RENDERERS: CustomRenderer[] = [{ language: ['gitspace-ui', 'svg'], component: BlockFence }, { language: 'mermaid', component: DiagramFence }];
