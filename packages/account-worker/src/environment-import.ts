// The Environment's import (docs/ENVIRONMENT-DESIGN.md §8, environment map §4g): what the project's first repository
// declares at its base branch, read from GitSpace's cloud copy, as one proposal. Instructions text, browser origins, the
// command environment and the signed-caller routes of `.gitspace/services.json` go into the proposal's snapshot. Checks,
// setup scripts, values and secret names are inert suggestions shown with it: nothing is made from them.
import { z } from 'zod';
import { artifactsProjectRepository, type ArtifactsRepositoryReader } from '@gitspace/runtime-workspace-do';
import { deriveLifecycleExecutions, loadEnvironmentBundle, parseEnvironmentBundleJson, parseServiceIngressContent, serviceIngressContent, type EnvironmentBundle, type LifecycleExecution, type ServiceIngressGroup } from '@gitspace/protocol-environment';
import type { ProjectRepository } from '@gitspace/protocol';
import type { EnvironmentImport, EnvironmentSnapshot } from '@gitspace/protocol/environment-revisions';
import { lifecycleScripts, treeFiles } from './cloud-environment.js';

/** What an import read: a proposal to make, or nothing at `commit`. */
export type EnvironmentImportRead =
  | { kind: 'found'; snapshot: EnvironmentSnapshot; summary: string; imported: EnvironmentImport }
  | { kind: 'nothing'; commit: string };

/** The cloud reads an import makes; `ArtifactsCodeStore` is one. */
export interface ImportCode {
  resolveRef(repository: string, ref: string): Promise<string | null>;
  reader(repository: string): Pick<ArtifactsRepositoryReader, 'readTree' | 'readBlob' | 'close'> & { readCommit(oid: string): Promise<Pick<ArtifactsCommitMetadata, 'treeHash'> | null> };
}

const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md'] as const;

/** `.gitspace/services.json` as the Services section reads it; anything else in it is not shown. */
const ServicesListSchema = z.looseObject({
  services: z.array(z.looseObject({
    name: z.string(),
    command: z.string(),
    args: z.array(z.string()).optional(),
    ports: z.array(z.looseObject({ name: z.string() })).optional(),
  })),
});

function servicesSection(source: string): string | null {
  let value: unknown;
  try { value = JSON.parse(source); } catch { return null; }
  const parsed = ServicesListSchema.safeParse(value);
  if (!parsed.success || parsed.data.services.length === 0) return null;
  const lines = parsed.data.services.map((service) => {
    const ports = service.ports?.length ? ` (ports: ${service.ports.map((port) => port.name).join(', ')})` : '';
    return `- ${service.name}: \`${[service.command, ...service.args ?? []].join(' ')}\`${ports}`;
  });
  return `## Services from .gitspace/services.json\n\n${lines.join('\n')}`;
}

/** The ingress routes of `.gitspace/services.json` as Signed callers, each service's ports in the order the file lists
 * them, so each port's workspace URL keeps its name. */
function signedCallersOf(source: string): ServiceIngressGroup[] {
  const content = serviceIngressContent(source);
  if (content === null) return [];
  const listed = ServicesListSchema.safeParse(JSON.parse(source));
  const services = listed.success ? listed.data.services : [];
  const at = (group: ServiceIngressGroup) => {
    const service = services.findIndex((item) => item.name === group.service);
    return [service, services[service]?.ports?.findIndex((port) => port.name === group.port) ?? 0] as const;
  };
  return parseServiceIngressContent(content).sort((left, right) => {
    const [leftService, leftPort] = at(left);
    const [rightService, rightPort] = at(right);
    return leftService - rightService || leftPort - rightPort;
  });
}

/**
 * Reads `AGENTS.md`, `CLAUDE.md` and `.gitspace/` (`bundle.json`, `lifecycle/`, `services.json`) at the base branch of
 * the project's first repository. Another repository is listed as not read. Fails when the cloud holds no copy of that
 * branch.
 */
export async function readEnvironmentImport(input: {
  code: ImportCode;
  projectId: string;
  projectName: string;
  repositories: readonly ProjectRepository[];
}): Promise<EnvironmentImportRead> {
  const [first, ...others] = input.repositories;
  if (!first) throw new Error(`${input.projectName} has no repository to import from`);
  const label = first.url ?? first.path;
  const branch = first.baseBranch;
  const repository = artifactsProjectRepository(input.projectId);
  const commit = await input.code.resolveRef(repository, `refs/heads/${branch}`);
  if (commit === null) throw new Error(`GitSpace holds no copy of ${label} at ${branch} yet, so there is nothing to import. Import again once the project’s repository is in GitSpace.`);
  const reader = input.code.reader(repository);
  try {
    const head = await reader.readCommit(commit);
    if (head === null) throw new Error(`Commit ${commit} of ${label} is missing from GitSpace`);
    const files = treeFiles(reader, head.treeHash);
    const skipped: EnvironmentImport['skipped'] = others.map((other) => ({ what: other.url ?? other.path, why: 'Only the first repository is imported' }));
    const read: string[] = [];
    const sections: string[] = [];
    for (const file of INSTRUCTION_FILES) {
      const text = (await files.text(file))?.trim();
      if (!text) continue;
      read.push(file);
      sections.push(`## From ${file} in ${label}\n\n${text}`);
    }
    const bundleSource = await files.text('.gitspace/bundle.json');
    let bundle: EnvironmentBundle | null = null;
    if (bundleSource !== null) {
      read.push('.gitspace/bundle.json');
      try { bundle = parseEnvironmentBundleJson(bundleSource); }
      catch (error) { skipped.push({ what: '.gitspace/bundle.json', why: error instanceof Error ? error.message : String(error) }); }
    }
    const base = bundle?.profiles.base;
    if (base?.notes?.trim()) sections.push(`## Notes from .gitspace/bundle.json\n\n${base.notes.trim()}`);
    for (const name of Object.keys(bundle?.profiles ?? {})) if (name !== 'base') skipped.push({ what: `.gitspace/bundle.json profile ${name}`, why: 'Only the base profile is imported' });
    const servicesSource = await files.text('.gitspace/services.json');
    let signedCallers: ServiceIngressGroup[] = [];
    if (servicesSource !== null) {
      read.push('.gitspace/services.json');
      const section = servicesSection(servicesSource);
      if (section) sections.push(section);
      try { signedCallers = signedCallersOf(servicesSource); }
      catch (error) { skipped.push({ what: '.gitspace/services.json ingress', why: error instanceof Error ? error.message : String(error) }); }
    }
    let executions: LifecycleExecution[] = [];
    try {
      executions = await deriveLifecycleExecutions({
        bundle: bundle ?? loadEnvironmentBundle({ version: 1, defaultProfile: 'base', profiles: { base: {} } }), selectedProfile: 'base',
        ...lifecycleScripts(files), services: async () => null, signedCallers: null,
      });
    } catch (error) { skipped.push({ what: '.gitspace/lifecycle', why: error instanceof Error ? error.message : String(error) }); }
    const scripts: EnvironmentImport['scripts'] = [];
    for (const execution of executions) {
      if (execution.kind !== 'script' || execution.phase === null || execution.fileName === null) continue;
      if (execution.phase.startsWith('cloud/')) skipped.push({ what: execution.command, why: 'Cloud scripts are not imported' });
      else scripts.push({ phase: execution.phase, fileName: execution.fileName, content: execution.content });
    }
    if (executions.some((execution) => execution.kind === 'script')) read.push('.gitspace/lifecycle');
    if (read.length === 0) return { kind: 'nothing', commit };
    const several = input.repositories.length > 1 ? `, the first of its ${input.repositories.length} repositories` : '';
    const instructions = [`# How to work on ${input.projectName}`, `Imported once from ${label}${several}, at ${branch}. Edit it here; later changes to those files are not imported again.`, ...sections].join('\n\n');
    return {
      kind: 'found',
      summary: `Imported from ${label}${several}`,
      snapshot: { instructions, profiles: [], browser: { origins: bundle?.browser.origins ?? [] }, ...bundle?.terminal ? { terminal: bundle.terminal } : {}, ...signedCallers.length ? { signedCallers } : {} },
      imported: {
        repository: label, branch, commit, files: read,
        checks: executions.flatMap((execution) => execution.kind === 'check' ? [{ id: execution.id, label: execution.label, command: execution.command }] : []),
        scripts,
        values: (base?.values ?? []).map((name) => ({ name, description: bundle?.values[name]?.description ?? null, required: bundle?.values[name]?.required ?? false })),
        secrets: base?.secrets ?? [],
        skipped,
      },
    };
  } finally { await reader.close(); }
}
