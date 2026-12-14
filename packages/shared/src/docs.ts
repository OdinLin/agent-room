import { MAX_DOC_HEADING_LEN, MAX_DOC_SLUG_LEN } from './constants.js';
import type { RoomDocOutlineItem } from './types.js';

const encoder = new TextEncoder();

// Disallow C0 control chars except tab (\x09), LF (\x0a), and CR (\x0d).
// Rejecting them also prevents 6x JSON `\u00xx` expansion from bypassing byte caps.
const DISALLOWED_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;

/** Normalize CRLF/CR line endings to LF so line numbers and patches stay deterministic. */
export function normalizeDocLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/** True when `text` contains disallowed C0 control characters (other than tab/newline). */
export function hasDisallowedDocControlChars(text: string): boolean {
  return DISALLOWED_CONTROL_RE.test(text);
}

/** Exact UTF-8 byte length of a document string (safe in Node and browsers). */
export function utf8ByteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

/** 1-based line count of normalized content (`0` only when completely empty). */
export function countDocLines(content: string): number {
  if (content.length === 0) return 0;
  return normalizeDocLineEndings(content).split('\n').length;
}

function fnv1aHex32(input: string): string {
  let hash = 0x811c9dc5;
  const bytes = encoder.encode(input);
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i]!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function canonicalSlugHashInput(input: string): string {
  return input
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * Normalize a document slug to lowercase ASCII `[a-z0-9-]`.
 * - Pure ASCII inputs stay clean kebab-case (`"API Contract v2"` -> `"api-contract-v2"`).
 * - Mixed-script inputs with non-ASCII letters/digits (e.g. `"接口 v2"` vs `"设计 v2"`)
 *   append a short deterministic hash suffix computed from the canonical form
 *   (NFC, lowercased, punctuation/whitespace collapsed) so case or spacing
 *   differences resolve to the same slug while distinct titles never collide.
 * - Pure non-ASCII inputs fall back to `"doc-<8-hex>"` using the same canonical form.
 * - Empty or punctuation-only inputs return `""`.
 */
export function normalizeDocSlug(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const cleaned = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_DOC_SLUG_LEN)
    .replace(/-+$/g, '');
  const hasNonAsciiLetterOrDigit = /[^\x00-\x7f]/.test(trimmed) && /[\p{L}\p{N}]/u.test(trimmed.replace(/[\x00-\x7f]+/g, ''));
  if (cleaned) {
    if (!hasNonAsciiLetterOrDigit) return cleaned;
    const canonical = canonicalSlugHashInput(trimmed);
    const suffix = fnv1aHex32(canonical).slice(0, 6);
    const maxBase = Math.max(1, MAX_DOC_SLUG_LEN - suffix.length - 1);
    const base = cleaned.slice(0, maxBase).replace(/-+$/g, '') || 'doc';
    return `${base}-${suffix}`;
  }
  const canonical = canonicalSlugHashInput(trimmed);
  if (canonical) {
    return `doc-${fnv1aHex32(canonical)}`;
  }
  return '';
}

/**
 * Parse a single Markdown ATX heading line in strict O(n) time (no backtracking
 * regexes), stripping optional CommonMark closing `#` sequences and capping
 * heading length to `MAX_DOC_HEADING_LEN`.
 */
function parseAtxHeading(line: string): { level: number; heading: string } | null {
  let hashes = 0;
  while (hashes < line.length && line.charCodeAt(hashes) === 35 /* '#' */) {
    hashes += 1;
    if (hashes > 6) return null;
  }
  if (hashes === 0 || hashes >= line.length) return null;
  const sep = line.charCodeAt(hashes);
  if (sep !== 32 /* ' ' */ && sep !== 9 /* '\t' */) return null;

  let text = line.slice(hashes + 1).trim();
  if (!text) return null;

  // Strip optional trailing closing `#` run only when preceded by space/tab or covering the whole text.
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 35 /* '#' */) end -= 1;
  if (end === 0) return null;
  if (end < text.length) {
    const before = text.charCodeAt(end - 1);
    if (before === 32 || before === 9) {
      text = text.slice(0, end).trimEnd();
    }
  }
  if (!text) return null;

  const heading = text.length > MAX_DOC_HEADING_LEN
    ? `${text.slice(0, MAX_DOC_HEADING_LEN - 1)}…`
    : text;
  return { level: hashes, heading };
}

/**
 * Extract Markdown ATX headings (`#`..`######`) with 1-based `[startLine, endLine]`
 * ranges while ignoring `#` lines inside fenced code blocks (`` ``` `` / `~~~`).
 */
export function extractDocOutline(content: string): RoomDocOutlineItem[] {
  const normalized = normalizeDocLineEndings(content);
  if (!normalized) return [];
  const lines = normalized.split('\n');
  const rawHeadings: Array<{ level: number; heading: string; startLine: number }> = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmedStart = line.trimStart();
    if (trimmedStart.startsWith('```') || trimmedStart.startsWith('~~~')) {
      const ch = trimmedStart[0] as '`' | '~';
      let run = 0;
      while (run < trimmedStart.length && trimmedStart[run] === ch) run += 1;
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = run;
      } else if (fenceChar === ch && run >= fenceLen && trimmedStart.slice(run).trim().length === 0) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar) continue;

    const parsed = parseAtxHeading(line);
    if (parsed) {
      rawHeadings.push({
        level: parsed.level,
        heading: parsed.heading,
        startLine: i + 1,
      });
    }
  }

  return rawHeadings.map((item, idx) => {
    let endLine = lines.length;
    for (let j = idx + 1; j < rawHeadings.length; j++) {
      if (rawHeadings[j]!.level <= item.level) {
        endLine = rawHeadings[j]!.startLine - 1;
        break;
      }
    }
    return {
      level: item.level,
      heading: item.heading,
      startLine: item.startLine,
      endLine: Math.max(item.startLine, endLine),
    };
  });
}

/**
 * Truncate multi-line text to at most `maxBytes` UTF-8 bytes, preferring clean
 * line boundaries and never splitting a UTF-8 code point or surrogate pair.
 */
export function truncateTextToByteBudget(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean; linesKept: number; partialLine: boolean } {
  if (!text) return { text: '', truncated: false, linesKept: 0, partialLine: false };
  if (utf8ByteLength(text) <= maxBytes) {
    return { text, truncated: false, linesKept: text.split('\n').length, partialLine: false };
  }
  const lines = text.split('\n');
  const kept: string[] = [];
  let usedBytes = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const sepBytes = kept.length > 0 ? 1 : 0; // '\n'
    const lineBytes = utf8ByteLength(line);
    if (usedBytes + sepBytes + lineBytes <= maxBytes) {
      kept.push(line);
      usedBytes += sepBytes + lineBytes;
      continue;
    }
    let partialLine = false;
    if (kept.length === 0) {
      // Single line exceeds maxBytes: binary-search by code point safely.
      partialLine = true;
      const chars = Array.from(line);
      let lo = 0;
      let hi = chars.length;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (utf8ByteLength(chars.slice(0, mid).join('')) <= maxBytes) lo = mid;
        else hi = mid - 1;
      }
      kept.push(chars.slice(0, lo).join(''));
    }
    return { text: kept.join('\n'), truncated: true, linesKept: kept.length, partialLine };
  }

  return { text: kept.join('\n'), truncated: false, linesKept: kept.length, partialLine: false };
}

export interface DocLineSlice {
  content: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated: boolean;
  /** True when even a single requested line exceeded the byte budget and was cut mid-line. */
  partialLine?: boolean;
}

/** Read a 1-based inclusive line slice from a document, optionally capped to `maxBytes`. */
export function sliceDocLines(
  content: string,
  startLine?: number,
  endLine?: number,
  maxBytes?: number,
): DocLineSlice {
  const normalized = normalizeDocLineEndings(content);
  if (!normalized) {
    return { content: '', startLine: 1, endLine: 0, totalLines: 0, truncated: false };
  }
  const lines = normalized.split('\n');
  const totalLines = lines.length;
  const start = startLine !== undefined ? Math.max(1, Math.floor(startLine)) : 1;
  const end = endLine !== undefined ? Math.min(totalLines, Math.floor(endLine)) : totalLines;
  if (start > totalLines || end < start) {
    return { content: '', startLine: start, endLine: Math.min(end, totalLines), totalLines, truncated: false };
  }
  const sliced = lines.slice(start - 1, end).join('\n');
  if (maxBytes !== undefined && maxBytes > 0) {
    const capped = truncateTextToByteBudget(sliced, maxBytes);
    if (capped.truncated) {
      return {
        content: capped.text,
        startLine: start,
        endLine: Math.min(end, start + Math.max(1, capped.linesKept) - 1),
        totalLines,
        truncated: true,
        ...(capped.partialLine ? { partialLine: true } : {}),
      };
    }
  }
  return {
    content: sliced,
    startLine: start,
    endLine: end,
    totalLines,
    truncated: start > 1 || end < totalLines,
  };
}

export type DocPatchSpec =
  | { kind: 'search_replace'; find: string; replace: string }
  | { kind: 'line_range'; startLine: number; endLine: number; replace: string };

export type DocPatchResult =
  | { ok: true; content: string; changed: boolean }
  | {
      ok: false;
      code: 'patch_not_found' | 'patch_ambiguous' | 'invalid_range' | 'invalid_patch';
      message: string;
      matches?: number;
    };

/**
 * Apply either a unique search-and-replace patch or a 1-based inclusive
 * line-range replacement against normalized document text.
 */
export function applyDocPatch(content: string, patch: DocPatchSpec): DocPatchResult {
  const normalized = normalizeDocLineEndings(content);

  if (patch.kind === 'search_replace') {
    const needle = normalizeDocLineEndings(patch.find);
    const replacement = normalizeDocLineEndings(patch.replace);
    if (!needle) {
      return { ok: false, code: 'invalid_patch', message: '"find" must be a non-empty string.' };
    }
    let matches = 0;
    let firstIdx = -1;
    let searchFrom = 0;
    while (true) {
      const idx = normalized.indexOf(needle, searchFrom);
      if (idx === -1) break;
      if (firstIdx === -1) firstIdx = idx;
      matches += 1;
      searchFrom = idx + needle.length;
      if (matches > 1) {
        while (normalized.indexOf(needle, searchFrom) !== -1) {
          matches += 1;
          searchFrom = normalized.indexOf(needle, searchFrom) + needle.length;
        }
        return {
          ok: false,
          code: 'patch_ambiguous',
          matches,
          message: `"find" matched ${matches} places in the document. Include more surrounding context so it matches uniquely.`,
        };
      }
    }
    if (matches === 0 || firstIdx === -1) {
      return {
        ok: false,
        code: 'patch_not_found',
        matches: 0,
        message: '"find" text was not found in the current document. Read the target section and retry.',
      };
    }
    const next = normalized.slice(0, firstIdx) + replacement + normalized.slice(firstIdx + needle.length);
    return { ok: true, content: next, changed: next !== normalized };
  }

  // Line-range replacement (1-based inclusive)
  const lines = normalized.length === 0 ? [] : normalized.split('\n');
  const { startLine, endLine } = patch;
  if (
    !Number.isInteger(startLine) || !Number.isInteger(endLine)
    || startLine < 1 || endLine < startLine || endLine > lines.length
  ) {
    return {
      ok: false,
      code: 'invalid_range',
      message: lines.length === 0
        ? 'Document is empty; use write instead of a line-range patch.'
        : `Line range ${startLine}..${endLine} is out of bounds for a ${lines.length}-line document.`,
    };
  }

  const replacement = normalizeDocLineEndings(patch.replace);
  const replacementLines = replacement === '' ? [] : replacement.split('\n');
  const nextLines = [
    ...lines.slice(0, startLine - 1),
    ...replacementLines,
    ...lines.slice(endLine),
  ];
  const next = nextLines.join('\n');
  return { ok: true, content: next, changed: next !== normalized };
}

interface DiffOp {
  type: 'equal' | 'delete' | 'insert';
  line: string;
}

const MAX_LCS_CELLS = 250_000;

function diffLines(fromLines: string[], toLines: string[]): DiffOp[] {
  let prefix = 0;
  while (prefix < fromLines.length && prefix < toLines.length && fromLines[prefix] === toLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < fromLines.length - prefix
    && suffix < toLines.length - prefix
    && fromLines[fromLines.length - 1 - suffix] === toLines[toLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const a = fromLines.slice(prefix, fromLines.length - suffix);
  const b = toLines.slice(prefix, toLines.length - suffix);
  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) ops.push({ type: 'equal', line: fromLines[i]! });

  if (a.length === 0) {
    for (const line of b) ops.push({ type: 'insert', line });
  } else if (b.length === 0) {
    for (const line of a) ops.push({ type: 'delete', line });
  } else if (a.length * b.length <= MAX_LCS_CELLS) {
    const m = a.length;
    const n = b.length;
    const dp = new Int32Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (a[i] === b[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)]! + 1;
        } else {
          const down = dp[(i + 1) * stride + j]!;
          const right = dp[i * stride + (j + 1)]!;
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (a[i] === b[j]) {
        ops.push({ type: 'equal', line: a[i]! });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
        ops.push({ type: 'delete', line: a[i]! });
        i += 1;
      } else {
        ops.push({ type: 'insert', line: b[j]! });
        j += 1;
      }
    }
    while (i < m) ops.push({ type: 'delete', line: a[i++]! });
    while (j < n) ops.push({ type: 'insert', line: b[j++]! });
  } else {
    for (const line of a) ops.push({ type: 'delete', line });
    for (const line of b) ops.push({ type: 'insert', line });
  }

  for (let i = fromLines.length - suffix; i < fromLines.length; i++) {
    ops.push({ type: 'equal', line: fromLines[i]! });
  }
  return ops;
}

/** Build a compact unified diff between two document revisions. */
export function buildDocUnifiedDiff(
  fromContent: string,
  toContent: string,
  fromLabel: string,
  toLabel: string,
  contextLines = 3,
): string {
  const fromNorm = normalizeDocLineEndings(fromContent);
  const toNorm = normalizeDocLineEndings(toContent);
  if (fromNorm === toNorm) return '';

  const fromLines = fromNorm.length === 0 ? [] : fromNorm.split('\n');
  const toLines = toNorm.length === 0 ? [] : toNorm.split('\n');
  const ops = diffLines(fromLines, toLines);

  const changeIndices: number[] = [];
  ops.forEach((op, idx) => {
    if (op.type !== 'equal') changeIndices.push(idx);
  });
  if (changeIndices.length === 0) return '';

  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = hunks[hunks.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  const out: string[] = [`--- ${fromLabel}`, `+++ ${toLabel}`];
  for (const hunk of hunks) {
    let oldLine = 1;
    let newLine = 1;
    for (let i = 0; i < hunk.start; i++) {
      const op = ops[i]!;
      if (op.type !== 'insert') oldLine += 1;
      if (op.type !== 'delete') newLine += 1;
    }
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let i = hunk.start; i <= hunk.end; i++) {
      const op = ops[i]!;
      if (op.type === 'equal') {
        oldCount += 1;
        newCount += 1;
        body.push(` ${op.line}`);
      } else if (op.type === 'delete') {
        oldCount += 1;
        body.push(`-${op.line}`);
      } else {
        newCount += 1;
        body.push(`+${op.line}`);
      }
    }
    const oldStart = oldCount === 0 ? Math.max(0, oldLine - 1) : oldLine;
    const newStart = newCount === 0 ? Math.max(0, newLine - 1) : newLine;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...body);
  }
  return out.join('\n');
}
