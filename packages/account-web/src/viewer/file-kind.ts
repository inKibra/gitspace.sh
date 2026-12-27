// What a file is to the viewer, from its media type, or from its name where the type says too little.
import { resourceMediaType } from '@gitspace/protocol/resource-uri';

export type FileKind = 'page' | 'markdown' | 'table' | 'json' | 'drawing' | 'picture' | 'video' | 'sound' | 'pdf' | 'text' | 'other';

/** The kinds drawn from their source, which the viewer shows either way. */
const DRAWN: Partial<Record<FileKind, true>> = { page: true, markdown: true, table: true, json: true, drawing: true };
/** Media types that say nothing about what the file is. */
const VAGUE: Readonly<Record<string, true>> = { '': true, 'text/plain': true, 'application/octet-stream': true };
const BY_EXTENSION: Readonly<Record<string, FileKind>> = { md: 'markdown', markdown: 'markdown', csv: 'table', tsv: 'table', json: 'json', geojson: 'json', mmd: 'drawing', mermaid: 'drawing', htm: 'page', html: 'page' };
const BY_TYPE: Readonly<Record<string, FileKind>> = { 'text/html': 'page', 'text/markdown': 'markdown', 'text/csv': 'table', 'text/tab-separated-values': 'table', 'application/json': 'json', 'text/vnd.mermaid': 'drawing', 'application/pdf': 'pdf' };

export function extensionOf(name: string): string {
  return name.split('/').at(-1)?.split('.').slice(1).at(-1)?.toLowerCase() ?? '';
}

/** `text`: whether the file's bytes are text the viewer holds. */
export function fileKind(name: string, mediaType: string | null, text: boolean): FileKind {
  const named = mediaType?.split(';')[0]?.trim().toLowerCase() ?? '';
  const type = VAGUE[named] ? resourceMediaType(name) ?? named : named;
  if (type.startsWith('image/')) return 'picture';
  if (type.startsWith('video/')) return 'video';
  if (type.startsWith('audio/')) return 'sound';
  if (type === 'application/pdf') return 'pdf';
  if (!text) return 'other';
  return BY_TYPE[type] ?? BY_EXTENSION[extensionOf(name)] ?? 'text';
}

/** Whether the viewer can show the file both drawn and as its source. An SVG is a picture with a source. */
export function hasSource(kind: FileKind, text: boolean): boolean {
  return text && (DRAWN[kind] === true || kind === 'picture');
}
