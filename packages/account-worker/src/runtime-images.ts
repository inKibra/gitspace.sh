/**
 * A workspace's images in conversation history are drive blobs in its own scope (`space:<workspaceId>`), named in each
 * image block by a reference (`gs-image:v1:…`, `@gitspace/runtime-core/image-requests`). Content-addressed: the same
 * image stored twice is one object. They are never collected while the workspace lives; deleting the workspace forgets
 * its scope's key (`forgetTenantScope`), which leaves them unreadable on R2 (`TenantStore`).
 *
 * A workspace reads the images of every workspace of its own project (`readsImagesOf`): a conversation copied from
 * another workspace (`importWorkspaceContext`) keeps that workspace's references, and the images stay where they are.
 * It stores only into its own scope, and admits only references naming it.
 *
 * - Clients store images before naming them (`@gitspace/protocol-runtime/image-reference`): a machine through its blob
 *   store, a browser session as it saves a capture. `store` admits a reference only once it found the bytes in this
 *   workspace's scope, and measures its width and height from its header; it stores an inline image (an older
 *   client's, a cloud file read here) and returns its reference. `put` stores an image made here (a chat attachment's
 *   rendition, `chat-attachments.ts`).
 * - `load` returns a stored image's block with its bytes again, for `generate_image`.
 * - Model requests and codemode scripts read images through `ImageReader` (`image-reader.ts`), never here.
 * - `urls` resolves transcript rows' stored images to `<account origin>/images/…`, absolute URLs signed for a window
 *   of whole hours: the same for one image all hour, so transcript content read in parts stays one text, and valid two
 *   to three hours. They need no credentials, so an MCP client fetches them as they are.
 */
import { accountObject } from './account-objects.js';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ImageContent } from '@earendil-works/pi-ai';
import { imageReference, parseImageReference } from '@gitspace/protocol-runtime/image-reference';
import { imageDimensions } from '@gitspace/runtime-core/inference';
import { DriveFiles } from './drive-files.js';
import { serveArtifactGrant } from './artifact-file-url.js';
import { tenantStore } from './tenant-store.js';

const URL_KEY_SCOPE = 'image-url:v1';
const HOUR_MS = 60 * 60_000;
const IMAGE_TYPES: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const IMAGE_PATH = /^\/images\/([A-Za-z0-9._-]{1,128})\/([a-f0-9]{64})\/(0|[1-9][0-9]{0,11})\/(png|jpeg|webp)\/([1-9][0-9]{12})\/([A-Za-z0-9_-]{43})$/u;

/** Enough of an image to find its width and height: a JPEG's frame header can follow its metadata. */
const HEADER_BYTES = 256 * 1024;

/** The reference to a stored image, its width and height read from `header`, its first bytes. */
function measured(workspaceId: string, stored: { sha256: string; size: number }, mimeType: string, header: Uint8Array): string {
  const { width, height } = imageDimensions({ mimeType, data: Buffer.from(header).toString('base64') }) ?? { width: 0, height: 0 };
  return imageReference({ workspaceId, size: stored.size, width, height, sha256: stored.sha256 });
}

/** The workspace images are read for, with its project. */
export interface ImageReading { projectId: string; workspaceId: string }

/**
 * Whether `reading`'s workspace reads the stored images of `workspaceId`: its own, its project's base space (whose id is
 * the project's), or another workspace its project has. Another workspace costs one read of the project's definitions,
 * made before any of that workspace's storage is read: a deleted workspace has no definition, and a read of its scope
 * would make the scope a new key.
 */
export async function readsImagesOf(env: Env, reading: ImageReading, workspaceId: string): Promise<boolean> {
  if (workspaceId === reading.workspaceId || workspaceId === reading.projectId) return true;
  const definition = await accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${reading.projectId}`).getWorkspace(workspaceId);
  return definition !== null && definition.lifecycle !== 'deleting';
}

export interface StoredImages {
  /** Stores image bytes and returns the block naming them. */
  put(mimeType: string, bytes: Uint8Array): Promise<ImageContent>;
  store(image: ImageContent): Promise<ImageContent>;
  load(image: ImageContent): Promise<ImageContent>;
}

/** One workspace's stored images; see the module comment. */
export function storedImages(env: Env, reading: ImageReading): StoredImages {
  const { workspaceId } = reading;
  const files = new DriveFiles(tenantStore(env), env.ACCOUNT_ID);
  const scopeId = `space:${workspaceId}`;
  const put = async (mimeType: string, bytes: Uint8Array): Promise<ImageContent> => {
    const stored = await files.put(scopeId, bytes);
    return { type: 'image', mimeType, data: measured(workspaceId, { sha256: stored.blobHash.slice('sha256:'.length), size: stored.size }, mimeType, bytes.subarray(0, HEADER_BYTES)) };
  };
  return {
    put,
    async store(image) {
      const named = parseImageReference(image.data);
      if (named) {
        if (named.workspaceId !== workspaceId) throw new Error(`Image ${image.data} is not this workspace's`);
        const header = await files.get(scopeId, { blobHash: `sha256:${named.sha256}`, size: named.size }, { offset: 0, length: Math.min(named.size, HEADER_BYTES) });
        if (!header || header.size !== named.size) {
          await header?.body.cancel();
          throw new Error(`Image ${image.data} is not stored`);
        }
        return { ...image, data: measured(workspaceId, named, image.mimeType, await new Response(header.body).bytes()) };
      }
      return put(image.mimeType, Buffer.from(image.data, 'base64'));
    },
    async load(image) {
      const stored = parseImageReference(image.data);
      if (!stored) return image;
      if (!await readsImagesOf(env, reading, stored.workspaceId)) throw new Error(`Image ${image.data} is not in this project`);
      const bytes = await files.bytes(`space:${stored.workspaceId}`, { blobHash: `sha256:${stored.sha256}`, size: stored.size }, stored.size);
      if (!bytes) throw new Error(`Image ${image.data} is not stored`);
      return { ...image, data: Buffer.from(bytes).toString('base64') };
    },
  };
}

export async function createRuntimeImages(env: Env, reading: ImageReading) {
  const urlKey = await accountObject(env.CREDENTIALS, env.ACCOUNT_ID).scopeKey(URL_KEY_SCOPE);
  return {
    ...storedImages(env, reading),
    /** The URL of each of `stored` (`<reference>;<mimeType>`, as a transcript row names a stored image) this workspace
     * reads; one it does not read, or of a type not served, has none and stays as it is. Each workspace named is asked
     * about once. */
    async urls(stored: readonly string[]): Promise<Map<string, string>> {
      const expiresAt = (Math.floor(Date.now() / HOUR_MS) + 3) * HOUR_MS;
      const named = stored.flatMap((item) => {
        const separator = item.lastIndexOf(';');
        const image = parseImageReference(item.slice(0, separator));
        const mimeType = item.slice(separator + 1);
        return image && IMAGE_TYPES[mimeType] ? [{ item, image, mimeType }] : [];
      });
      const workspaces = [...new Set(named.map(({ image }) => image.workspaceId))];
      const read = new Map(await Promise.all(workspaces.map(async (workspaceId): Promise<[string, boolean]> => [workspaceId, await readsImagesOf(env, reading, workspaceId)])));
      return new Map(named.filter(({ image }) => read.get(image.workspaceId)).map(({ item, image, mimeType }) => {
        const path = `/images/${image.workspaceId}/${image.sha256}/${image.size}/${mimeType.slice('image/'.length)}/${expiresAt}`;
        return [item, new URL(`${path}/${createHmac('sha256', urlKey).update(path).digest('base64url')}`, env.ACCOUNT_URL).href];
      }));
    },
  };
}

/** `GET /images/<workspace>/<sha256>/<size>/<type>/<expiresAt>/<signature>`: a stored conversation image. */
export async function serveRuntimeImage(request: Request, env: Env): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  const match = IMAGE_PATH.exec(pathname);
  if (!match) return new Response('Not found', { status: 404 });
  const [, workspaceId, sha256, size, type, expires, mac] = match;
  const key = await accountObject(env.CREDENTIALS, env.ACCOUNT_ID).scopeKey(URL_KEY_SCOPE);
  const expected = createHmac('sha256', key).update(pathname.slice(0, pathname.lastIndexOf('/'))).digest();
  const given = Buffer.from(mac!, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(expected, given)) return new Response('Not found', { status: 404 });
  const expiresAt = Number(expires);
  if (expiresAt <= Date.now()) return new Response('This image link expired; reload the conversation', { status: 404 });
  const mediaType = `image/${type}`;
  return serveArtifactGrant(request, env, { scopeId: `space:${workspaceId}`, hash: `sha256:${sha256}`, size: Number(size), mediaType, name: `image.${IMAGE_TYPES[mediaType]}` }, expiresAt);
}
