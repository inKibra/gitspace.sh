/** Maximum characters kept for a review verdict sent to Slack. */
export const REVIEW_VERDICT_CHARACTERS = 400;

/** Lines outside fenced code/UI blocks (` ``` ` or `~~~`). */
function proseLines(markdown: string): string[] {
  const lines: string[] = [];
  let fence: string | null = null;
  for (const raw of markdown.split(/\r?\n/u)) {
    const trimmed = raw.trim();
    const opener = /^(`{3,}|~{3,})/u.exec(trimmed);
    if (fence === null) {
      if (opener?.[1] !== undefined) {
        fence = opener[1][0]!.repeat(opener[1].length);
        continue;
      }
      lines.push(trimmed);
    } else if (trimmed.startsWith(fence) && trimmed.slice(fence.length).trim() === '') {
      fence = null;
    }
  }
  return lines;
}

/** Cleans light Markdown wrappers into one readable line, bounded to `REVIEW_VERDICT_CHARACTERS`. */
function cleanLine(text: string): string | null {
  const cleaned = text
    .replace(/^(?:>\s*)+/u, '')
    .replace(/^#{1,6}\s+/u, '')
    .replace(/^(?:[-*+]\s+)/u, '')
    .replace(/\*\*(.+?)\*\*/gu, '$1')
    .replace(/__(.+?)__/gu, '$1')
    .replace(/^(?:\*\*|__)+|(?:\*\*|__)+$/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (cleaned === '' || /^[-*_]{3,}$/u.test(cleaned)) return null;
  return cleaned.length > REVIEW_VERDICT_CHARACTERS ? `${cleaned.slice(0, REVIEW_VERDICT_CHARACTERS - 1)}…` : cleaned;
}

const INLINE_VERDICT = /^(?:>\s*)?(?:[-*+]\s+)?(?:#{1,6}\s+)?(?:\*\*|__)?verdict(?:\*\*|__)?\s*[:—–-](?:\*\*|__)?\s*(.+)$/iu;
const HEADING_VERDICT = /^(?:>\s*)?(?:#{1,6}\s+)?(?:\*\*|__)?verdict(?:\*\*|__)?\s*:?\s*$/iu;

export interface ExtractedVerdict {
  verdict: string;
  /** True when matched from an explicit `Verdict:` line or `## Verdict` heading; false when falling back to the final prose line. */
  explicit: boolean;
}

/**
 * Extracts a single-line review verdict from an assistant reply, noting whether it came from an explicit `Verdict:`
 * marker (`explicit: true`) or fell back to the final non-empty prose line (`explicit: false`).
 * Returns null when the reply has no prose.
 */
export function extractVerdictDetail(reply: string): ExtractedVerdict | null {
  const lines = proseLines(reply);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const raw = lines[index] ?? '';
    const line = raw.startsWith('`') && raw.endsWith('`') && raw.length >= 2 ? raw.slice(1, -1).trim() : raw;
    const inline = INLINE_VERDICT.exec(line);
    if (inline?.[1] !== undefined) {
      const verdict = cleanLine(inline[1]);
      if (verdict !== null) return { verdict, explicit: true };
    }
    if (HEADING_VERDICT.test(line)) {
      for (let next = index + 1; next < lines.length; next += 1) {
        const verdict = cleanLine(lines[next] ?? '');
        if (verdict !== null) return { verdict, explicit: true };
      }
    }
  }
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const verdict = cleanLine(lines[index] ?? '');
    if (verdict !== null) return { verdict, explicit: false };
  }
  return null;
}

/**
 * Extracts a single-line review verdict from an assistant reply:
 * 1. The last explicit `Verdict: …` line or `## Verdict` section's first prose line (outside fenced blocks).
 * 2. Otherwise the final non-empty prose line (matching the built-in reviewer's "End with a one-line verdict").
 * Returns null when the reply has no prose.
 */
export function extractReviewVerdict(reply: string): string | null {
  return extractVerdictDetail(reply)?.verdict ?? null;
}
