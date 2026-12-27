// A Mermaid file drawn, in a view that pans and zooms.
import { BlockErrorCard, BlockPlaceholder } from '../blocks/BlockFrames.js';
import { useMermaidDrawing } from '../blocks/MermaidDiagram.js';
import { PartMissing } from '../on-demand.js';
import { PanZoom } from './PanZoom.js';

export function DrawingView({ source, name }: { source: string; name: string }) {
  const drawn = useMermaidDrawing(source);
  if (drawn === null) return <div className="p-4"><BlockPlaceholder /></div>;
  if ('missing' in drawn) return <div className="p-4"><PartMissing what="This drawing" /></div>;
  if ('error' in drawn) return <div className="min-h-0 flex-1 overflow-auto p-4"><BlockErrorCard issues={[{ path: '', message: `The drawing could not be made: ${drawn.error}` }]} source={source} sourceLabel="Mermaid" /></div>;
  return <div className="flex min-h-0 flex-1 flex-col p-3"><PanZoom label={name}>
    <div role="img" aria-label={name} className="[&>svg]:!h-full [&>svg]:!w-full [&>svg]:!max-w-none" style={{ width: drawn.width, height: drawn.height }} dangerouslySetInnerHTML={{ __html: drawn.svg }} />
  </PanZoom></div>;
}
