import { describe, expect, test } from 'bun:test';
import {
  AUTOMATION_SHIP_REFUSAL,
  CodemodeAllowSchema,
  analyzeCodemodeScript,
  codemodeActionPermitted,
  codemodeVersionHash,
  stripCommentsAndStrings,
} from '../src/codemode-unit.js';
import { AutomationActionSchema } from '../src/automations-contract.js';

describe('codemode-unit static analyzer & contract', () => {
  test('forbids nested codemode/automations/space_api calls (max isolate depth = 1)', () => {
    const allow = CodemodeAllowSchema.parse({ models: 'completion-and-judge', github: 'read', workspaces: 'manage-phase-and-wake' });
    for (const bad of [
      'export async function onEvent() { return space_automations({ method: "list" }); }',
      'export async function onRequest() { return space_api({ method: "get" }); }',
      'export async function onRequest() { return space_codemode({}); }',
      'export async function onEvent() { return codemode({ code: "1" }); }',
    ]) {
      const res = analyzeCodemodeScript(bad, allow);
      expect(res.ok).toBe(false);
      expect(res.violations.some(v => v.code === 'NESTED_CODEMODE')).toBe(true);
    }
  });

  test('forbids raw network and dynamic evaluation escapes, even inside template interpolations', () => {
    const allow = CodemodeAllowSchema.parse({});
    for (const bad of [
      'export async function onEvent() { return await fetch("https://evil.test"); }',
      'export async function onEvent() { return new WebSocket("wss://evil.test"); }',
      'export async function onEvent() { return eval("1+1"); }',
      'export async function onEvent() { return new Function("return 1")(); }',
      'export async function onEvent() { return `${fetch("https://evil.test")}`; }',
    ]) {
      const res = analyzeCodemodeScript(bad, allow);
      expect(res.ok).toBe(false);
      expect(res.violations.some(v => v.code === 'FORBIDDEN_API')).toBe(true);
    }
  });

  test('ignores prose mentioning fetch() or space_api inside comments and strings', () => {
    const allow = CodemodeAllowSchema.parse({ models: 'judge' });
    const code = `
      // Do not use fetch() or space_api here; call ctx.judge instead
      export async function onEvent(event, state, ctx) {
        const prompt = "Check whether fetch() or space_automations changed in the diff";
        const v = await ctx.judge({ state: prompt, questions: { ok: { type: "bool", instructions: "ok?" } } });
        return { state, action: null, summary: \`Checked \${event.headSha}\` };
      }
    `;
    const res = analyzeCodemodeScript(code, allow);
    expect(res.ok).toBe(true);
    expect(res.usedCapabilities).toEqual(['ctx.judge']);
    expect(stripCommentsAndStrings(code)).not.toContain('space_automations');
  });

  test('rejects undeclared ctx.* capability calls and accepts them once granted', () => {
    const code = `
      export async function onRequest(req, state, ctx) {
        const r = await ctx.completion({ prompt: "hi" });
        const s = await ctx.webSearch({ query: "rates" });
        await ctx.artifacts.write("out.json", JSON.stringify({ r, s }));
        return { state, response: { ok: true } };
      }
    `;
    const denied = analyzeCodemodeScript(code, CodemodeAllowSchema.parse({ models: 'judge' }));
    expect(denied.ok).toBe(false);
    expect(denied.violations.map(v => v.message).join('\n')).toContain('ctx.completion');
    expect(denied.violations.map(v => v.message).join('\n')).toContain('ctx.webSearch');
    expect(denied.violations.map(v => v.message).join('\n')).toContain('ctx.artifacts.write');

    const granted = analyzeCodemodeScript(code, CodemodeAllowSchema.parse({
      models: 'completion-and-judge',
      webSearch: true,
      artifacts: 'read-write',
    }));
    expect(granted.ok).toBe(true);
    expect(granted.usedCapabilities).toEqual(['ctx.artifacts.write', 'ctx.completion', 'ctx.webSearch']);
  });

  test('codemodeVersionHash is canonical and sensitive to both code and capability grants', async () => {
    const base = { code: 'export default () => ({ action: null });', allow: CodemodeAllowSchema.parse({ models: 'judge' }), maxModelCalls: 4, timeoutMs: 15_000 };
    const h1 = await codemodeVersionHash(base);
    const h2 = await codemodeVersionHash({ ...base, allow: { ...base.allow } });
    const h3 = await codemodeVersionHash({ ...base, allow: CodemodeAllowSchema.parse({ models: 'completion-and-judge' }) });
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(h1.startsWith('sha256:')).toBe(true);
  });

  test('the board capability is off unless granted, needs its grant, and leaves the hash of a script approved before it as it was', async () => {
    const code = 'export default () => ({ action: null });';
    const before = CodemodeAllowSchema.parse({ models: 'judge' });
    expect(await codemodeVersionHash({ code, allow: before, maxModelCalls: 4, timeoutMs: 15_000 })).toBe('sha256:2db6b4140bed0e09e2d9b974d5cabc75a5187d9a27d0962f50eec135bd89d4af');
    expect(await codemodeVersionHash({ code, allow: { ...before, board: 'read' }, maxModelCalls: 4, timeoutMs: 15_000 })).not.toBe('sha256:2db6b4140bed0e09e2d9b974d5cabc75a5187d9a27d0962f50eec135bd89d4af');
    const reads = 'export async function onEvent(event, state, ctx) { return { state: await ctx.board() }; }';
    expect(analyzeCodemodeScript(reads, before).violations.map(violation => violation.message)).toEqual(['Script calls ctx.board without declaring allow.board = "read" in allow.']);
    expect(analyzeCodemodeScript(reads, { ...before, board: 'read' })).toMatchObject({ ok: true, usedCapabilities: ['ctx.board'] });
  });

  test('a script reads GitSpace’s machines only where that is granted', () => {
    const reads = 'export async function onEvent(event, state, ctx) { return { state: await ctx.gitspace.machines() }; }', without = CodemodeAllowSchema.parse({ models: 'none' });
    expect(without).not.toHaveProperty('gitspace');
    expect(analyzeCodemodeScript(reads, without).violations.map(violation => violation.message)).toEqual(['Script calls ctx.gitspace.machines without declaring allow.gitspace.machines = "read" in allow.']);
    expect(analyzeCodemodeScript(reads, { ...without, gitspace: { machines: 'read' } })).toMatchObject({ ok: true, usedCapabilities: ['ctx.gitspace.machines'] });
  });

  test('codemodeActionPermitted enforces allow.workspaces tiers and forbids automated setPhase to ship', () => {
    const none = CodemodeAllowSchema.parse({ workspaces: 'none' });
    const wake = CodemodeAllowSchema.parse({ workspaces: 'wake' });
    const manage = CodemodeAllowSchema.parse({ workspaces: 'manage-phase-and-wake' });

    expect(codemodeActionPermitted({ kind: 'sendToLinked', instruction: 'hi', wake: true, when: 'steer', orProjectAgent: false }, none)).not.toBeNull();
    expect(codemodeActionPermitted({ kind: 'sendToLinked', instruction: 'hi', wake: true, when: 'steer', orProjectAgent: false }, wake)).toBeNull();
    expect(codemodeActionPermitted({ kind: 'setPhase', phase: 'review' }, wake)).not.toBeNull();
    expect(codemodeActionPermitted({ kind: 'setPhase', phase: 'review' }, manage)).toBeNull();
    expect(codemodeActionPermitted({ kind: 'setPhase', phase: 'ship' }, manage)).toBe(AUTOMATION_SHIP_REFUSAL);
    expect(codemodeActionPermitted({ kind: 'startWorkspace', mode: 'ship', instruction: 'Ship it' }, manage)).toBe(AUTOMATION_SHIP_REFUSAL);
    expect(codemodeActionPermitted({ kind: 'startWorkspace', mode: 'review', instruction: 'Review it' }, manage)).toBeNull();
  });

  test('AutomationActionSchema parses kind: "codemode" with sensible defaults', () => {
    const parsed = AutomationActionSchema.parse({
      kind: 'codemode',
      code: 'export async function onEvent() { return { action: null }; }',
    });
    expect(parsed.kind).toBe('codemode');
    if (parsed.kind === 'codemode') {
      expect(parsed.allow.models).toBe('judge');
      expect(parsed.allow.github).toBe('read');
      expect(parsed.allow.workspaces).toBe('wake');
      expect(parsed.maxModelCalls).toBe(4);
    }
  });
});
