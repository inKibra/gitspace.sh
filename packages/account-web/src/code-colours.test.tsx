// @vitest-environment happy-dom
import { setTimeout as pause } from 'node:timers/promises';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ColouredCode, scriptLanguage } from './code-colours.js';

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement('div'); document.body.append(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });
const draw = (text: string) => act(async () => root.render(<pre><ColouredCode text={text} language={scriptLanguage(text)} /></pre>));
const coloured = () => vi.waitFor(async () => {
  await act(async () => { await pause(20); });
  expect(new Set([...container.querySelectorAll('span')].map((span) => span.style.color)).size).toBeGreaterThan(1);
}, 20_000);

it('colours a script without changing a character, and never shows the script before it for a new one', async () => {
  const script = '#!/bin/bash\nset -euo pipefail\n# Rebuild it.\n\nURL=$(cd "$DIR" && read_url --stack "$STACK")\n[ -n "$URL" ] || { echo \'No URL.\' >&2; exit 1; }\n';
  await draw(script);
  await coloured();
  expect(container.textContent).toBe(script);
  const next = 'rm -rf "$HOME/build"\n';
  act(() => root.render(<pre><ColouredCode text={next} language="shell" /></pre>));
  expect(container.textContent).toBe(next);
  await coloured();
  expect(container.textContent).toBe(next);
}, 30_000);

it.each([
  ['#!/usr/bin/env bash\necho 1', undefined, 'shell'], ['bun install', undefined, 'shell'], ['#!/usr/bin/env python3\nprint(1)', undefined, 'python'],
  ['#!/usr/bin/env bun\nawait 1', 'deploy', 'typescript'], ['export {}', 'scripts/deploy.mts', 'typescript'],
])('reads the language of %j at %s as %s', (text, path, language) => { expect(scriptLanguage(text, path)).toBe(language); });
