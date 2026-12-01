import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { RuntimeAssignmentSchema, RuntimeAttachmentSourceSchema } from './attachment-controls.js';

/** An assignment's source as machines on release rc.83 (85f0fdc1) parse it. */
const rc83SourceSchema = RuntimeAttachmentSourceSchema.extend({ remote: z.url().optional(), origin: z.string().nullable() }).nullable();

const source = { ref: 'refs/heads/main', commit: 'a'.repeat(40), requiresFiltersOrSubmodules: false, remote: 'https://example.com/repo.git', origin: null };

describe('assignment source repositories', () => {
  it('carries the workspace repositories, which older sources lack and older machines drop', () => {
    const repositories = [{ repoId: 'origin', path: '.' }];
    expect(RuntimeAssignmentSchema.shape.source.parse({ ...source, repositories })).toEqual({ ...source, repositories });
    expect(RuntimeAssignmentSchema.shape.source.parse(source)).toEqual(source);
    expect(rc83SourceSchema.parse({ ...source, repositories })).toEqual(source);
  });
});
