import { describe, expect, it } from 'vitest';
import { MAX_DOC_HEADING_LEN } from './constants.js';
import {
  applyDocPatch,
  buildDocUnifiedDiff,
  countDocLines,
  extractDocOutline,
  hasDisallowedDocControlChars,
  normalizeDocSlug,
  sliceDocLines,
  truncateTextToByteBudget,
  utf8ByteLength,
} from './docs.js';

describe('shared doc helpers', () => {
  it('normalizes ASCII slugs, falls back deterministically for non-ASCII titles, and rejects empty/punctuation', () => {
    expect(normalizeDocSlug('API Contract v2.0')).toBe('api-contract-v2-0');
    expect(normalizeDocSlug('  ___My_Spec___ ')).toBe('my-spec');
    expect(normalizeDocSlug('///')).toBe('');
    expect(normalizeDocSlug('   ')).toBe('');
    expect(normalizeDocSlug('a'.repeat(100)).length).toBeLessThanOrEqual(64);

    // Pure non-ASCII (e.g. Chinese) falls back to a stable, whitespace-insensitive slug
    const zhSlug = normalizeDocSlug('接口契约');
    expect(zhSlug).toMatch(/^doc-[0-9a-f]{8}$/);
    expect(normalizeDocSlug('接口契约')).toBe(zhSlug);
    expect(normalizeDocSlug('架构设计')).not.toBe(zhSlug);
    expect(normalizeDocSlug('接口 契约')).toBe(normalizeDocSlug('接口  契约'));
    expect(normalizeDocSlug(zhSlug)).toBe(zhSlug);

    // Mixed-script titles keep their ASCII base plus a canonical case/whitespace-insensitive hash
    const mixA = normalizeDocSlug('接口 v2');
    const mixB = normalizeDocSlug('设计 v2');
    expect(mixA).toMatch(/^v2-[0-9a-f]{6}$/);
    expect(mixB).toMatch(/^v2-[0-9a-f]{6}$/);
    expect(mixA).not.toBe(mixB);
    expect(normalizeDocSlug('接口 V2')).toBe(mixA);
    expect(normalizeDocSlug('接口  v2')).toBe(mixA);
    expect(normalizeDocSlug('接口-v2!')).toBe(mixA);
    expect(normalizeDocSlug(mixA)).toBe(mixA);

    const mixApi = normalizeDocSlug('接口 API');
    expect(normalizeDocSlug('接口 api')).toBe(mixApi);
    expect(normalizeDocSlug('接口  api')).toBe(mixApi);
  });

  it('extracts Markdown outline ranges in O(n) without catastrophic backtracking on long whitespace lines', () => {
    const md = [
      '# Spec Title',
      'Intro text',
      '## Architecture ##',
      '```bash',
      '# Not a heading inside bash',
      '## Also ignored',
      '```',
      '### Storage',
      'Redis keys',
      '## Open Questions',
      '- Question 1',
    ].join('\n');

    expect(extractDocOutline(md)).toEqual([
      { level: 1, heading: 'Spec Title', startLine: 1, endLine: 11 },
      { level: 2, heading: 'Architecture', startLine: 3, endLine: 9 },
      { level: 3, heading: 'Storage', startLine: 8, endLine: 9 },
      { level: 2, heading: 'Open Questions', startLine: 10, endLine: 11 },
    ]);

    // Adversarial long-space heading must run in linear time (< 50ms) and cap heading length
    const adversarial = `# a${' '.repeat(10_000)}b`;
    const started = performance.now();
    const outline = extractDocOutline(adversarial);
    const elapsedMs = performance.now() - started;
    expect(elapsedMs).toBeLessThan(100);
    expect(outline).toHaveLength(1);
    expect(outline[0]!.heading.length).toBeLessThanOrEqual(MAX_DOC_HEADING_LEN);
  });

  it('detects disallowed C0 control chars while allowing tabs and newlines', () => {
    expect(hasDisallowedDocControlChars('normal\ttext\r\nline 2')).toBe(false);
    expect(hasDisallowedDocControlChars('has\u0000null')).toBe(true);
    expect(hasDisallowedDocControlChars('has\u0007bell')).toBe(true);
  });

  it('slices 1-based inclusive line ranges and caps output to a UTF-8 byte budget', () => {
    const md = 'line 1\nline 2\nline 3\nline 4';
    expect(countDocLines(md)).toBe(4);
    expect(countDocLines('')).toBe(0);
    expect(utf8ByteLength('你好')).toBe(6);

    expect(sliceDocLines(md, 2, 3)).toEqual({
      content: 'line 2\nline 3',
      startLine: 2,
      endLine: 3,
      totalLines: 4,
      truncated: true,
    });
    expect(sliceDocLines(md, 1, 4).truncated).toBe(false);

    // Byte budget truncation at clean line boundaries
    const capped = sliceDocLines(md, 1, 4, 14);
    expect(capped).toEqual({
      content: 'line 1\nline 2',
      startLine: 1,
      endLine: 2,
      totalLines: 4,
      truncated: true,
    });

    // Multi-byte UTF-8 single-line truncation never splits characters and flags partialLine
    const zh = truncateTextToByteBudget('你好世界测试', 7);
    expect(zh.truncated).toBe(true);
    expect(zh.partialLine).toBe(true);
    expect(zh.text).toBe('你好');
    expect(utf8ByteLength(zh.text)).toBeLessThanOrEqual(7);

    const partialSlice = sliceDocLines('x'.repeat(100), 1, 1, 20);
    expect(partialSlice.truncated).toBe(true);
    expect(partialSlice.partialLine).toBe(true);
    expect(partialSlice.content).toHaveLength(20);
  });

  it('applies unique search/replace and rejects missing or ambiguous matches', () => {
    const md = 'alpha\nbeta\ngamma\nbeta';
    const ok = applyDocPatch(md, { kind: 'search_replace', find: 'alpha\nbeta', replace: 'alpha\nBETA' });
    expect(ok).toEqual({ ok: true, content: 'alpha\nBETA\ngamma\nbeta', changed: true });

    const ambiguous = applyDocPatch(md, { kind: 'search_replace', find: 'beta', replace: 'B' });
    expect(ambiguous).toMatchObject({ ok: false, code: 'patch_ambiguous', matches: 2 });

    const missing = applyDocPatch(md, { kind: 'search_replace', find: 'delta', replace: 'D' });
    expect(missing).toMatchObject({ ok: false, code: 'patch_not_found', matches: 0 });
  });

  it('applies 1-based line-range patches and rejects out-of-bounds ranges', () => {
    const md = 'one\ntwo\nthree\nfour';
    const replaced = applyDocPatch(md, { kind: 'line_range', startLine: 2, endLine: 3, replace: 'TWO\nTHREE-A\nTHREE-B' });
    expect(replaced).toEqual({ ok: true, content: 'one\nTWO\nTHREE-A\nTHREE-B\nfour', changed: true });

    const deleted = applyDocPatch(md, { kind: 'line_range', startLine: 2, endLine: 3, replace: '' });
    expect(deleted).toEqual({ ok: true, content: 'one\nfour', changed: true });

    const bad = applyDocPatch(md, { kind: 'line_range', startLine: 3, endLine: 9, replace: 'x' });
    expect(bad).toMatchObject({ ok: false, code: 'invalid_range' });
  });

  it('builds compact unified diffs between revisions', () => {
    const a = 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7';
    const b = 'line 1\nline 2\nline 3 updated\nline 4\nline 5\nline 6\nline 7';
    const diff = buildDocUnifiedDiff(a, b, 'rev 1', 'rev 2', 1);
    expect(diff).toContain('--- rev 1');
    expect(diff).toContain('+++ rev 2');
    expect(diff).toContain('-line 3');
    expect(diff).toContain('+line 3 updated');
    expect(buildDocUnifiedDiff(a, a, 'rev 1', 'rev 1')).toBe('');
  });
});
