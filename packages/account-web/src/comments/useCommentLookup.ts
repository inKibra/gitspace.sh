// The sent comments on what is loaded and shown, as the runtime's lookup knows them. Whoever scrolls through a long chat
// shows other files all the time, and several people can look at one: each turn and file is asked about once until the
// lookup's revision moves, and the questions keep apart.
import { COMMENT_LOOKUP_FILES, type CommentLookup, type OpenDocumentKind } from '@gitspace/protocol-runtime/comments';
import type { RuntimeSessionCommand, RuntimeSessionResult } from '@gitspace/protocol-runtime/session-controls';
import { useEffect, useRef, useState } from 'react';

const NO_LOOKUP: CommentLookup = { comments: [], replies: [] };
/** Between two questions. */
const APART_MS = 250;
/** The documents whose comments are always read, whichever turns are loaded: files' only for those shown. */
const OPEN_DOCUMENTS: OpenDocumentKind[] = ['goal', 'guide', 'drive', 'repo'];
/** Stands for the Goal and the Review Guide among what was asked about. */
const RECORDS = 'records';

/** What is known at one revision of the lookup. `asked`: `RECORDS`, `turn:<id>` and the files, answered or on their way. */
interface Known { key: string; asked: Set<string>; whole: boolean; comments: Map<string, CommentLookup['comments'][number]>; replies: Map<string, CommentLookup['replies'][number]> }

/** `files`: those shown, as `drive:<path>` and `repo:<path>`. */
export function useCommentLookup({ conversationId, revision, turnIds, files, request }: {
  conversationId: string | undefined;
  revision: number;
  turnIds: readonly string[];
  files: readonly string[];
  request(command: RuntimeSessionCommand): Promise<RuntimeSessionResult>;
}): CommentLookup {
  const [lookup, setLookup] = useState(NO_LOOKUP);
  const latest = useRef({ turnIds, files, request });
  latest.current = { turnIds, files, request };
  const known = useRef<Known | null>(null);
  /** The earliest time of the next question. */
  const next = useRef(0);
  useEffect(() => {
    if (conversationId === undefined) return;
    const ask = (): void => {
      const { turnIds: loaded, files: shown, request: send } = latest.current;
      const key = `${conversationId}\n${revision}`;
      const turns = new Set(loaded.map((turn) => `turn:${turn}`));
      const before = known.current;
      // A turn that is gone (a rewind) takes its comments with it.
      const now: Known = before?.key === key && ![...before.asked].some((item) => item.startsWith('turn:') && !turns.has(item))
        ? before : { key, asked: new Set(), whole: false, comments: new Map(), replies: new Map() };
      const records = !now.asked.has(RECORDS);
      const newTurns = loaded.filter((turn) => !now.asked.has(`turn:${turn}`));
      const newFiles = shown.filter((file) => !now.asked.has(file));
      if (!records && !newTurns.length && !newFiles.length) return;
      // The first question of all is asked before anything is drawn, and the one for what is drawn follows at once.
      if (before) next.current = performance.now() + APART_MS;
      known.current = now;
      const items = [...(records ? [RECORDS] : []), ...newTurns.map((turn) => `turn:${turn}`), ...newFiles];
      for (const item of items) now.asked.add(item);
      const pathsOf = (kind: string): string[] => newFiles.flatMap((file) => file.startsWith(`${kind}:`) ? [file.slice(kind.length + 1)] : []);
      const drives = pathsOf('drive'), repos = pathsOf('repo');
      // More files than one lookup takes are asked for in parts: the first has everything else.
      const parts: RuntimeSessionCommand[] = [];
      for (let at = 0; at === 0 || at < Math.max(drives.length, repos.length); at += COMMENT_LOOKUP_FILES) parts.push({
        type: 'commentLookup', turnIds: at === 0 ? newTurns : [], documents: at === 0 && records ? OPEN_DOCUMENTS : ['drive', 'repo'],
        drivePaths: drives.slice(at, at + COMMENT_LOOKUP_FILES), repoPaths: repos.slice(at, at + COMMENT_LOOKUP_FILES),
      });
      // A failed read keeps the comments already shown; whatever is asked next asks for it too.
      const failed = (): void => { for (const item of items) now.asked.delete(item); };
      void Promise.all(parts.map(send)).then((results) => {
        const found = results.flatMap(({ commentLookup }) => commentLookup ?? []);
        if (found.length < parts.length) { failed(); return; }
        for (const comment of found.flatMap(({ comments }) => comments)) now.comments.set(comment.id, comment);
        for (const reply of found.flatMap(({ replies }) => replies)) now.replies.set(`${reply.row}\n${reply.comment}`, reply);
        now.whole ||= records;
        // Until everything loaded was answered at this revision, what the last one knew stays.
        if (known.current === now && now.whole) setLookup({ comments: [...now.comments.values()], replies: [...now.replies.values()] });
      }, failed);
    };
    const wait = next.current - performance.now();
    if (wait <= 0) { ask(); return; }
    const timer = window.setTimeout(ask, wait);
    return () => window.clearTimeout(timer);
  }, [conversationId, revision, turnIds.join('\n'), files.join('\n')]);
  return lookup;
}
