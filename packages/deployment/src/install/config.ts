import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, normalize } from 'node:path';
import { z } from 'zod';
import { cloudImageReferenceSchema } from '@gitspace/protocol/cloud-image';
import { tenantIdSchema } from '@gitspace/protocol/deployment';
import { accountHostname, accountUrl, GitSpaceDomainsSchema, isInstallHandle, relayHostname, relayUrl, type GitSpaceDomains } from '@gitspace/protocol-environment/domains';

/**
 * `gitspace.install.json`: one direct install of GitSpace, an account that runs on its operator's own Workers (plain
 * Cloudflare, or Cell through its wrangler support) with no GitSpace platform. The kit (`install-cli.ts`) builds its
 * wrangler projects from this and a clean checkout. Secrets are not here: they are in the operator's secrets file.
 */

/** The sandbox image an install runs when its config names none: GitSpace's own Dockerfile, which `build` builds. */
export const DEFAULT_SANDBOX_DOCKERFILE = 'packages/sandbox-worker/Dockerfile';

/** Whether `path` names a Dockerfile inside the checkout: relative, never leaving it, and named `Dockerfile`. */
export function isCheckoutDockerfile(path: string): boolean {
  return !isAbsolute(path) && !normalize(path).split('/').includes('..') && /(?:^|\/)Dockerfile$/u.test(path);
}

/** A Worker script name: the account's Durable Object data lives under it, so it is kept across deploys. */
const scriptNameSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/u, 'A Worker name is up to 63 lowercase letters, digits, - and _');
const bucketNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u, 'An R2 bucket name is 3 to 63 lowercase letters, digits and -');
/** A var or secret the account Worker is given. Nothing `PLATFORM_*`: a direct install has no platform, and the account
 * chooses its host by whether `PLATFORM_URL` and `PLATFORM_TOKEN` are bound. */
const bindingNameSchema = z.string()
  .regex(/^[A-Z][A-Z0-9_]*$/u, 'A var or secret name is uppercase letters, digits and _')
  .refine(name => !name.startsWith('PLATFORM_'), 'A direct install binds nothing named PLATFORM_*');
/** The account's root public key: 32 bytes of Ed25519, base64 as `keygen` prints it. */
const rootPublicKeySchema = z.string().refine(key => {
  const bytes = Buffer.from(key, 'base64');
  return bytes.byteLength === 32 && bytes.toString('base64') === key;
}, 'rootPublicKey is the base64 Ed25519 public key `install-cli keygen` prints');
/** At most 30 characters. `tenantIdSchema` refuses the labels GitSpace keeps for its own hosts, `www` among them: the
 * account Worker serves no other handle at `<handle>.<account domain>`. */
const handleSchema = tenantIdSchema.refine(handle => handle.length <= 30, 'An account handle is at most 30 characters');

export const InstallConfigSchema = z.object({
  /** `TENANT_ID` and `RELAY_NAME`. */
  handle: handleSchema,
  /** `AUTH_PUBLIC_KEY`; `ACCOUNT_ID` is derived from it (`accountIdOf`). */
  rootPublicKey: rootPublicKeySchema,
  /** `ACCOUNT_DOMAIN` and `SERVICE_DOMAIN`. On one domain, the relay is `<handle>-relay.<domain>`. */
  domains: GitSpaceDomainsSchema,
  /** Whether the account Worker takes the zone route `*--<handle>-srv.<service domain>/*` for hosted services. */
  hostedServices: z.boolean().default(true),
  /** Script names, kept across deploys: Durable Object data lives under them. */
  scripts: z.object({ account: scriptNameSchema, sandbox: scriptNameSchema, channel: scriptNameSchema }).strict(),
  /** `blobs`: the account's R2 bucket (`DATA`, `BLOBS`, `STORAGE_BUCKET`); `channel`: the release channel's (`CHANNEL`). */
  buckets: z.object({ blobs: bucketNameSchema, channel: bucketNameSchema }).strict(),
  /** The account's Artifacts namespace; `gsp-<account id>` when unset, as GitSpace's platform names it. */
  artifactsNamespace: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/u).optional(),
  sandbox: z.object({
    /** A Dockerfile in the checkout, which `build` builds, or a registry image pinned by digest. */
    image: z.string().refine(image => cloudImageReferenceSchema.safeParse(image).success || isCheckoutDockerfile(image), 'sandbox.image is a Dockerfile path inside the checkout or a registry image pinned with @sha256').default(DEFAULT_SANDBOX_DOCKERFILE),
    instanceType: z.string().min(1).default('standard-1'),
    maxInstances: z.number().int().positive().default(20),
  }).strict(),
  /** Where `deploy` writes the channel's objects (S3 API). The two keys are names in the secrets file. */
  channel: z.object({
    endpoint: z.url(),
    region: z.string().min(1).default('auto'),
    accessKeyIdSecret: z.string().min(1),
    secretAccessKeySecret: z.string().min(1),
  }).strict(),
  /** Plain vars added to the account Worker. A name the release already binds is refused. */
  vars: z.record(bindingNameSchema, z.string()).default({}),
  /** Names copied from the secrets file to the account Worker as secrets. */
  secrets: z.array(bindingNameSchema).default([]),
  /** Whether the runtime refuses Durable Object names past Cell's key limit (`CELL_OBJECT_KEYS`): `true` on inkibra
   * Cell. It decides under which name a long-named workspace's record is kept, so it is set before the first deploy and
   * stays as it is. */
  cellObjectKeys: z.boolean().default(false),
  /** The wrangler command the kit runs: `bunx wrangler` on Cloudflare, Cell's own under Cell. */
  wrangler: z.string().min(1).default('bunx wrangler'),
}).strict().superRefine((config, context) => {
  if (!isInstallHandle(config.domains, config.handle)) context.addIssue({ code: 'custom', path: ['handle'], message: `${config.handle} names a relay or a hosted service on an install with one domain: it may not end in -relay or hold --` });
  if (config.scripts.sandbox === config.scripts.account || config.scripts.sandbox === config.scripts.channel) context.addIssue({ code: 'custom', path: ['scripts', 'sandbox'], message: 'The sandbox Worker is a script of its own' });
  if (new Set(config.secrets).size !== config.secrets.length) context.addIssue({ code: 'custom', path: ['secrets'], message: 'A secret is named twice' });
  for (const name of config.secrets) if (name in config.vars) context.addIssue({ code: 'custom', path: ['secrets'], message: `${name} is both a var and a secret` });
});
export type InstallConfig = z.infer<typeof InstallConfigSchema>;

/** Reads and checks `gitspace.install.json`. */
export async function readInstallConfig(path: string): Promise<InstallConfig> {
  const parsed = InstallConfigSchema.safeParse(JSON.parse(await readFile(path, 'utf8')));
  if (!parsed.success) throw new Error(`${path} is not a valid install config:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** An account's id: `u-` and the first 16 bytes of sha256 over its root public key, in hex (as the platform derives it). */
export function accountIdOf(rootPublicKey: string): string {
  return `u-${createHash('sha256').update(Buffer.from(rootPublicKey, 'base64')).digest('hex').slice(0, 32)}`;
}

/** What the install's config determines beyond itself: the account's id, Artifacts namespace, hostnames and URLs. */
export type InstallIdentity = {
  accountId: string;
  artifactsNamespace: string;
  domains: GitSpaceDomains;
  accountHostname: string;
  relayHostname: string;
  accountUrl: string;
  relayUrl: string;
};
export function installIdentity(config: InstallConfig): InstallIdentity {
  const accountId = accountIdOf(config.rootPublicKey);
  return {
    accountId,
    artifactsNamespace: config.artifactsNamespace ?? `gsp-${accountId}`,
    domains: config.domains,
    accountHostname: accountHostname(config.domains, config.handle),
    relayHostname: relayHostname(config.domains, config.handle),
    accountUrl: accountUrl(config.domains, config.handle),
    relayUrl: relayUrl(config.domains, config.handle),
  };
}
