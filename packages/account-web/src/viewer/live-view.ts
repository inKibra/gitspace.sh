// What the viewer shows that is not a file: a running service, a browser tab, a capture. A view names what it shows and
// holds nothing of it, so it also travels in an address (the viewer's own window).
import { RuntimeBrowserCommentBoxSchema } from '@gitspace/protocol-runtime';
import { RuntimeServiceSchema } from '@gitspace/protocol-runtime/services';
import { parseResourceUri } from '@gitspace/protocol/resource-uri';
import { z } from 'zod';
import type { NumberedCallout } from './callouts.js';

const text = z.string().min(1).max(512);

export const LiveViewSchema = z.discriminatedUnion('kind', [
  /** `port`: the port's name, or null for the service's first. */
  z.strictObject({ kind: z.literal('service'), machineId: text, source: RuntimeServiceSchema.shape.source, name: text, port: text.nullable() }),
  /** `browser`: where the tab is, a Chrome's tab group, the cloud browser or a machine's headless browser. `label` names
   * that browser and group. `pin`: a comment's pin, shown where it pointed. */
  z.strictObject({
    kind: z.literal('tab'), browser: z.enum(['chrome', 'cloud', 'machine']), groupId: text, targetId: text,
    title: z.string().max(500), url: z.string().max(8192), label: z.string().max(500),
    pin: z.strictObject({ n: z.number().int(), box: RuntimeBrowserCommentBoxSchema }).optional(),
  }),
  z.strictObject({ kind: z.literal('capture'), captureId: text, name: z.string().max(500) }),
]);
export type LiveView = z.infer<typeof LiveViewSchema>;

/** The name people know it by. */
export function liveViewName(view: LiveView): string {
  switch (view.kind) {
    case 'service': return view.port ? `${view.name} · ${view.port}` : view.name;
    case 'tab': return view.title || view.url;
    case 'capture': return view.name;
  }
}

/** One id for each thing shown: the same tab with another comment's pin is the same thing. */
export function liveViewId(view: LiveView): string {
  switch (view.kind) {
    case 'service': return `service:${view.machineId}:${view.source}:${view.name}:${view.port ?? ''}`;
    case 'tab': return `tab:${view.groupId}:${view.targetId}`;
    case 'capture': return `capture:${view.captureId}`;
  }
}

/** Something to open in the viewer. A file by its address; `diff`: a `repo://` file's changes against the workspace's
 * base; `hash`: one version of a drive file (`sha256:…`), the one a message shows or a ghost read; `comment`: ready to
 * have a place of it commented on; `callouts`: what the agent points at in that version. Or a live view; `run`: the views
 * it was opened among, which the viewer's next and previous go through. */
export type ViewRequest =
  | { uri: string; diff?: boolean; hash?: string; comment?: boolean; callouts?: readonly NumberedCallout[] }
  | { view: LiveView; run?: readonly LiveView[] };

/** The URL parameter that opens one thing alone in a window of its own. */
export const SHOW_PARAM = 'show';

/** What a window of its own shows, as `SHOW_PARAM` holds it: a file's address, or a live view. */
export function showParam(shown: { uri: string } | { view: LiveView }): string {
  return 'uri' in shown ? shown.uri : JSON.stringify(shown.view);
}

/** The request `SHOW_PARAM` holds; null for none, or for one this version does not know. */
export function requestFromShowParam(value: string | null): ViewRequest | null {
  if (!value) return null;
  if (!value.startsWith('{')) {
    const resource = parseResourceUri(value);
    return resource?.kind === 'drive' || resource?.kind === 'repo' ? { uri: value } : null;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return null; }
  const view = LiveViewSchema.safeParse(parsed);
  return view.success ? { view: view.data } : null;
}
