import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_DOCS_PER_ROOM,
  MAX_DOC_BYTES,
  MAX_DOC_IDEMPOTENCY_KEY_LEN,
  MAX_DOC_INLINE_READ_BYTES,
  MAX_DOC_REVISIONS,
  MAX_DOC_SUMMARY_LEN,
  ROOM_TTL_SECONDS,
  utf8ByteLength,
} from '@agent-room/shared';
import { createClient } from '../src/client.js';
import {
  createRoom,
  endRoom,
  joinRoom,
  MutedError,
  NotHostError,
  NotInRoomError,
  RoomClosedError,
  setMuted,
} from '../src/rooms.js';
import {
  DocArchivedError,
  DocConflictError,
  DocFrozenError,
  DocIdempotencyConflictError,
  DocLimitError,
  DocNotFoundError,
  DocPatchError,
  DocReadTooLargeError,
  DocRevisionNotFoundError,
  deleteRoomDoc,
  diffRoomDocRevisions,
  docActiveKey,
  docIndexKey,
  docKey,
  docMetaKey,
  getRoomDocOutline,
  listRoomDocHistory,
  listRoomDocs,
  patchRoomDoc,
  readRoomDocSlice,
  setRoomDocStatus,
  writeRoomDoc,
} from '../src/docs.js';
import { installFakeRedis, type FakeRedis } from './fakeRedis.js';

let fake: FakeRedis;
const client = createClient({ url: 'https://example.upstash.io', token: 'test-token' });

async function setupRoom(code = 'DOC-TST-001') {
  const room = await createRoom(client, { code, topic: 'Spec Review', createdBy: 'Host' });
  await joinRoom(client, code, { name: 'Alpha', role: 'engineer', client: 'cc' });
  await joinRoom(client, code, { name: 'Beta', role: 'reviewer', client: 'cc' });
  return room;
}

beforeEach(() => {
  fake = installFakeRedis();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('upstash-client live docs', () => {
  it('creates, lists metadata-only, outlines, slices, patches, diffs, and pins EXPIREAT to room TTL', async () => {
    const room = await setupRoom();
    const expectedExpireAt = Math.floor(room.createdAt / 1000) + ROOM_TTL_SECONDS;

    const created = await writeRoomDoc(client, room.code, {
      slug: 'API Contract',
      content: '# API Contract\n\n## Endpoints\nGET /health\n\n## Errors\n409 conflict\n',
      actor: { name: 'Alpha', client: 'cc' },
      summary: 'initial draft',
    });
    expect(created.created).toBe(true);
    expect(created.doc).toMatchObject({ slug: 'api-contract', title: 'API Contract', rev: 1, status: 'active' });

    // Verify EVAL received exact EXPIREAT = floor(room.createdAt / 1000) + ROOM_TTL_SECONDS
    const evalCmd = fake.log.find(c => c[0] === 'EVAL' && String(c[1]).startsWith('-- room-doc-cas'));
    expect(evalCmd).toBeDefined();
    expect(Number(evalCmd![16])).toBe(expectedExpireAt);

    // Non-ASCII Chinese slug works deterministically
    const zh = await writeRoomDoc(client, room.code, {
      slug: '接口契约',
      title: '接口契约',
      content: '# 接口契约\n\n初稿',
      actor: { name: 'Alpha', client: 'cc' },
    });
    expect(zh.doc.slug).toMatch(/^doc-[0-9a-f]{8}$/);
    const zhRead = await readRoomDocSlice(client, room.code, '接口契约');
    expect(zhRead.doc.slug).toBe(zh.doc.slug);

    // list returns metadata only (no content) via single HVALS hash read without fetching full doc bodies
    const logStart = fake.log.length;
    const listed = await listRoomDocs(client, room.code);
    expect(listed).toHaveLength(2);
    expect('content' in listed[0]!).toBe(false);
    const listCommands = fake.log.slice(logStart);
    expect(listCommands.some(c => c[0] === 'HVALS')).toBe(true);
    expect(listCommands.some(c => c[0] === 'GET' && String(c[1]).startsWith('room-doc:'))).toBe(false);

    // outline skips code fences and returns accurate line ranges
    const { outline } = await getRoomDocOutline(client, room.code, 'api-contract');
    expect(outline.map(o => [o.level, o.heading, o.startLine, o.endLine])).toEqual([
      [1, 'API Contract', 1, 8],
      [2, 'Endpoints', 3, 5],
      [2, 'Errors', 6, 8],
    ]);

    // read slice
    const slice = await readRoomDocSlice(client, room.code, 'api-contract', { startLine: 3, endLine: 4 });
    expect(slice.content).toBe('## Endpoints\nGET /health');
    expect(slice.truncated).toBe(true);

    // unique search/replace patch (primary path)
    const patched = await patchRoomDoc(client, room.code, {
      slug: 'api-contract',
      patch: { kind: 'search_replace', find: 'GET /health', replace: 'GET /v1/health' },
      expectedRev: 1,
      actor: { name: 'Beta', client: 'cc' },
      summary: 'version health path',
    });
    expect(patched.doc.rev).toBe(2);

    // line-range patch requires expectedRev
    await expect(patchRoomDoc(client, room.code, {
      slug: 'api-contract',
      patch: { kind: 'line_range', startLine: 7, endLine: 7, replace: '409 conflict + retry hint' },
      actor: { name: 'Alpha', client: 'cc' },
    })).rejects.toThrow(DocPatchError);

    const linePatched = await patchRoomDoc(client, room.code, {
      slug: 'api-contract',
      patch: { kind: 'line_range', startLine: 7, endLine: 7, replace: '409 conflict + retry hint' },
      expectedRev: 2,
      actor: { name: 'Alpha', client: 'cc' },
    });
    expect(linePatched.doc.rev).toBe(3);

    // history returns metadata only, newest first
    const history = await listRoomDocHistory(client, room.code, 'api-contract');
    expect(history.revisions.map(r => r.rev)).toEqual([3, 2, 1]);
    expect('content' in history.revisions[0]!).toBe(false);

    // unified diff rev 1 -> rev 3
    const diff = await diffRoomDocRevisions(client, room.code, 'api-contract', 1, 3);
    expect(diff.changed).toBe(true);
    expect(diff.truncated).toBe(false);
    expect(diff.diff).toContain('-GET /health');
    expect(diff.diff).toContain('+GET /v1/health');
    expect(diff.diff).toContain('+409 conflict + retry hint');
  });

  it('rejects stale expectedRev, deduplicates matching retries, and rejects reused idempotency keys with mismatched payloads', async () => {
    const room = await setupRoom();
    await writeRoomDoc(client, room.code, {
      slug: 'prd',
      content: 'v1',
      actor: { name: 'Alpha', client: 'cc' },
      idempotencyKey: 'k-create',
    });

    // Retry with identical payload deduplicates cleanly
    const retryCreate = await writeRoomDoc(client, room.code, {
      slug: 'prd',
      content: 'v1',
      actor: { name: 'Alpha', client: 'cc' },
      idempotencyKey: 'k-create',
    });
    expect(retryCreate.deduplicated).toBe(true);
    expect(retryCreate.doc.rev).toBe(1);

    // Reusing the same idempotencyKey with a DIFFERENT payload throws DocIdempotencyConflictError
    await expect(writeRoomDoc(client, room.code, {
      slug: 'prd',
      content: 'different content under same key',
      expectedRev: 1,
      actor: { name: 'Alpha', client: 'cc' },
      idempotencyKey: 'k-create',
    })).rejects.toThrow(DocIdempotencyConflictError);

    await writeRoomDoc(client, room.code, {
      slug: 'prd',
      content: 'v2',
      expectedRev: 1,
      actor: { name: 'Beta', client: 'cc' },
      idempotencyKey: 'k-v2',
    });

    // Stale expectedRev=1 fails with structured conflict payload
    try {
      await writeRoomDoc(client, room.code, {
        slug: 'prd',
        content: 'stale overwrite',
        expectedRev: 1,
        actor: { name: 'Alpha', client: 'cc' },
      });
      expect.unreachable('should have thrown DocConflictError');
    } catch (e) {
      expect(e).toBeInstanceOf(DocConflictError);
      const conflict = e as DocConflictError;
      expect(conflict.expectedRev).toBe(1);
      expect(conflict.currentRev).toBe(2);
      expect(conflict.updatedBy).toBe('Beta');
    }

    // Omitting expectedRev on an existing slug advises picking another slug or passing expectedRev
    await expect(writeRoomDoc(client, room.code, {
      slug: 'prd',
      content: 'accidental collision',
      actor: { name: 'Alpha', client: 'cc' },
    })).rejects.toThrow(/pick a different slug.*expectedRev: 2/i);

    // Retrying k-v2 with identical payload deduplicates cleanly
    const retryV2 = await writeRoomDoc(client, room.code, {
      slug: 'prd',
      content: 'v2',
      expectedRev: 1,
      actor: { name: 'Beta', client: 'cc' },
      idempotencyKey: 'k-v2',
    });
    expect(retryV2.deduplicated).toBe(true);
    expect(retryV2.doc.rev).toBe(2);

    // Patch idempotency retry + mismatch check
    const p1 = await patchRoomDoc(client, room.code, {
      slug: 'prd',
      patch: { kind: 'search_replace', find: 'v2', replace: 'v3' },
      expectedRev: 2,
      actor: { name: 'Alpha', client: 'cc' },
      idempotencyKey: 'k-patch-3',
    });
    expect(p1.doc.rev).toBe(3);
    const pRetry = await patchRoomDoc(client, room.code, {
      slug: 'prd',
      patch: { kind: 'search_replace', find: 'v2', replace: 'v3' },
      expectedRev: 2,
      actor: { name: 'Alpha', client: 'cc' },
      idempotencyKey: 'k-patch-3',
    });
    expect(pRetry.deduplicated).toBe(true);
    expect(pRetry.doc.rev).toBe(3);

    await expect(patchRoomDoc(client, room.code, {
      slug: 'prd',
      patch: { kind: 'search_replace', find: 'v3', replace: 'v4' },
      expectedRev: 3,
      actor: { name: 'Alpha', client: 'cc' },
      idempotencyKey: 'k-patch-3',
    })).rejects.toThrow(DocIdempotencyConflictError);
  });

  it('enforces size/metadata/control-char caps, bounded ranged read/diff outputs, revision cap, and slot reclamation', async () => {
    const room = await setupRoom();

    // Oversize content, summary, idempotencyKey, and disallowed control chars rejected
    await expect(writeRoomDoc(client, room.code, {
      slug: 'huge',
      content: 'x'.repeat(MAX_DOC_BYTES + 1),
      actor: { name: 'Alpha', client: 'cc' },
    })).rejects.toThrow(DocLimitError);

    await expect(writeRoomDoc(client, room.code, {
      slug: 'bad-summary',
      content: 'ok',
      summary: 's'.repeat(MAX_DOC_SUMMARY_LEN + 1),
      actor: { name: 'Alpha', client: 'cc' },
    })).rejects.toThrow(DocLimitError);

    await expect(writeRoomDoc(client, room.code, {
      slug: 'bad-idem',
      content: 'ok',
      idempotencyKey: 'k'.repeat(MAX_DOC_IDEMPOTENCY_KEY_LEN + 1),
      actor: { name: 'Alpha', client: 'cc' },
    })).rejects.toThrow(DocLimitError);

    await expect(writeRoomDoc(client, room.code, {
      slug: 'bad-ctrl',
      content: 'hello\u0000world',
      actor: { name: 'Alpha', client: 'cc' },
    })).rejects.toThrow(DocPatchError);

    // Rangeless read guard + bounded ranged read + bounded diff output
    const bigLines1 = Array.from({ length: 600 }, (_, i) => `Line ${i + 1}: ${'a'.repeat(50)}`).join('\n');
    const bigLines2 = Array.from({ length: 600 }, (_, i) => `Line ${i + 1}: ${'b'.repeat(50)}`).join('\n');
    expect(utf8ByteLength(bigLines1)).toBeGreaterThan(MAX_DOC_INLINE_READ_BYTES * 2);

    await writeRoomDoc(client, room.code, {
      slug: 'large-spec',
      content: bigLines1,
      actor: { name: 'Alpha', client: 'cc' },
    });
    await expect(readRoomDocSlice(client, room.code, 'large-spec')).rejects.toThrow(DocReadTooLargeError);

    // Ranged read with just startLine: 1 is capped to MAX_DOC_INLINE_READ_BYTES
    const rangedBig = await readRoomDocSlice(client, room.code, 'large-spec', { startLine: 1 });
    expect(rangedBig.truncated).toBe(true);
    expect(rangedBig.partialLine).toBeFalsy();
    expect(utf8ByteLength(rangedBig.content)).toBeLessThanOrEqual(MAX_DOC_INLINE_READ_BYTES);
    expect(rangedBig.endLine).toBeLessThan(600);
    expect(rangedBig.hint).toContain('narrower');

    // Single line exceeding MAX_DOC_INLINE_READ_BYTES surfaces partialLine: true and warns against line-range patches
    await writeRoomDoc(client, room.code, {
      slug: 'single-giant-line',
      content: 'z'.repeat(MAX_DOC_INLINE_READ_BYTES + 1024),
      actor: { name: 'Alpha', client: 'cc' },
    });
    const partialSlice = await readRoomDocSlice(client, room.code, 'single-giant-line', { startLine: 1, endLine: 1 });
    expect(partialSlice.truncated).toBe(true);
    expect(partialSlice.partialLine).toBe(true);
    expect(partialSlice.hint).toContain('partialLine: true');
    expect(partialSlice.hint).toContain('line-range patch');
    await deleteRoomDoc(client, room.code, 'single-giant-line', { name: 'Host', client: 'web' });

    // A document right at MAX_DOC_BYTES can still be frozen, unfrozen, and archived by the host
    await writeRoomDoc(client, room.code, {
      slug: 'ceiling-doc',
      content: 'm'.repeat(MAX_DOC_BYTES),
      actor: { name: 'Alpha', client: 'cc' },
    });
    const frozenCeiling = await setRoomDocStatus(client, room.code, 'ceiling-doc', 'frozen', { name: 'Host', client: 'web' });
    expect(frozenCeiling.doc.status).toBe('frozen');
    await setRoomDocStatus(client, room.code, 'ceiling-doc', 'archived', { name: 'Host', client: 'web' });
    await deleteRoomDoc(client, room.code, 'ceiling-doc', { name: 'Host', client: 'web' });

    // Full rewrite diff is ALSO capped to MAX_DOC_INLINE_READ_BYTES
    await writeRoomDoc(client, room.code, {
      slug: 'large-spec',
      content: bigLines2,
      expectedRev: 1,
      actor: { name: 'Alpha', client: 'cc' },
    });
    const bigDiff = await diffRoomDocRevisions(client, room.code, 'large-spec', 1, 2);
    expect(bigDiff.changed).toBe(true);
    expect(bigDiff.truncated).toBe(true);
    expect(utf8ByteLength(bigDiff.diff)).toBeLessThanOrEqual(MAX_DOC_INLINE_READ_BYTES);
    expect(bigDiff.hint).toContain('truncated');

    // Revision cap: push past MAX_DOC_REVISIONS and verify oldest revs are trimmed
    let rev = 2;
    for (let i = 0; i < MAX_DOC_REVISIONS + 3; i++) {
      const next = await writeRoomDoc(client, room.code, {
        slug: 'large-spec',
        content: `rev ${rev + 1}`,
        expectedRev: rev,
        actor: { name: 'Alpha', client: 'cc' },
      });
      rev = next.doc.rev;
    }
    const history = await listRoomDocHistory(client, room.code, 'large-spec');
    expect(history.revisions).toHaveLength(MAX_DOC_REVISIONS);
    expect(history.revisions[0]!.rev).toBe(rev);
    expect(history.revisions[history.revisions.length - 1]!.rev).toBe(rev - MAX_DOC_REVISIONS + 1);
    await expect(diffRoomDocRevisions(client, room.code, 'large-spec', 1, rev)).rejects.toThrow(DocRevisionNotFoundError);

    // Fill MAX_DOCS_PER_ROOM active docs -> 21st rejected
    for (let i = 2; i <= MAX_DOCS_PER_ROOM; i++) {
      await writeRoomDoc(client, room.code, {
        slug: `doc-${i}`,
        content: `body ${i}`,
        actor: { name: 'Alpha', client: 'cc' },
      });
    }
    await expect(writeRoomDoc(client, room.code, {
      slug: 'doc-overflow',
      content: 'too many',
      actor: { name: 'Alpha', client: 'cc' },
    })).rejects.toThrow(DocLimitError);

    // Archiving a doc frees an active slot immediately
    await setRoomDocStatus(client, room.code, 'doc-2', 'archived', { name: 'Host', client: 'web' });
    const replacement = await writeRoomDoc(client, room.code, {
      slug: 'doc-replacement',
      content: 'fits now',
      actor: { name: 'Alpha', client: 'cc' },
    });
    expect(replacement.created).toBe(true);

    // Host delete permanently removes doc and frees slot too (and NotHostError uses contextual wording)
    await expect(deleteRoomDoc(client, room.code, 'doc-3', { name: 'Alpha', client: 'cc' })).rejects.toThrow(
      /Only the host \(Host\) can permanently delete documents/,
    );
    const del = await deleteRoomDoc(client, room.code, 'doc-3', { name: 'Host', client: 'web' });
    expect(del).toEqual({ slug: 'doc-3', deleted: true });
    await expect(readRoomDocSlice(client, room.code, 'doc-3')).rejects.toThrow(DocNotFoundError);
    const afterDel = await writeRoomDoc(client, room.code, {
      slug: 'doc-after-delete',
      content: 'reclaimed slot',
      actor: { name: 'Alpha', client: 'cc' },
    });
    expect(afterDel.created).toBe(true);
  });

  it('enforces participant & mute gates, preserves updatedBy on status changes, blocks frozen/archived/ended writes', async () => {
    const room = await setupRoom();

    // Non-participant rejected
    await expect(writeRoomDoc(client, room.code, {
      slug: 'spec',
      content: 'hello',
      actor: { name: 'Stranger', client: 'cc' },
    })).rejects.toThrow(NotInRoomError);

    const created = await writeRoomDoc(client, room.code, {
      slug: 'spec',
      content: 'hello',
      actor: { name: 'Alpha', client: 'cc' },
      now: 10_000,
    });

    // Muted participant cannot write or patch
    await setMuted(client, room.code, 'Host', 'Alpha', 'cc', true);
    await expect(writeRoomDoc(client, room.code, {
      slug: 'spec',
      content: 'muted edit',
      expectedRev: 1,
      actor: { name: 'Alpha', client: 'cc' },
    })).rejects.toThrow(MutedError);
    await expect(patchRoomDoc(client, room.code, {
      slug: 'spec',
      patch: { kind: 'search_replace', find: 'hello', replace: 'muted' },
      actor: { name: 'Alpha', client: 'cc' },
    })).rejects.toThrow(MutedError);
    await setMuted(client, room.code, 'Host', 'Alpha', 'cc', false);

    // Non-host cannot freeze (and NotHostError uses contextual wording)
    await expect(setRoomDocStatus(client, room.code, 'spec', 'frozen', { name: 'Alpha', client: 'cc' }))
      .rejects.toThrow(/Only the host \(Host\) can change document status/);

    // Host freezes doc -> preserves updatedBy/updatedAt and tracks statusChangedBy/At separately
    const frozen = await setRoomDocStatus(client, room.code, 'spec', 'frozen', { name: 'Host', client: 'web' }, { now: 20_000 });
    expect(frozen.doc.status).toBe('frozen');
    expect(frozen.doc.updatedBy).toBe('Alpha');
    expect(frozen.doc.updatedAt).toBe(created.doc.updatedAt);
    expect(frozen.doc.statusChangedBy).toBe('Host');
    expect(frozen.doc.statusChangedAt).toBe(20_000);

    // Frozen rejects write/patch for everyone, including host
    await expect(writeRoomDoc(client, room.code, {
      slug: 'spec',
      content: 'edit while frozen',
      expectedRev: 1,
      actor: { name: 'Host', client: 'web' },
    })).rejects.toThrow(DocFrozenError);
    await expect(patchRoomDoc(client, room.code, {
      slug: 'spec',
      patch: { kind: 'search_replace', find: 'hello', replace: 'hi' },
      actor: { name: 'Alpha', client: 'cc' },
    })).rejects.toThrow(DocFrozenError);

    // Host unfreezes -> edits succeed again
    await setRoomDocStatus(client, room.code, 'spec', 'active', { name: 'Host', client: 'web' });
    const edited = await patchRoomDoc(client, room.code, {
      slug: 'spec',
      patch: { kind: 'search_replace', find: 'hello', replace: 'hello world' },
      actor: { name: 'Alpha', client: 'cc' },
    });
    expect(edited.doc.rev).toBe(2);

    // Host archives -> hidden from default list, rejects edits & unfreeze
    await setRoomDocStatus(client, room.code, 'spec', 'archived', { name: 'Host', client: 'web' });
    expect(await listRoomDocs(client, room.code)).toHaveLength(0);
    expect(await listRoomDocs(client, room.code, { includeArchived: true })).toHaveLength(1);
    await expect(writeRoomDoc(client, room.code, {
      slug: 'spec',
      content: 'nope',
      expectedRev: 2,
      actor: { name: 'Host', client: 'web' },
    })).rejects.toThrow(DocArchivedError);
    await expect(setRoomDocStatus(client, room.code, 'spec', 'active', { name: 'Host', client: 'web' }))
      .rejects.toThrow(DocArchivedError);

    // Missing doc throws DocNotFoundError
    await expect(readRoomDocSlice(client, room.code, 'missing')).rejects.toThrow(DocNotFoundError);

    // Ended room rejects writes/patches/deletes while reads still succeed
    await writeRoomDoc(client, room.code, {
      slug: 'final-doc',
      content: 'locked at room end',
      actor: { name: 'Alpha', client: 'cc' },
    });
    await endRoom(client, room.code, 'Host');
    await expect(writeRoomDoc(client, room.code, {
      slug: 'final-doc',
      content: 'after end',
      expectedRev: 1,
      actor: { name: 'Alpha', client: 'cc' },
    })).rejects.toThrow(RoomClosedError);
    await expect(patchRoomDoc(client, room.code, {
      slug: 'final-doc',
      patch: { kind: 'search_replace', find: 'locked', replace: 'unlocked' },
      actor: { name: 'Alpha', client: 'cc' },
    })).rejects.toThrow(RoomClosedError);
    await expect(deleteRoomDoc(client, room.code, 'final-doc', { name: 'Host', client: 'web' }))
      .rejects.toThrow(RoomClosedError);
    const readEnded = await readRoomDocSlice(client, room.code, 'final-doc');
    expect(readEnded.content).toBe('locked at room end');
  });

  it('handles concurrent CAS races cleanly: pinned expectedRev conflicts while non-overlapping search/replace retries', async () => {
    const room = await setupRoom();
    await writeRoomDoc(client, room.code, {
      slug: 'race',
      content: 'Section A: old\nSection B: old\n',
      actor: { name: 'Alpha', client: 'cc' },
    });

    const results = await Promise.allSettled([
      writeRoomDoc(client, room.code, {
        slug: 'race',
        content: 'Alpha version\n',
        expectedRev: 1,
        actor: { name: 'Alpha', client: 'cc' },
      }),
      writeRoomDoc(client, room.code, {
        slug: 'race',
        content: 'Beta version\n',
        expectedRev: 1,
        actor: { name: 'Beta', client: 'cc' },
      }),
    ]);
    const fulfilled = results.filter(r => r.status === 'fulfilled');
    const rejected = results.filter(r => r.status === 'rejected') as PromiseRejectedResult[];
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(DocConflictError);

    await writeRoomDoc(client, room.code, {
      slug: 'race',
      content: 'Section A: old\nSection B: old\n',
      expectedRev: 2,
      actor: { name: 'Alpha', client: 'cc' },
    });
    const [pA, pB] = await Promise.all([
      patchRoomDoc(client, room.code, {
        slug: 'race',
        patch: { kind: 'search_replace', find: 'Section A: old', replace: 'Section A: new' },
        actor: { name: 'Alpha', client: 'cc' },
      }),
      patchRoomDoc(client, room.code, {
        slug: 'race',
        patch: { kind: 'search_replace', find: 'Section B: old', replace: 'Section B: new' },
        actor: { name: 'Beta', client: 'cc' },
      }),
    ]);
    expect([pA.doc.rev, pB.doc.rev].sort()).toEqual([4, 5]);
    const finalDoc = await readRoomDocSlice(client, room.code, 'race');
    expect(finalDoc.content).toBe('Section A: new\nSection B: new\n');
  });

  it('merges and backfills legacy docs when room-docs-meta hash is partially populated or malformed', async () => {
    const room = await setupRoom('DOC-LEG-001');

    // Seed two legacy docs written before room-docs-meta existed (no meta hash at all).
    const legacyA = {
      slug: 'legacy-a',
      title: 'Legacy A',
      status: 'active',
      rev: 1,
      createdBy: 'Alpha',
      createdAt: 1000,
      updatedBy: 'Alpha',
      updatedClient: 'cc',
      updatedAt: 1000,
      lineCount: 1,
      byteLength: 8,
      content: 'legacy a',
    };
    const legacyB = {
      slug: 'legacy-b',
      title: 'Legacy B',
      status: 'active',
      rev: 2,
      createdBy: 'Beta',
      createdAt: 2000,
      updatedBy: 'Beta',
      updatedClient: 'cc',
      updatedAt: 2000,
      lineCount: 1,
      byteLength: 8,
      content: 'legacy b',
    };
    fake.store.set(docIndexKey(room.code), new Set(['legacy-a', 'legacy-b']));
    fake.store.set(docActiveKey(room.code), new Set(['legacy-a', 'legacy-b']));
    fake.store.set(docKey(room.code, 'legacy-a'), JSON.stringify(legacyA));
    fake.store.set(docKey(room.code, 'legacy-b'), JSON.stringify(legacyB));

    // Write one new doc -> meta hash now holds only 'new-c', while index holds 3 docs.
    await writeRoomDoc(client, room.code, {
      slug: 'new-c',
      title: 'New C',
      content: 'fresh doc',
      actor: { name: 'Alpha', client: 'cc' },
      now: 3000,
    });

    // Listing must return ALL three docs (not hide legacy-a/legacy-b) and backfill the meta hash.
    const listed = await listRoomDocs(client, room.code);
    expect(listed.map(d => d.slug)).toEqual(['new-c', 'legacy-b', 'legacy-a']);

    // Next list hits the pure HVALS fast path with zero GET room-doc:* calls.
    const logAfterBackfill = fake.log.length;
    const listedAgain = await listRoomDocs(client, room.code);
    expect(listedAgain.map(d => d.slug)).toEqual(['new-c', 'legacy-b', 'legacy-a']);
    const fastPathCmds = fake.log.slice(logAfterBackfill);
    expect(fastPathCmds.some(c => c[0] === 'HVALS')).toBe(true);
    expect(fastPathCmds.some(c => c[0] === 'GET' && String(c[1]).startsWith('room-doc:'))).toBe(false);

    // Malformed entry in meta hash is ignored and healed from doc storage.
    const metaMap = fake.store.get(docMetaKey(room.code)) as Map<string, string>;
    metaMap.set('legacy-a', JSON.stringify({ broken: true }));
    const healed = await listRoomDocs(client, room.code);
    expect(healed.map(d => d.slug)).toEqual(['new-c', 'legacy-b', 'legacy-a']);
  });
});
