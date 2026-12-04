import { imagesSelectorSchema, inferenceSettingSection, parseModelRoleSelector, parseServiceSelector, parseSpeechSelector } from '@gitspace/protocol/inference';
import type { RuntimeSettingValue } from '@gitspace/protocol';

const RENAMED_MODEL_ROLES: Readonly<Record<string, string>> = { slow: 'deep', smol: 'fast' };
function renamedRoleAlias(value: RuntimeSettingValue): RuntimeSettingValue {
  if (typeof value === 'string') return value.replace(/^(pi\/|@)(slow|smol)(?=$|:)/u, (_match, prefix: string, role: string) => `${prefix}${RENAMED_MODEL_ROLES[role]}`);
  return Array.isArray(value) ? value.map(renamedRoleAlias) : value;
}
/** The AI binding's model each `cloudflare/<option>` a service saved before services named models by id stood for. */
const LEGACY_CLOUDFLARE_MODELS: Readonly<Record<string, string>> = {
  'nova-3': '@cf/deepgram/nova-3', whisper: '@cf/openai/whisper-large-v3-turbo', 'aura-2-en': '@cf/deepgram/aura-2-en',
  'flux-2-klein-9b': '@cf/black-forest-labs/flux-2-klein-9b', 'flux-2-klein-4b': '@cf/black-forest-labs/flux-2-klein-4b',
  'flux-2-dev': '@cf/black-forest-labs/flux-2-dev', 'flux-1-schnell': '@cf/black-forest-labs/flux-1-schnell',
  'clef-flash': '@cf/cloudflare/clef-flash', clef: '@cf/cloudflare/clef', jev: 'typesafe/jev',
};
/** `value` of the service `path` with a saved `cloudflare/<option>` as `cloudflare/<model id>`, speech keeping its voice. */
function namedServiceModel(path: string, value: RuntimeSettingValue): RuntimeSettingValue {
  if (typeof value !== 'string') return value;
  if (path === 'speech') {
    const speech = parseSpeechSelector(value);
    return speech?.provider === 'cloudflare' && Object.hasOwn(LEGACY_CLOUDFLARE_MODELS, speech.model) ? `cloudflare/${LEGACY_CLOUDFLARE_MODELS[speech.model]}:${speech.voice}` : value;
  }
  const selector = parseServiceSelector(value);
  return (path === 'dictation' || path === 'images' || path === 'decisions') && selector?.provider === 'cloudflare' && Object.hasOwn(LEGACY_CLOUDFLARE_MODELS, selector.id) ? `cloudflare/${LEGACY_CLOUDFLARE_MODELS[selector.id]}` : value;
}
/** Drops settings no profile owns any more, renames Thinking/Fast roles (an explicitly set new name wins), moves the
 * OMP `vision` role to the Vision fallback setting and the custom `image` role to the Images service, and names each AI
 * binding service's saved `cloudflare/<option>` by its model id. */
export function migratedRoleSettings(settings: Record<string, RuntimeSettingValue>): Record<string, RuntimeSettingValue> {
  const migrated: Record<string, RuntimeSettingValue> = {};
  const renamed: Array<[string, RuntimeSettingValue]> = [];
  for (const [path, value] of Object.entries(settings)) {
    if (!inferenceSettingSection(path)) continue;
    const role = /^modelRoles\.(.+)$/u.exec(path)?.[1];
    if (role !== undefined && RENAMED_MODEL_ROLES[role]) { renamed.push([`modelRoles.${RENAMED_MODEL_ROLES[role]}`, renamedRoleAlias(value)]); continue; }
    if (path === 'modelRoles' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const roles: Record<string, RuntimeSettingValue> = {};
      for (const [name, model] of Object.entries(value)) if (!RENAMED_MODEL_ROLES[name] && model !== undefined) roles[name] = renamedRoleAlias(model);
      for (const [name, model] of Object.entries(value)) if (RENAMED_MODEL_ROLES[name] && model !== undefined) roles[RENAMED_MODEL_ROLES[name]] ??= renamedRoleAlias(model);
      migrated[path] = roles;
      continue;
    }
    migrated[path] = namedServiceModel(path, renamedRoleAlias(value));
  }
  for (const [path, value] of renamed) migrated[path] ??= value;
  const vision = movedRole(migrated, 'vision');
  if (typeof vision === 'string') migrated.visionFallback ??= vision;
  const image = movedRole(migrated, 'image');
  // The Images service takes `provider/model` with no thinking level; a role naming a pattern or role is dropped.
  const images = image === undefined ? undefined : parseModelRoleSelector(image).selector;
  if (images !== undefined && imagesSelectorSchema.safeParse(images).success) migrated.images ??= images;
  return migrated;
}

/** Removes `role` from `migrated`'s model roles and returns its first model selector, not a `pi/` alias. */
function movedRole(migrated: Record<string, RuntimeSettingValue>, role: string): string | undefined {
  const roles = migrated.modelRoles;
  const value = migrated[`modelRoles.${role}`] ?? (roles !== null && typeof roles === 'object' && !Array.isArray(roles) ? roles[role] : undefined);
  if (value === undefined) return undefined;
  delete migrated[`modelRoles.${role}`];
  if (roles !== null && typeof roles === 'object' && !Array.isArray(roles)) { const { [role]: _moved, ...others } = roles; migrated.modelRoles = others; }
  const selector = Array.isArray(value) ? value.find(item => typeof item === 'string' && !item.startsWith('pi/')) : value;
  return typeof selector === 'string' && selector && !selector.startsWith('pi/') ? selector : undefined;
}
