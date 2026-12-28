// Code in the highlighter's colours: the scripts someone reads before they approve them, and the blocks that quote code.
// The highlighter loads when the first code is drawn; until then, and where it can't colour a text, the text stands plain.
import type { ThemedToken } from '@pierre/diffs';
import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useDarkScheme } from './appearance.js';

/** A longer text stays plain: colouring it would hold the page up. */
const COLOURED_CHARACTERS = 100_000;

/** The highlighter's language for a file extension; a file whose extension is not here is drawn plain. */
const LANGUAGES: Readonly<Record<string, string>> = {
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'tsx', js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'jsx',
  py: 'python', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', swift: 'swift', rb: 'ruby', sql: 'sql', sh: 'shell', bash: 'shell',
  json: 'json', css: 'css', html: 'html', md: 'markdown', yml: 'yaml', yaml: 'yaml', toml: 'toml',
};
/** The language of what a script's first line (`#!`) runs it with. */
const INTERPRETERS: readonly (readonly [RegExp, string])[] = [[/\bpython/u, 'python'], [/\b(?:bun|deno|tsx)\b/u, 'typescript'], [/\bnode\b/u, 'javascript'], [/\bruby\b/u, 'ruby'], [/sh\b/u, 'shell']];

export function fileLanguage(path: string): string | null {
  return LANGUAGES[path.split('.').at(-1)?.toLowerCase() ?? ''] ?? null;
}

/** A script's language: its file's, else what its first line names, else the shell's, which runs it. */
export function scriptLanguage(text: string, path = ''): string {
  const first = /^#!.*/u.exec(text)?.[0] ?? '';
  return fileLanguage(path) ?? INTERPRETERS.find(([name]) => name.test(first))?.[1] ?? 'shell';
}

/** `code`'s tokens by line, or null while it stands plain. They are always this very text's, to the character: what
 * someone approves is what they read. */
export function useCodeTokens(code: string, language: string | null): readonly ThemedToken[][] | null {
  const dark = useDarkScheme();
  const [drawn, setDrawn] = useState<{ code: string; language: string; tokens: ThemedToken[][] } | null>(null);
  useEffect(() => {
    if (language === null || code.length > COLOURED_CHARACTERS) return;
    let live = true;
    // Not the Inspector's `github-dark`: its comments are too dim to read here, and they say what a script does.
    const theme = dark ? 'github-dark-default' : 'github-light';
    void import('@pierre/diffs')
      .then(({ getSharedHighlighter }) => getSharedHighlighter({ themes: [theme], langs: [language] }))
      .then((highlighter) => {
        if (!live) return;
        const { tokens } = highlighter.codeToTokens(code, { lang: language, theme });
        const same = tokens.map((line) => line.map(({ content }) => content).join('')).join('\n') === code;
        setDrawn(same ? { code, language, tokens } : null);
      })
      .catch(() => { if (live) setDrawn(null); });
    return () => { live = false; };
  }, [code, language, dark]);
  return drawn !== null && drawn.code === code && drawn.language === language ? drawn.tokens : null;
}

/** One line's tokens. */
export function CodeTokens({ tokens }: { tokens: readonly ThemedToken[] }) {
  return <>{tokens.map((token, index) => <span key={index} style={{ color: token.color, fontStyle: token.fontStyle === 1 ? 'italic' : undefined }}>{token.content}</span>)}</>;
}

/** A whole text, for a `<pre>`. */
export function ColouredCode({ text, language }: { text: string; language: string | null }) {
  const tokens = useCodeTokens(text, language);
  return tokens === null ? <>{text}</> : <>{tokens.map((line, index) => <Fragment key={index}>{index === 0 ? null : '\n'}<CodeTokens tokens={line} /></Fragment>)}</>;
}

/** Draws a line of either version of a text, for a list of what changed between them. */
export function useChangedLines(before: string, after: string, language: string | null): (line: string) => ReactNode {
  const old = useCodeTokens(before, language);
  const now = useCodeTokens(after, language);
  const byText = useMemo(() => new Map([...old ?? [], ...now ?? []].map((tokens) => [tokens.map(({ content }) => content).join(''), tokens])), [old, now]);
  return (line) => {
    const tokens = byText.get(line);
    return tokens === undefined ? line : <CodeTokens tokens={tokens} />;
  };
}
