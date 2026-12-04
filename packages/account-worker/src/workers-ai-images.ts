/**
 * `generate_image` on the worker's AI binding, for a profile whose Images service is `cloudflare/<model>`: a
 * Text-to-Image model the binding lists, billed to the binding's account. A model takes JSON `{ prompt }` and no input
 * images, the task's format (FLUX.1 [schnell], Leonardo's, a Cell catalog's Bedrock rows), unless `AI_MODEL_FORMATS`
 * says it takes a multipart form: FLUX.2 (`@cf/black-forest-labs/flux-2-*`), passed to the binding as
 * `{ multipart: { body, contentType } }`, `prompt` and up to 4 input images, binary, as `input_image_0` …
 * `input_image_3` (each smaller than 512×512, Cloudflare's notes say). A model answers `{ image }` in base64, or the
 * image's bytes (Leonardo's Phoenix).
 * Width and height are left to the model's defaults (FLUX.2: 1024×768): the tool's arguments carry no size. The image's
 * type is read from its bytes. A model the binding does not offer is refused before it is called.
 */
import type { ImageContent } from '@earendil-works/pi-ai';
import { aiModelFormat } from '@gitspace/protocol/inference';
import { z } from 'zod';
import { aiOffers } from './ai-offer.js';

const ImageAnswer = z.object({ image: z.string() });

/** Runs the binding's `model` (a `cloudflare/<model>` selector's model) and returns its image. The binding's model types
 * name only the ids they were written with: a listed id runs as an unknown model. */
export async function workersAiImage(ai: Ai, model: string, input: { prompt: string; images?: readonly ImageContent[] }, signal?: AbortSignal): Promise<ImageContent> {
  await aiOffers.require(ai, 'images', model);
  const images = input.images ?? [];
  const inputImages = aiModelFormat(model).multipartImages;
  let answer: unknown;
  if (inputImages === undefined) {
    if (images.length) throw new Error(`${model} takes no input images`);
    answer = await ai.run(model, { prompt: input.prompt }, { signal });
  } else {
    if (images.length > inputImages) throw new Error(`${model} takes at most ${inputImages} input images, not ${images.length}`);
    const form = new FormData();
    form.append('prompt', input.prompt);
    images.forEach((image, index) => form.append(`input_image_${index}`, new Blob([Buffer.from(image.data, 'base64')], { type: image.mimeType })));
    // A Response serializes the form and names its boundary in its content type, which the binding needs.
    const encoded = new Response(form);
    const contentType = encoded.headers.get('content-type');
    answer = await ai.run(model, { multipart: { body: encoded.body ?? undefined, ...(contentType ? { contentType } : {}) } }, { signal });
  }
  let produced: string | undefined;
  if (answer instanceof ReadableStream) produced = Buffer.from(await new Response(answer).arrayBuffer()).toString('base64');
  else if (answer instanceof Uint8Array) produced = Buffer.from(answer).toString('base64');
  else produced = ImageAnswer.safeParse(answer).data?.image;
  if (!produced) throw new Error(`${model} returned no image`);
  return { type: 'image', mimeType: imageType(produced, model), data: produced };
}

/** The type of a base64 image, from its first bytes. */
function imageType(base64: string, model: string): string {
  const head = atob(base64.slice(0, 16));
  if (head.startsWith('\x89PNG')) return 'image/png';
  if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'image/webp';
  throw new Error(`${model} returned an image of an unknown type`);
}
