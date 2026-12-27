// The comments somebody began and did not finish whose place is not on the screen: after a reload, or when the file or the
// turn they are on was left. Each stands above the message box with what it is on and its words, to be finished there.
import { useContext, useState, useSyncExternalStore } from 'react';
import { keepCutout, type ArtifactUploadClient } from '../inspector/artifact-upload.js';
import { Writing, type UnfinishedComment } from '../written-words.js';
import { anchorName, CommentEditorHost, NoteEditor, useShowAnchor } from './CommentLayer.js';
import { CommentLayer } from './context.js';

export function UnfinishedComments({ artifactUpload }: { artifactUpload?: ArtifactUploadClient | undefined }) {
  const words = useContext(Writing);
  const layer = useContext(CommentLayer);
  useSyncExternalStore(words.subscribe, words.current, words.current);
  const unfinished = layer ? words.unfinished() : [];
  if (!unfinished.length) return null;
  return <section aria-label="Not finished" className="pointer-events-auto mb-2 flex max-h-[40vh] flex-col gap-2 overflow-y-auto">
    {unfinished.map(({ id, comment }) => <Unfinished key={id} id={id} comment={comment} artifactUpload={artifactUpload} />)}
  </section>;
}

function Unfinished({ id, comment: { document, target, quote }, artifactUpload }: { id: string; comment: UnfinishedComment; artifactUpload: ArtifactUploadClient | undefined }) {
  const words = useContext(Writing);
  const layer = useContext(CommentLayer);
  const show = useShowAnchor();
  const [host, setHost] = useState<HTMLElement | null>(null);
  const anchor = { document, target, quote };
  return <div ref={setHost}>{host ? <CommentEditorHost.Provider value={host}><NoteEditor id={id} left quote={quote} label={anchorName(anchor)} at={null} on={{ document, target }}
    onShow={() => show(anchor)}
    onSave={async (note) => {
      const picture = words.read(`cutout:${id}`);
      const cutout = picture !== null && artifactUpload ? await keepCutout(artifactUpload, await (await fetch(picture)).blob()).catch(() => null) : null;
      await layer?.stage({ row: '', document }, target.kind === 'area' && cutout ? { ...target, cutout } : target, quote, note);
    }}
    onClose={() => undefined} /></CommentEditorHost.Provider> : null}</div>;
}
