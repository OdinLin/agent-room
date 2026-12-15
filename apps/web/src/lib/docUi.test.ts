import { describe, expect, it } from 'vitest';
import { MAX_DOC_BYTES, MAX_DOC_SUMMARY_LEN, MAX_DOC_TITLE_LEN } from '@agent-room/shared';
import {
  canEditDoc,
  docStatusBadge,
  formatDocBytes,
  formatDocUpdatedAgo,
  insertMarkdownImageAtSelection,
  parseUnifiedDiff,
  resolveDiffPair,
  resolveSelectedDocSlug,
  validateDocDraft,
} from './docUi.js';

describe('docUi helpers', () => {
  it('parses unified diffs into typed meta/hunk/add/del/context rows without misclassifying deleted -- lines', () => {
    const diff = [
      '--- api@rev-1',
      '+++ api@rev-2',
      '@@ -1,4 +1,4 @@',
      ' # API',
      '-GET /health',
      '--- flag removed',
      '+++ counter added',
      '+GET /v1/health',
    ].join('\r\n');

    expect(parseUnifiedDiff(diff)).toEqual([
      { kind: 'meta', text: '--- api@rev-1' },
      { kind: 'meta', text: '+++ api@rev-2' },
      { kind: 'hunk', text: '@@ -1,4 +1,4 @@' },
      { kind: 'context', text: ' # API' },
      { kind: 'del', text: '-GET /health' },
      { kind: 'del', text: '--- flag removed' },
      { kind: 'add', text: '+++ counter added' },
      { kind: 'add', text: '+GET /v1/health' },
    ]);
    expect(parseUnifiedDiff('')).toEqual([]);
  });

  it('formats status badges, byte sizes, and relative timestamps', () => {
    expect(docStatusBadge('active').label).toBe('Active');
    expect(docStatusBadge('frozen').label).toBe('Frozen');
    expect(docStatusBadge('archived').label).toBe('Archived');

    expect(formatDocBytes(512)).toBe('512 B');
    expect(formatDocBytes(2048)).toBe('2.0 KB');

    const now = 1_700_000_000_000;
    expect(formatDocUpdatedAgo(now - 10_000, now)).toBe('just now');
    expect(formatDocUpdatedAgo(now - 5 * 60_000, now)).toBe('5m ago');
    expect(formatDocUpdatedAgo(now - 3 * 3_600_000, now)).toBe('3h ago');
  });

  it('gates editing strictly on active doc + active room + canSpeak', () => {
    expect(canEditDoc({ status: 'active' }, { ended: false, canSpeak: true })).toBe(true);
    expect(canEditDoc({ status: 'frozen' }, { ended: false, canSpeak: true })).toBe(false);
    expect(canEditDoc({ status: 'archived' }, { ended: false, canSpeak: true })).toBe(false);
    expect(canEditDoc({ status: 'active' }, { ended: true, canSpeak: true })).toBe(false);
    expect(canEditDoc({ status: 'active' }, { ended: false, canSpeak: false })).toBe(false);
    expect(canEditDoc(null, { ended: false, canSpeak: true })).toBe(false);
  });

  it('preserves selected slug when still present and falls back to first doc otherwise', () => {
    const docs = [{ slug: 'prd' }, { slug: 'api-contract' }];
    expect(resolveSelectedDocSlug(docs, 'api-contract')).toBe('api-contract');
    expect(resolveSelectedDocSlug(docs, 'deleted-slug')).toBe('prd');
    expect(resolveSelectedDocSlug(docs, null)).toBe('prd');
    expect(resolveSelectedDocSlug([], 'prd')).toBeNull();
  });

  it('chooses sensible diff revision pairs from newest-first history', () => {
    expect(resolveDiffPair([])).toBeNull();
    expect(resolveDiffPair([{ rev: 1 }])).toEqual({ fromRev: 1, toRev: 1 });
    expect(resolveDiffPair([{ rev: 5 }, { rev: 4 }, { rev: 3 }])).toEqual({ fromRev: 4, toRev: 5 });
    expect(resolveDiffPair([{ rev: 5 }, { rev: 4 }, { rev: 3 }], 3, 5)).toEqual({ fromRev: 3, toRev: 5 });
    // Inverted selection clamps fromRev to an older revision
    expect(resolveDiffPair([{ rev: 5 }, { rev: 4 }, { rev: 3 }], 5, 4)).toEqual({ fromRev: 3, toRev: 4 });
    // Missing/trimmed revision falls back cleanly
    expect(resolveDiffPair([{ rev: 5 }, { rev: 4 }], 1, 5)).toEqual({ fromRev: 4, toRev: 5 });
  });

  it('validates draft slugs, UTF-8 byte limits, control chars, and metadata bounds', () => {
    const ok = validateDocDraft({ slug: 'API Contract', title: 'API Contract', content: '# Hi', summary: 'v1' });
    expect(ok).toMatchObject({ ok: true, slug: 'api-contract', title: 'API Contract', summary: 'v1', byteLength: 4 });

    const zh = validateDocDraft({ slug: '接口文档', title: '接口文档', content: '正文' });
    expect(zh.ok).toBe(true);
    if (zh.ok) expect(zh.slug).toMatch(/^doc-[0-9a-f]{8}$/);

    expect(validateDocDraft({ slug: '   !!!   ', content: 'hello' }).ok).toBe(false);
    expect(validateDocDraft({ slug: 'ok', content: 'a\u0000b' }).ok).toBe(false);
    expect(validateDocDraft({ slug: 'ok', content: 'x'.repeat(MAX_DOC_BYTES + 1) }).ok).toBe(false);
    expect(validateDocDraft({ slug: 'ok', title: 't'.repeat(MAX_DOC_TITLE_LEN + 1), content: 'ok' }).ok).toBe(false);
    expect(validateDocDraft({ slug: 'ok', summary: 's'.repeat(MAX_DOC_SUMMARY_LEN + 1), content: 'ok' }).ok).toBe(false);
  });

  it('inserts Markdown image snippets cleanly at cursor while sanitizing alt text', () => {
    const empty = insertMarkdownImageAtSelection('', 0, 0, 'shot.png', 'https://cdn.example.com/shot.png');
    expect(empty.nextContent).toBe('![shot.png](https://cdn.example.com/shot.png)');
    expect(empty.nextCaret).toBe(empty.nextContent.length);

    const mid = insertMarkdownImageAtSelection('# Spec\nDetails', 6, 6, 'UI [v2]\ncheck', 'https://cdn.example.com/ui.png');
    expect(mid.nextContent).toBe('# Spec\n\n![UI v2 check](https://cdn.example.com/ui.png)\nDetails');
  });
});
