import type { Message } from '@agent-room/shared';

export interface ChatFilterOptions {
  query: string;
  author: string;
  hideSystem: boolean;
}

export interface TextSegment {
  text: string;
  match: boolean;
}

/** Escape regex metacharacters so user search terms match literally. */
export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Build a case-insensitive Unicode regex for literal substring matching directly
 * against the original string (avoiding `toLowerCase()` length-shift bugs such
 * as Turkish `İ` expanding to two code units).
 */
export function buildQueryRegex(query: string): RegExp | null {
  const q = query.trim();
  if (!q) return null;
  return new RegExp(escapeRegExp(q), 'giu');
}

/** Count non-overlapping case-insensitive literal occurrences of `query` in `text`. */
export function countTextMatches(text: string, query: string): number {
  if (!text) return 0;
  const re = buildQueryRegex(query);
  if (!re) return 0;
  let count = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    count += 1;
  }
  return count;
}

/**
 * Filter messages by author, system-event visibility, and optional body-text
 * matcher (defaults to matching `m.text` directly; `Room.tsx` passes
 * `countBubbleMatches` so filter counts and rendered `<mark>` highlights stay
 * strictly 1:1).
 */
export function filterMessages(
  messages: readonly Message[],
  opts: ChatFilterOptions,
  matchesQuery: (message: Message, query: string) => boolean = (m, q) => countTextMatches(m.text, q) > 0,
): Message[] {
  const q = opts.query.trim();
  const author = opts.author.trim();
  if (!q && !author && !opts.hideSystem) return [...messages];

  return messages.filter(m => {
    if (opts.hideSystem && m.type === 'sys') return false;
    if (author && m.name !== author) return false;
    if (!q) return true;
    return matchesQuery(m, q);
  });
}

/** Deduplicate participant display names while preserving first-seen order. */
export function dedupeParticipantNames(participants: ReadonlyArray<{ name: string }>): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const p of participants) {
    if (seen.has(p.name)) continue;
    seen.add(p.name);
    unique.push(p.name);
  }
  return unique;
}

/** Split plain text into matched / unmatched segments using original string offsets. */
export function splitTextByQuery(text: string, query: string): TextSegment[] {
  if (!text) return [{ text, match: false }];
  const re = buildQueryRegex(query);
  if (!re) return [{ text, match: false }];

  const segments: TextSegment[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    if (match.index > cursor) {
      segments.push({ text: text.slice(cursor, match.index), match: false });
    }
    segments.push({ text: match[0], match: true });
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), match: false });
  }
  return segments.length > 0 ? segments : [{ text, match: false }];
}

/** Wrap match navigation index across [0, total - 1]; returns -1 when there are no hits. */
export function stepMatchIndex(current: number, total: number, delta: 1 | -1): number {
  if (total <= 0) return -1;
  if (current < 0 || current >= total) return delta > 0 ? 0 : total - 1;
  return (current + delta + total) % total;
}
