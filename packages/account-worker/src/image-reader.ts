import { WorkerEntrypoint } from 'cloudflare:workers';
import { parseImageReference } from '@gitspace/protocol-runtime/image-reference';
import { DriveFiles } from './drive-files.js';
import { readsImagesOf, type ImageReading } from './runtime-images.js';
import { tenantStore } from './tenant-store.js';

export type ImageReaderProps = ImageReading;

/**
 * Stored images for a workspace's inference worker, read straight from the account's storage with the account key, so
 * the bytes never pass through the workspace object. Made per workspace (`ctx.exports.ImageReader({ props })`): it
 * serves the references the workspace its props name reads (`readsImagesOf`: its own and those of its project's other
 * workspaces), and the worker it is handed to cannot change them.
 */
export class ImageReader extends WorkerEntrypoint<Env, ImageReaderProps> {
  read(reference: string): Promise<ReadableStream<Uint8Array>> {
    return readWorkspaceImage(this.env, this.ctx.props, reference);
  }
}

/** One stored image `reading`'s workspace reads; a reference naming a workspace outside its project, or one deleted,
 * is refused before any storage is read. */
export async function readWorkspaceImage(env: Env, reading: ImageReading, reference: string): Promise<ReadableStream<Uint8Array>> {
  const image = parseImageReference(reference);
  if (!image || !await readsImagesOf(env, reading, image.workspaceId)) throw new Error(`Image ${reference} is not in this project`);
  const object = await new DriveFiles(tenantStore(env), env.ACCOUNT_ID).get(`space:${image.workspaceId}`, { blobHash: `sha256:${image.sha256}`, size: image.size });
  if (!object) throw new Error(`Image ${reference} is not stored`);
  return object.body;
}
