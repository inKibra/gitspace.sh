import { DEFAULT_IMAGE_LIMITS } from '@earendil-works/pi-durable/tools';
import type { Api, Context, ImageContent, Model, TextContent } from '@earendil-works/pi-ai';
import { parseImageReference } from '@gitspace/protocol-runtime/image-reference';
import { imageDataBytes } from './image-requests.js';

/**
 * What a model accepts of images, from pi-ai's per-model `inputLimits` (Opus 5.5: 2000x2000 px, 4.5 MB of base64, 600
 * per request, 32 MiB per request), else pi's defaults, and what GitSpace sends of images held in the request itself.
 * A chat attachment's image is resized to 2000 px and 4.5 MB when it is attached (`account-worker` chat-attachments.ts),
 * the limits every model pi-ai lists states; nothing else is resized: an image over the size limits is replaced by a
 * note saying why, so a single oversized screenshot cannot fail every later turn of a conversation.
 */
export interface ImageLimits {
  maxWidth: number; maxHeight: number; maxBytes: number;
  /** The model's per-request count and size; null when it states no size. */
  maxPerRequest: number; maxRequestBytes: number | null;
  /** Images whose bytes are in the conversation (stored before images became references): the workspace object holds
   * every one it sends. */
  maxInlinePerRequest: number; maxInlineBytes: number;
}

/**
 * GitSpace's ceiling on images held in a request: a workspace object builds each request in its 128 MB isolate, and 26
 * screenshots (15.9 MB of a 17.6 MB request) exhausted it on every attempt. 16 images, or 10 MB of base64, whichever
 * comes first. Stored images (references) are not held: the inference Worker writes them in, so only the model's limits
 * apply to them.
 */
const INLINE_REQUEST_IMAGES = 16;
const INLINE_REQUEST_IMAGE_BYTES = 10 * 1024 * 1024;
/** A model that states no per-request count is sent at most this many. */
const UNSTATED_REQUEST_IMAGES = 16;
/** A subagent's ceiling on held images: up to 4 of them run at once in the same object, each doing one task, so each
 * holds at most 4 images or 4 MB of them (dropped in blocks of 2). */
export const SUBAGENT_REQUEST_IMAGES = 4;
export const SUBAGENT_REQUEST_IMAGE_BYTES = 4 * 1024 * 1024;

export function imageLimits(model: Pick<Model<Api>, 'inputLimits'> | undefined): ImageLimits {
  const images = model?.inputLimits?.images;
  return {
    maxWidth: images?.resize?.maxWidth ?? DEFAULT_IMAGE_LIMITS.maxWidth,
    maxHeight: images?.resize?.maxHeight ?? DEFAULT_IMAGE_LIMITS.maxHeight,
    maxBytes: images?.resize?.maxBytes ?? DEFAULT_IMAGE_LIMITS.maxBytes,
    maxPerRequest: images?.maxPerRequest ?? UNSTATED_REQUEST_IMAGES,
    maxRequestBytes: model?.inputLimits?.maxRequestBytes ?? null,
    maxInlinePerRequest: INLINE_REQUEST_IMAGES,
    maxInlineBytes: INLINE_REQUEST_IMAGE_BYTES,
  };
}

/** Enough base64 for any header this reads; a JPEG whose frame header lies beyond it is decoded whole. */
const HEADER_BASE64 = 65_536;
/** Image data a provider can decode: base64, as every one of them expects. */
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/u;

/** The width and height an image declares in its header, without decoding it; null when it cannot be read. */
export function imageDimensions(image: Pick<ImageContent, 'data' | 'mimeType'>): { width: number; height: number } | null {
  const read = (length: number) => { try { return Uint8Array.from(atob(image.data.slice(0, length)), character => character.charCodeAt(0)); } catch { return null; } };
  const head = read(HEADER_BASE64);
  if (!head) return null;
  const at16 = (bytes: Uint8Array, offset: number) => (bytes[offset]! << 8) | bytes[offset + 1]!;
  if (image.mimeType === 'image/png' && head.length >= 24) return { width: new DataView(head.buffer).getUint32(16), height: new DataView(head.buffer).getUint32(20) };
  if (image.mimeType === 'image/gif' && head.length >= 10) return { width: head[6]! | (head[7]! << 8), height: head[8]! | (head[9]! << 8) };
  if (image.mimeType === 'image/webp' && head.length >= 30) {
    const chunk = String.fromCharCode(...head.subarray(12, 16));
    if (chunk === 'VP8 ') return { width: (head[26]! | (head[27]! << 8)) & 0x3fff, height: (head[28]! | (head[29]! << 8)) & 0x3fff };
    if (chunk === 'VP8L') return { width: 1 + (((head[22]! & 0x3f) << 8) | head[21]!), height: 1 + (((head[24]! & 0x0f) << 10) | (head[23]! << 2) | ((head[22]! & 0xc0) >> 6)) };
    if (chunk === 'VP8X') return { width: 1 + (head[24]! | (head[25]! << 8) | (head[26]! << 16)), height: 1 + (head[27]! | (head[28]! << 8) | (head[29]! << 16)) };
    return null;
  }
  if (image.mimeType !== 'image/jpeg') return null;
  // The first start-of-frame segment (SOF0–SOF15 except DHT, JPG and DAC) carries the size.
  for (const bytes of [head, image.data.length > HEADER_BASE64 ? read(image.data.length) : null]) {
    if (!bytes) continue;
    let offset = 2;
    while (offset + 9 <= bytes.length) {
      if (bytes[offset] !== 0xff) break;
      const marker = bytes[offset + 1]!;
      if (marker === 0xff) { offset++; continue; }
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { width: at16(bytes, offset + 7), height: at16(bytes, offset + 5) };
      offset += 2 + at16(bytes, offset + 2);
    }
  }
  return null;
}

const megabytes = (bytes: number) => `${(bytes / 1_048_576).toFixed(1)} MB`;

/** Why an image cannot be sent to a model with `limits`, or null when it can. A stored image's size and dimensions are
 * its reference's. */
export function imageRefusal(image: Pick<ImageContent, 'data' | 'mimeType'>, limits: ImageLimits): string | null {
  const bytes = imageDataBytes(image.data);
  if (bytes > limits.maxBytes) return `${megabytes(bytes)}, more than the ${megabytes(limits.maxBytes)} the model accepts`;
  const reference = parseImageReference(image.data);
  // Images stored before references existed (`blob:sha256:…`) are neither: a provider decoding one fails the whole turn.
  if (!reference && !BASE64.test(image.data)) return 'stored in a form that can no longer be sent';
  const size = reference ? reference.width > 0 && reference.height > 0 ? reference : null : imageDimensions(image);
  if (!size) return null;
  if (size.width > limits.maxWidth || size.height > limits.maxHeight) return `${size.width}x${size.height}, larger than the ${limits.maxWidth}x${limits.maxHeight} the model accepts`;
  return null;
}

/** A tool's result content with every image the model cannot take replaced by a note, so the image never enters history. */
export function admitToolImages<T extends TextContent | ImageContent>(content: readonly T[], limits: ImageLimits): Array<T | TextContent> {
  return content.map(item => {
    if (item.type !== 'image') return item;
    const refusal = imageRefusal(item, limits);
    return refusal === null ? item : { type: 'text', text: `[Image not shown: it is ${refusal}. Crop it, capture only the visible viewport, or describe what you need from it.]` };
  });
}

/**
 * The request to send, fitted to its image limits: an image over the size limits becomes a note; past the per-request
 * count or byte budget (the model's for every image, GitSpace's for images held in the request), the oldest images
 * become notes in blocks of half the held-image count limit, so the omitted set (and the prompt cache before it)
 * changes once per block rather than on every turn. Stored history is unchanged; only what is sent differs.
 */
export function fitRequestImages(context: Context, limits: ImageLimits): Context {
  type Located = { message: number; part: number; bytes: number; held: boolean };
  const images: Located[] = [];
  const refusals = new Map<string, string>();
  let textBytes = 0;
  context.messages.forEach((message, index) => {
    if (message.role !== 'user' && message.role !== 'toolResult') return;
    if (typeof message.content === 'string') { textBytes += message.content.length; return; }
    message.content.forEach((part, partIndex) => {
      if (part.type === 'text') { textBytes += part.text.length; return; }
      const refusal = imageRefusal(part, limits);
      if (refusal !== null) refusals.set(`${index}:${partIndex}`, `[Image not shown: it is ${refusal}.]`);
      else images.push({ message: index, part: partIndex, bytes: imageDataBytes(part.data), held: parseImageReference(part.data) === null });
    });
  });
  const block = Math.max(1, Math.floor(limits.maxInlinePerRequest / 2));
  // Kept images are the newest; the model's request budget counts text too, as the request does.
  const budget = limits.maxRequestBytes === null ? Infinity : limits.maxRequestBytes - textBytes;
  const fits = (kept: readonly Located[]) => {
    const held = kept.filter(image => image.held);
    return kept.length <= limits.maxPerRequest && held.length <= limits.maxInlinePerRequest
      && held.reduce((total, image) => total + image.bytes, 0) <= limits.maxInlineBytes
      && kept.reduce((total, image) => total + image.bytes, 0) <= budget;
  };
  // The newest image is always sent: it alone is within `maxBytes`, below every budget.
  let omitted = 0;
  while (omitted < images.length - 1 && !fits(images.slice(omitted))) omitted = Math.min(images.length - 1, omitted + block);
  for (const image of images.slice(0, omitted)) refusals.set(`${image.message}:${image.part}`, '[Image not shown: older images were left out to keep this request within its image limits. Capture it again if you need it.]');
  if (refusals.size === 0) return context;
  return {
    ...context,
    messages: context.messages.map((message, index) => {
      if ((message.role !== 'user' && message.role !== 'toolResult') || typeof message.content === 'string') return message;
      if (!message.content.some((_part, partIndex) => refusals.has(`${index}:${partIndex}`))) return message;
      const content = message.content.map((part, partIndex): TextContent | ImageContent => {
        const note = refusals.get(`${index}:${partIndex}`);
        return note === undefined ? part : { type: 'text', text: note };
      });
      return { ...message, content };
    }),
  };
}

/**
 * The request to send, without the stored images whose workspace is gone: a conversation copied from another workspace
 * names that workspace's images, which become unreadable when it is deleted. Each image of a workspace `reads` refuses
 * becomes a note; `reads` is asked once per workspace named. An image of a workspace it allows is sent as it is, so a
 * read of it that fails still fails the request. Stored history is unchanged.
 */
export async function omitLostImages(context: Context, reads: (workspaceId: string) => Promise<boolean>): Promise<Context> {
  const named = new Set<string>();
  for (const message of context.messages) {
    if ((message.role !== 'user' && message.role !== 'toolResult') || typeof message.content === 'string') continue;
    for (const part of message.content) {
      const workspaceId = part.type === 'image' ? parseImageReference(part.data)?.workspaceId : undefined;
      if (workspaceId !== undefined) named.add(workspaceId);
    }
  }
  const lost = new Set<string>();
  await Promise.all([...named].map(async (workspaceId) => { if (!await reads(workspaceId)) lost.add(workspaceId); }));
  if (lost.size === 0) return context;
  return {
    ...context,
    messages: context.messages.map((message) => {
      if ((message.role !== 'user' && message.role !== 'toolResult') || typeof message.content === 'string') return message;
      const content = message.content.map((part): TextContent | ImageContent => {
        const workspaceId = part.type === 'image' ? parseImageReference(part.data)?.workspaceId : undefined;
        return workspaceId !== undefined && lost.has(workspaceId) ? { type: 'text', text: '[Image not shown: it is no longer stored, because the workspace that held it was deleted.]' } : part;
      });
      return { ...message, content };
    }),
  };
}
