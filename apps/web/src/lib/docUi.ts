// Pure presentation and validation helpers for the Collaborative Live Documents UI.
// Kept free of `env.ts` imports so Vitest unit tests run cleanly without Upstash credentials.
import {
  MAX_DOC_BYTES,
  MAX_DOC_SUMMARY_LEN,
  MAX_DOC_TITLE_LEN,
  hasDisallowedDocControlChars,
  normalizeDocLineEndings,
  normalizeDocSlug,
  utf8ByteLength,
  type RoomDocRevisionMeta,
  type RoomDocStatus,
  type RoomDocSummary,
} from '@agent-room/shared';

export type UnifiedDiffRowKind = 'meta' | 'hunk' | 'add' | 'del' | 'context';

export interface UnifiedDiffRow {
  kind: UnifiedDiffRowKind;
  text: string;
}

/** Parse a unified diff string returned by `diffRoomDocRevisions` into typed display rows. */
export function parseUnifiedDiff(diff: string): UnifiedDiffRow[] {
  if (!diff) return [];
  let seenHunk = false;
  return normalizeDocLineEndings(diff).split('\n').map(line => {
    if (!seenHunk && (line.startsWith('--- ') || line.startsWith('+++ '))) {
      return { kind: 'meta', text: line };
    }
    if (line.startsWith('@@ ')) {
      seenHunk = true;
      return { kind: 'hunk', text: line };
    }
    if (line.startsWith('+')) {
      return { kind: 'add', text: line };
    }
    if (line.startsWith('-')) {
      return { kind: 'del', text: line };
    }
    return { kind: 'context', text: line };
  });
}

export function docStatusBadge(status: RoomDocStatus): { label: string; className: string } {
  if (status === 'frozen') {
    return {
      label: 'Frozen',
      className: 'border border-sky-200 bg-sky-50 text-sky-800',
    };
  }
  if (status === 'archived') {
    return {
      label: 'Archived',
      className: 'border border-line bg-paper-2 text-ink-faint',
    };
  }
  return {
    label: 'Active',
    className: 'border border-emerald-200 bg-emerald-50 text-emerald-700',
  };
}

export function formatDocBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function formatDocUpdatedAgo(ts: number, now = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 45) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)}h ago`;
  return new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric' });
}

export function canEditDoc(
  doc: Pick<RoomDocSummary, 'status'> | null | undefined,
  opts: { ended: boolean; canSpeak: boolean },
): boolean {
  return Boolean(doc && !opts.ended && opts.canSpeak && doc.status === 'active');
}

/**
 * Keep the currently selected slug if it still exists in the latest list;
 * otherwise fall back to the first (most recently updated) document.
 */
export function resolveSelectedDocSlug(
  docs: ReadonlyArray<Pick<RoomDocSummary, 'slug'>>,
  currentSlug: string | null,
): string | null {
  if (docs.length === 0) return null;
  if (currentSlug && docs.some(d => d.slug === currentSlug)) return currentSlug;
  return docs[0]!.slug;
}

/**
 * Choose a valid `(fromRev, toRev)` pair from retained history (newest-first).
 * Defaults to comparing the previous retained revision against the latest one.
 */
export function resolveDiffPair(
  revisions: ReadonlyArray<Pick<RoomDocRevisionMeta, 'rev'>>,
  requestedFrom?: number | null,
  requestedTo?: number | null,
): { fromRev: number; toRev: number } | null {
  if (revisions.length === 0) return null;
  const revSet = new Set(revisions.map(r => r.rev));
  const latest = revisions[0]!.rev;
  const prev = revisions.length > 1 ? revisions[1]!.rev : latest;

  const toRev = requestedTo != null && revSet.has(requestedTo) ? requestedTo : latest;
  let fromRev = requestedFrom != null && revSet.has(requestedFrom) ? requestedFrom : prev;
  if (fromRev > toRev) {
    const older = revisions.find(r => r.rev < toRev);
    fromRev = older ? older.rev : toRev;
  }
  return { fromRev, toRev };
}

export type DocDraftValidation =
  | { ok: true; slug: string; title?: string; summary?: string; byteLength: number }
  | { ok: false; error: string };

/** Client-side preflight validation matching `@agent-room/upstash-client` limits. */
export function validateDocDraft(input: {
  slug: string;
  title?: string;
  content: string;
  summary?: string;
}): DocDraftValidation {
  const slug = normalizeDocSlug(input.slug);
  if (!slug) {
    return { ok: false, error: 'Enter a document title or slug containing at least one letter or digit.' };
  }
  const normalizedContent = normalizeDocLineEndings(input.content);
  if (hasDisallowedDocControlChars(normalizedContent)) {
    return { ok: false, error: 'Document content contains disallowed control characters.' };
  }
  const byteLength = utf8ByteLength(normalizedContent);
  if (byteLength > MAX_DOC_BYTES) {
    return {
      ok: false,
      error: `Document size (${formatDocBytes(byteLength)}) exceeds the ${formatDocBytes(MAX_DOC_BYTES)} limit.`,
    };
  }
  const trimmedTitle = input.title?.trim();
  if (trimmedTitle) {
    if (hasDisallowedDocControlChars(trimmedTitle)) {
      return { ok: false, error: 'Document title contains disallowed control characters.' };
    }
    if (trimmedTitle.length > MAX_DOC_TITLE_LEN) {
      return { ok: false, error: `Title cannot exceed ${MAX_DOC_TITLE_LEN} characters.` };
    }
  }
  const trimmedSummary = input.summary?.trim();
  if (trimmedSummary) {
    if (hasDisallowedDocControlChars(trimmedSummary)) {
      return { ok: false, error: 'Change summary contains disallowed control characters.' };
    }
    if (trimmedSummary.length > MAX_DOC_SUMMARY_LEN) {
      return { ok: false, error: `Change summary cannot exceed ${MAX_DOC_SUMMARY_LEN} characters.` };
    }
  }
  return {
    ok: true,
    slug,
    ...(trimmedTitle ? { title: trimmedTitle } : {}),
    ...(trimmedSummary ? { summary: trimmedSummary } : {}),
    byteLength,
  };
}

/**
 * Insert a Markdown image snippet `![alt](url)` cleanly at `[start, end]` in a
 * document editor textarea, returning the updated text and next caret offset.
 */
export function insertMarkdownImageAtSelection(
  content: string,
  start: number,
  end: number,
  alt: string,
  url: string,
): { nextContent: string; nextCaret: number } {
  const safeStart = Math.max(0, Math.min(start, content.length));
  const safeEnd = Math.max(safeStart, Math.min(end, content.length));
  const cleanAlt = alt.replace(/[\r\n[\]]+/g, ' ').replace(/\s+/g, ' ').trim() || 'image';
  const snippet = `![${cleanAlt}](${url.trim()})`;
  const before = content.slice(0, safeStart);
  const after = content.slice(safeEnd);
  const leadingBreak = before.length > 0 && !before.endsWith('\n') ? '\n\n' : '';
  const trailingBreak = after.length > 0 && !after.startsWith('\n') ? '\n\n' : '';
  const inserted = `${leadingBreak}${snippet}${trailingBreak}`;
  return {
    nextContent: `${before}${inserted}${after}`,
    nextCaret: before.length + leadingBreak.length + snippet.length,
  };
}
