export interface ResourceSelector {
  raw: boolean;
  ranges: readonly { start: number; end: number | null }[];
}
export type ResourceUri = (
  | { kind: 'drive'; mount: 'base' | 'workspace' | 'workspaces' | null; path: string; workspaceId: string | null }
  /** A file in the workspace's repository: its current version, or the version at `commit`. */
  | { kind: 'repo'; path: string; commit: string | null }
  | { kind: 'artifact'; id: string }
  | { kind: 'browser-artifact'; machineId: string; id: string }
  /** Another workspace (in the current project when `projectId` is null), or the project agent when `workspaceId === 'project'`. */
  | { kind: 'workspace'; projectId: string | null; workspaceId: string }
) & { url: string; selector: ResourceSelector; suffix: string };

/** Parse OMP resources without URL's dot-segment normalization or hostname lowercasing. */
export function parseResourceUri(input: string): ResourceUri | null {
  if (input.length > 8_192 || /[\u0000-\u0020\u007f\\?#]/u.test(input)) return null;
  const match = /^(drive|repo|artifact|browser-artifact|workspace):\/\/(.*)$/iu.exec(input);
  if (!match) return null;
  const scheme = match[1]!.toLowerCase();
  let target = match[2]!;
  let raw = false;
  let ranges: ResourceSelector['ranges'] = [];
  while (target.includes(':')) {
    const index = target.lastIndexOf(':');
    const suffix = target.slice(index + 1);
    if (suffix === 'raw' && !raw) raw = true;
    else if (!ranges.length && /^(?:[1-9]\d*(?:[-+][1-9]\d*|-)?|-[1-9]\d*)(?:,(?:[1-9]\d*(?:[-+][1-9]\d*|-)?|-[1-9]\d*))*$/u.test(suffix)) {
      const parsed = suffix.split(',').map((part) => {
        if (part.startsWith('-')) return { start: -Number(part.slice(1)), end: null };
        const range = /^([1-9]\d*)(?:([-+])([1-9]\d*)?)?$/u.exec(part)!;
        const start = Number(range[1]);
        const end = range[3] ? (range[2] === '+' ? start + Number(range[3]) - 1 : Number(range[3])) : null;
        return { start, end };
      });
      if (parsed.length > 64 || parsed.some(({ start, end }) => !Number.isSafeInteger(start) || (end !== null && (!Number.isSafeInteger(end) || end < start)))) return null;
      ranges = parsed;
    } else return null;
    target = target.slice(0, index);
  }
  const selector = { raw, ranges };
  const suffix = match[2]!.slice(target.length);
  if (scheme === 'artifact') return /^\d+$/u.test(target) ? { kind: 'artifact', id: target, url: `artifact://${target}`, selector, suffix } : null;
  if (scheme === 'browser-artifact') {
    const parts = target.split('/');
    if (parts.length !== 2) return null;
    let machineId: string, id: string;
    try { machineId = decodeURIComponent(parts[0]!); id = decodeURIComponent(parts[1]!); } catch { return null; }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,255}$/u.test(machineId) || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,255}$/u.test(id)) return null;
    return { kind: 'browser-artifact', machineId, id, url: `browser-artifact://${encodeURIComponent(machineId)}/${encodeURIComponent(id)}`, selector, suffix };
  }
  if (scheme === 'workspace') {
    if (raw || ranges.length) return null;
    const parts = target.split('/');
    if (parts.length !== 1 && parts.length !== 2) return null;
    let decoded: string[];
    try { decoded = parts.map((part) => decodeURIComponent(part)); } catch { return null; }
    if (decoded.some((part) => !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,160}$/u.test(part))) return null;
    if (decoded.length === 1) {
      const workspaceId = decoded[0]!;
      return { kind: 'workspace', projectId: null, workspaceId, url: `workspace://${encodeURIComponent(workspaceId)}`, selector, suffix };
    }
    const [projectId, workspaceId] = decoded as [string, string];
    return { kind: 'workspace', projectId, workspaceId, url: `workspace://${encodeURIComponent(projectId)}/${encodeURIComponent(workspaceId)}`, selector, suffix };
  }
  const pinned = scheme === 'repo' ? /^(.*)@([a-f0-9]{40}|[a-f0-9]{64})$/u.exec(target) : null;
  let parts: string[];
  try { parts = (pinned ? pinned[1]! : target).split('/').map((part) => decodeURIComponent(part)); } catch { return null; }
  if (!parts.length || parts.some((part) => !part || part === '.' || part === '..' || /[\u0000-\u001f\u007f/\\]/u.test(part))) return null;
  if (scheme === 'repo') {
    const commit = pinned ? pinned[2]! : null;
    return { kind: 'repo', path: parts.join('/'), commit, url: `repo://${parts.map(encodeURIComponent).join('/')}${commit ? `@${commit}` : ''}`, selector, suffix };
  }
  const mount = parts[0] === 'base' || parts[0] === 'workspace' || parts[0] === 'workspaces' ? parts.shift()! as 'base' | 'workspace' | 'workspaces' : null;
  const workspaceId = mount === 'workspaces' ? parts.shift() ?? null : null;
  if (!parts.length || (mount === 'workspaces' && !workspaceId)) return null;
  // Encode path components exactly once. Encoded separators never become another mount.
  const path = parts.join('/');
  const encoded = [...(mount ? [mount] : []), ...(workspaceId ? [workspaceId] : []), ...parts].map(encodeURIComponent).join('/');
  return { kind: 'drive', mount, workspaceId, path, url: `drive://${encoded}`, selector, suffix };
}

export function canonicalDriveResourceUrl(resource: Extract<ResourceUri, { kind: 'drive' }>, scope: 'base' | 'workspace'): string {
  return resource.mount ? resource.url : `drive://${scope}/${resource.path.split('/').map(encodeURIComponent).join('/')}`;
}

export function selectResourceText(text: string, selector: ResourceSelector): string {
  if (!selector.ranges.length) return text;
  const lines = text.split('\n');
  return selector.ranges.map(({ start, end }) => lines.slice(start < 0 ? start : start - 1, end ?? undefined).join('\n')).join('\n');
}

const RESOURCE_FRAGMENT = '#gitspace-resource=';
/** A safe same-document URL survives Markdown sanitation without enabling custom browser schemes. */
export function resourceLinkHref(uri: string): string | null {
  return parseResourceUri(uri) ? `${RESOURCE_FRAGMENT}${encodeURIComponent(uri)}` : null;
}

export function resourceUriFromHref(href: string): string | null {
  if (!href.startsWith(RESOURCE_FRAGMENT)) return null;
  try {
    const uri = decodeURIComponent(href.slice(RESOURCE_FRAGMENT.length));
    return parseResourceUri(uri) ? uri : null;
  } catch { return null; }
}

/** A Markdown link or image `reference` as a resource address: one already, or a path relative to the drive or
 * repository file at `base` (the document it is written in), resolved within that drive mount or repository version (a
 * path cannot climb out of it). Null for web, data and in-page references, for folders, and for a relative path
 * without a `base`. */
export function resolveResourceReference(reference: string, base: string | null | undefined): string | null {
  if (parseResourceUri(reference)) return reference;
  const document = base ? parseResourceUri(base) : null;
  if (!document || (document.kind !== 'drive' && document.kind !== 'repo')) return null;
  if (/^[a-z][a-z0-9+.-]*:/iu.test(reference) || reference.startsWith('/') || reference.startsWith('#') || !reference) return null;
  const folder = document.path.split('/').slice(0, -1).map(encodeURIComponent).join('/');
  let path: string;
  try { path = new URL(reference.split(/[?#]/u)[0]!, `https://resource.invalid/${folder ? `${folder}/` : ''}`).pathname.slice(1); } catch { return null; }
  const scope = document.kind === 'drive' ? [document.mount, document.workspaceId].flatMap((part) => part ? [encodeURIComponent(part)] : []) : [];
  const resolved = parseResourceUri(document.kind === 'drive'
    ? `drive://${[...scope, path].join('/')}`
    : `repo://${path}${document.commit ? `@${document.commit}` : ''}`);
  return resolved?.url ?? null;
}

export type ResourcePreviewFrame =
  | { type: 'metadata'; url: string; mediaType: string | null; text: boolean; size: number }
  | { type: 'chunk'; base64: string };

const MEDIA_TYPES: Readonly<Record<string, string>> = {
  md: 'text/markdown', markdown: 'text/markdown', html: 'text/html', htm: 'text/html', json: 'application/json',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  pdf: 'application/pdf', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', m4a: 'audio/mp4', aac: 'audio/aac',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/mp4',
};

/** A drive file's media type by extension; null when the extension is not a known one. */
export function resourceMediaType(path: string): string | null {
  return MEDIA_TYPES[path.split('.').at(-1)?.toLowerCase() ?? ''] ?? null;
}

/** The largest text resource previewed in full; larger text files are downloaded. HTML reports with inline images
 * run to a few MiB. */
export const RESOURCE_TEXT_PREVIEW_BYTES = 4 * 1024 * 1024;

/** Finite byte stream: callers accept the preview only after clean completion. */
export function* createResourcePreview(url: string, bytes: Uint8Array, mediaType: string | null = null): Generator<ResourcePreviewFrame> {
  const resource = parseResourceUri(url);
  if (!resource) throw new Error('Unsupported or unsafe resource URI');
  if (bytes.byteLength > 16 * 1024 * 1024) throw new Error('Resource reads are limited to 16 MiB');
  mediaType ??= resource.kind === 'drive' || resource.kind === 'repo' ? resourceMediaType(resource.path) : 'text/plain';
  const binary = mediaType !== null && (/^(audio|video|image)\//u.test(mediaType) && mediaType !== 'image/svg+xml' || mediaType === 'application/pdf');
  let text: string | null = null;
  if (!binary) {
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { /* Binary preview. */ }
  }
  if (resource.selector.ranges.length) {
    if (text === null) throw new Error('Line selectors require a UTF-8 text resource');
    text = selectResourceText(text, resource.selector);
    bytes = new TextEncoder().encode(text);
  }
  if (resource.selector.raw || resource.selector.ranges.length) mediaType = 'text/plain';
  if (text !== null && bytes.byteLength > RESOURCE_TEXT_PREVIEW_BYTES) throw new Error(`This file is larger than the ${RESOURCE_TEXT_PREVIEW_BYTES / 1024 / 1024} MiB preview limit; download it to read it, or open a line range such as :1-200.`);
  yield { type: 'metadata', url, mediaType, text: text !== null, size: bytes.byteLength };
  // Divisible by three, so each base64 payload is independently decodable.
  for (let offset = 0; offset < bytes.byteLength; offset += 48 * 1024) {
    yield { type: 'chunk', base64: btoa(String.fromCharCode(...bytes.subarray(offset, offset + 48 * 1024))) };
  }
}
