import { cloudflareServiceModel, defaultServiceSelector, type AiService, type AiServices } from '@gitspace/protocol/inference';
import type { ModelOption } from './ModelCombobox.js';

/** Parts of a model's id that aren't said the way they are written. */
const SPELLED: Readonly<Record<string, string>> = { en: 'English', es: 'Spanish', gpt: 'GPT' };

/** A service model's name, for people: "Aura 2 English" for `@cf/deepgram/aura-2-en`. `label`, what the server calls it,
 * counts when it is a name; the catalog's are mostly ids. A model of another vendor keeps its service (`polly/generative`
 * is "Polly Generative"). */
export function serviceModelName(model: string, label = model): string {
  if (label !== model && !label.includes('/')) return label;
  const id = (model.startsWith('@cf/') ? model.slice(model.lastIndexOf('/') + 1) : model).replace(/^amazon\./u, '').replace(/:\d+$/u, '');
  // Black Forest Labs writes its own: FLUX.2 klein 9B.
  const flux = /^flux-(\d+)-(.+)$/u.exec(id);
  const words = (flux?.[2] ?? id).split(/[-/]/u).map((word) => SPELLED[word] ?? (/^\d+b$/u.test(word) ? word.toUpperCase() : flux || /^v\d/u.test(word) ? word : `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`));
  return [...(flux ? [`FLUX.${flux[1]}`] : []), ...words].join(' ');
}

/** A service's models on the install's AI binding as picker choices, `cloudflare/<model>` (speech: the model, without
 * its voice), by name (dictation: as you speak, or after you stop), then the models it refuses, not choosable, with why;
 * before the binding has answered, the service's default alone. */
export function aiServiceOptions(service: AiService, ai: AiServices | null): ModelOption[] {
  if (!ai) {
    const model = cloudflareServiceModel(service, defaultServiceSelector(service, null));
    return model === null ? [] : [{ value: `cloudflare/${model}`, label: `${serviceModelName(model)} · Cloudflare` }];
  }
  const offered = ai[service].models.map((entry) => ({ value: `cloudflare/${entry.model}`, label: `${serviceModelName(entry.model, entry.label)}${service === 'dictation' ? entry.live ? ', as you speak' : ', after you stop' : ''} · Cloudflare` }));
  return [...offered, ...ai[service].refused.map((entry) => ({ value: `cloudflare/${entry.model}`, label: serviceModelName(entry.model), unavailable: `not available: ${entry.reason}`, disabled: true }))];
}
