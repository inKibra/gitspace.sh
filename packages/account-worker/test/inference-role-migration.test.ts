import { expect, it } from 'vitest';
import { migratedRoleSettings } from '../src/inference-role-migration.js';

it('moves the custom image role to the Images service and removes the role', () => {
  expect(migratedRoleSettings({ modelRoles: { default: 'anthropic/claude-opus-5-5', image: 'openrouter/black-forest-labs/flux.2-klein-4b' } }))
    .toEqual({ modelRoles: { default: 'anthropic/claude-opus-5-5' }, images: 'openrouter/black-forest-labs/flux.2-klein-4b' });
  // A dotted role goes too; an Images service already chosen stays.
  expect(migratedRoleSettings({ 'modelRoles.default': 'anthropic/claude-opus-5-5', 'modelRoles.image': 'openrouter/black-forest-labs/flux.2-klein-4b', images: 'cloudflare/@cf/black-forest-labs/flux-2-dev' }))
    .toEqual({ 'modelRoles.default': 'anthropic/claude-opus-5-5', images: 'cloudflare/@cf/black-forest-labs/flux-2-dev' });
  // Migrated settings migrate to themselves, so the vault rewrites a profile once.
  const migrated = migratedRoleSettings({ modelRoles: { image: 'openrouter/black-forest-labs/flux.2-klein-4b' } });
  expect(migratedRoleSettings(migrated)).toEqual(migrated);
});

it("names each AI binding service's saved short option by its model id, once", () => {
  const saved = { dictation: 'cloudflare/nova-3', speech: 'cloudflare/aura-2-en:zeus', images: 'cloudflare/flux-1-schnell', decisions: 'cloudflare/jev', search: 'cloudflare/exa' };
  const migrated = migratedRoleSettings(saved);
  expect(migrated).toEqual({ dictation: 'cloudflare/@cf/deepgram/nova-3', speech: 'cloudflare/@cf/deepgram/aura-2-en:zeus', images: 'cloudflare/@cf/black-forest-labs/flux-1-schnell', decisions: 'cloudflare/typesafe/jev', search: 'cloudflare/exa' });
  expect(migratedRoleSettings(migrated)).toEqual(migrated);
  // Other providers' selectors, off, and model ids already named stay.
  const kept = { dictation: 'openai/whisper-1', speech: 'off', images: 'cloudflare/@cf/black-forest-labs/flux-2-dev', decisions: 'openrouter/typesafe/jev-1.14' };
  expect(migratedRoleSettings(kept)).toEqual(kept);
});
