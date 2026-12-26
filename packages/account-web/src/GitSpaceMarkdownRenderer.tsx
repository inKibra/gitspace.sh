import { harden } from 'rehype-harden';
import { Streamdown, defaultRehypePlugins } from 'streamdown';
import type { Components, PluginConfig } from 'streamdown';
import 'streamdown/styles.css';
import { useEffect, useState, type ComponentPropsWithoutRef, type ReactNode } from 'react';
import { badgeColors } from '@gitspace/ui';
import type { GitSpaceMarkdownProps } from './GitSpaceMarkdown.js';
import { BLOCK_RENDERERS } from './blocks/MarkdownBlocks.js';
import { PartMissing } from './on-demand.js';
import { rehypeResourceAnchors, rehypeResourceLinks } from './ResourceNavigation.js';
import { MarkdownResourceAnchor, MarkdownResourceMedia, rehypeResourceAddresses, rehypeResourceMedia, rehypeResourceMediaMarkers } from './resource-media.js';

/** Lightweight token-aware syntax coloring for inline code spans (`parseCatalogBody()`, `bad_body`, `best_step = null`). */
export function highlightInlineCode(raw: string): ReactNode {
  const parts = raw.split(/(\s+|(?=[()[\]{},:=<>!?|&/])|(?<=[()[\]{},:=<>!?|&/]))/u).filter(Boolean);
  return parts.map((tok, i) => {
    if (/^\s+$/u.test(tok)) return tok;
    if (/^[()[\]{},:=<>!?|&/]+$/u.test(tok)) return <span key={i} className="text-muted-foreground">{tok}</span>;
    if (/^(null|undefined|false|true|void|never|unknown|async|await|throw|return|const|type|interface|readonly)$/u.test(tok)) {
      return <span key={i} style={{ color: badgeColors.violet }}>{tok}</span>;
    }
    if (/^["'`].*["'`]$/u.test(tok)) return <span key={i} style={{ color: badgeColors.green }}>{tok}</span>;
    if (/^\d+(?:\.\d+)?%?$/u.test(tok)) return <span key={i} style={{ color: badgeColors.amber }}>{tok}</span>;
    if (/(error|fail|bad_|drop|kill|corrupt|invalid|null|skip|quarantine)/iu.test(tok)) {
      return <span key={i} style={{ color: badgeColors.red }}>{tok}</span>;
    }
    if (parts[i + 1] === '(') return <span key={i} style={{ color: badgeColors.blue }}>{tok}</span>;
    if (/^[A-Z][A-Za-z0-9_]*$/u.test(tok)) return <span key={i} style={{ color: badgeColors.amber }}>{tok}</span>;
    if (/^(svc-|pkg-|app-|drive:)/u.test(tok)) return <span key={i} style={{ color: badgeColors.green }}>{tok}</span>;
    return <span key={i} className="text-foreground">{tok}</span>;
  });
}

/** Renders inline backticked text (used by Sequence subtitles too) with syntax-highlighted inline code pills. */
export function renderRichInlineCode(text: string): ReactNode {
  if (!text.includes('`')) return text;
  const segments = text.split(/(`[^`]+`)/gu);
  return segments.map((seg, idx) => seg.startsWith('`') && seg.endsWith('`') && seg.length > 2
    ? <code key={idx} className="mx-[1px] inline-block rounded bg-surface-2 px-1.5 py-[1px] font-mono text-[0.88em] leading-snug shadow-[inset_0_0_0_1px_var(--border)]">{highlightInlineCode(seg.slice(1, -1))}</code>
    : <span key={idx}>{seg}</span>);
}

interface HastNode { type: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: HastNode[] }

function tokenColor(tok: string, nextTok: string | undefined): string | null {
  if (/^(null|undefined|false|true|void|never|unknown|async|await|throw|return|const|type|interface|readonly)$/u.test(tok)) return badgeColors.violet;
  if (/^["'`].*["'`]$/u.test(tok)) return badgeColors.green;
  if (/^\d+(?:\.\d+)?%?$/u.test(tok)) return badgeColors.amber;
  if (/(error|fail|bad_|drop|kill|corrupt|invalid|skip|quarantine)/iu.test(tok)) return badgeColors.red;
  if (nextTok === '(') return badgeColors.blue;
  if (/^[A-Z][A-Za-z0-9_]*$/u.test(tok)) return badgeColors.amber;
  if (/^(svc-|pkg-|app-|drive:)/u.test(tok)) return badgeColors.green;
  return null;
}

/** Rehype plugin: syntax-highlights inline `code` spans (never inside `<pre>`), leaving fenced code and `gitspace-ui` blocks untouched. */
function rehypeInlineCodeHighlight() {
  const visit = (node: HastNode, inPre: boolean): void => {
    if (!node.children) return;
    const nextInPre = inPre || (node.type === 'element' && node.tagName === 'pre');
    for (const child of node.children) {
      if (!nextInPre && child.type === 'element' && child.tagName === 'code' && child.children?.length === 1 && child.children[0]?.type === 'text') {
        const raw = child.children[0].value ?? '';
        if (raw && !raw.includes('\n')) {
          const parts = raw.split(/(\s+|(?=[()[\]{},:=<>!?|&/])|(?<=[()[\]{},:=<>!?|&/]))/u).filter(Boolean);
          child.properties = {
            ...(child.properties ?? {}),
            className: ['rounded', 'bg-surface-2', 'px-1.5', 'py-[1px]', 'font-mono', 'text-[0.875em]', 'shadow-[inset_0_0_0_1px_var(--border)]'],
          };
          child.children = parts.map((tok, i): HastNode => {
            if (/^\s+$/u.test(tok)) return { type: 'text', value: tok };
            if (/^[()[\]{},:=<>!?|&/]+$/u.test(tok)) return { type: 'element', tagName: 'span', properties: { className: ['text-muted-foreground'] }, children: [{ type: 'text', value: tok }] };
            const color = tokenColor(tok, parts[i + 1]);
            if (!color) return { type: 'text', value: tok };
            return { type: 'element', tagName: 'span', properties: { style: `color:${color}` }, children: [{ type: 'text', value: tok }] };
          });
        }
      } else {
        visit(child, nextInPre);
      }
    }
  };
  return (tree: HastNode) => { visit(tree, false); };
}

const RESOURCE_COMPONENTS = {
  'gitspace-resource': MarkdownResourceAnchor,
  'gitspace-media': MarkdownResourceMedia,
} satisfies Components;
// Prose typography lives on the wrapper as Tailwind utilities over Fluid
// tokens; streamdown's own stylesheet handles block layout, and the theme
// already styles inline `code`. Streamdown frames its code action bars with a
// `sidebar` colour the theme does not define (the border falls back to the text
// colour); they show as plain icon buttons instead.
const PROSE = 'min-w-0 max-w-full text-body text-foreground [overflow-wrap:anywhere] [&_:is(h1,h2,h3,h4,h5,h6)]:font-semibold [&_:is(h1,h2,h3,h4,h5,h6)]:tracking-tight [&_h1]:text-display [&_h2]:text-title [&_h3]:text-subtitle [&_a]:underline [&_a]:underline-offset-2 [&_code]:font-mono [&_pre]:bg-surface-2 [&_pre]:whitespace-pre [&_pre]:[overflow-wrap:normal] [&_[data-streamdown=code-block]]:min-w-0 [&_[data-streamdown=code-block]]:max-w-full [&_[data-streamdown=code-block-body]]:min-w-0 [&_[data-streamdown=code-block-body]]:max-w-full [&_[data-streamdown=code-block-actions]]:border-transparent [&_[data-streamdown=code-block-actions]]:bg-transparent [&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:text-muted-foreground [&_hr]:border-border [&_[data-streamdown=table-wrapper]]:min-w-0 [&_[data-streamdown=table-wrapper]]:max-w-full [&_table]:[overflow-wrap:normal] [&_table]:text-caption [&_th]:font-semibold [&_img]:max-w-full';

export function GitSpaceMarkdownRenderer({ children, streaming = false, className, documentUri }: GitSpaceMarkdownProps) {
  const needsCode = /(?:```|~~~)[^\n]*\n/u.test(children);
  const needsMath = /\$\$|\\\(|\\\[/u.test(children);
  const needsCjk = /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff]/u.test(children);
  // ```gitspace-ui, ```svg and ```mermaid fences draw as blocks.
  const [plugins, setPlugins] = useState<PluginConfig>({ renderers: BLOCK_RENDERERS });
  const [mathMissing, setMathMissing] = useState(false);
  useEffect(() => {
    let cancelled = false;
    // Runtime-selected plugin loading keeps Shiki, KaTeX, and CJK code off Markdown surfaces that do not use them. One
    // that does not load leaves the others: code shows without colours, but a formula is unreadable and says so.
    void (async () => {
      const [code, math, cjk] = await Promise.allSettled([
        needsCode ? import('@streamdown/code') : null,
        needsMath ? Promise.all([import('@streamdown/math'), import('katex/dist/katex.min.css')]) : null,
        needsCjk ? import('@streamdown/cjk') : null,
      ]);
      if (cancelled) return;
      setPlugins({
        renderers: BLOCK_RENDERERS,
        ...(code.status === 'fulfilled' && code.value ? { code: code.value.code } : {}),
        ...(math.status === 'fulfilled' && math.value ? { math: math.value[0].math } : {}),
        ...(cjk.status === 'fulfilled' && cjk.value ? { cjk: cjk.value.cjk } : {}),
      });
      setMathMissing(math.status === 'rejected');
    })();
    return () => { cancelled = true; };
  }, [needsCode, needsMath, needsCjk]);
  const origin = typeof window === 'undefined' ? 'https://gitspace.local' : window.location.origin;
  const markdown = <Streamdown
    className={className ? `${PROSE} ${className}` : PROSE}
    mode={streaming ? 'streaming' : 'static'}
    isAnimating={streaming}
    animated={streaming ? { animation: 'fadeIn', duration: 180 } : false}
    caret={streaming ? 'circle' : undefined}
    parseIncompleteMarkdown={streaming}
    plugins={plugins}
    codeBlockMaxHeight={520}
    tableMaxHeight={420}
    lineNumbers={false}
    linkSafety={{ enabled: true }}
    components={RESOURCE_COMPONENTS}
    rehypePlugins={[
      defaultRehypePlugins.raw,
      rehypeResourceAddresses,
      [rehypeResourceLinks, { documentUri }],
      // Drive and repository files show in place; in a drive or repository document, so do paths relative to it.
      [rehypeResourceMediaMarkers, { documentUri }],
      defaultRehypePlugins.sanitize,
      [harden, {
        defaultOrigin: origin,
        allowedProtocols: ['http', 'https', 'mailto'],
        allowedLinkPrefixes: ['*'],
        allowedImagePrefixes: [origin],
        allowDataImages: false,
      }],
      rehypeResourceMedia(origin),
      rehypeResourceAnchors,
      rehypeInlineCodeHighlight,
    ]}
  >{children}</Streamdown>;
  return needsMath && mathMissing ? <>{markdown}<PartMissing what="A formula here" /></> : markdown;
}
