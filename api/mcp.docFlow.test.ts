// End-to-end live document flow over MCP with no HTTP room server:
// create -> list/outline/read slice -> unique patch -> conflict payload ->
// line-range patch with expectedRev -> idempotency retry -> history/diff ->
// large-doc read guard -> host freeze/unfreeze/archive -> ended room read-only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_DOC_BYTES, MAX_DOC_INLINE_READ_BYTES, MAX_DOC_SUMMARY_LEN, utf8ByteLength } from '@agent-room/shared';
import { setMuted } from '@agent-room/upstash-client';
import { installFakeRedis, type FakeRedis } from '../packages/upstash-client/test/fakeRedis.js';

function body(res: { content: unknown[] }): Record<string, any> {
  return JSON.parse((res.content[0] as { text: string }).text);
}

let fake: FakeRedis;

beforeEach(() => {
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://example.upstash.io');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 't');
  fake = installFakeRedis();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('live documents (room_doc) over MCP', () => {
  it('supports outline -> read slice -> patch, CAS conflicts, idempotency, announcements, freeze, and ended rooms', async () => {
    const { callTool } = await import('./_mcpTools.js');
    const { createRemoteRoomClient } = await import('./_mcpRoomClient.js');
    const client = createRemoteRoomClient(undefined);

    const created = body(await callTool(client, 'full', 'room_create', { topic: 'API Spec', name: 'Host' }));
    const code = created.code as string;
    const hostKey = created.hostKey as string;
    body(await callTool(client, 'full', 'room_join', { code, name: 'Alpha' }));
    body(await callTool(client, 'full', 'room_join', { code, name: 'Beta' }));

    // 1. Alpha creates a doc
    const doc1 = body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'write',
      name: 'Alpha',
      slug: 'api-contract',
      title: 'API Contract',
      content: '# API Contract\n\n## Auth\nBearer token\n\n## Rate Limits\n100 req/min\n',
      summary: 'initial spec',
    }));
    expect(doc1.created).toBe(true);
    expect(doc1.doc).toMatchObject({ slug: 'api-contract', rev: 1, status: 'active' });

    // System message announced to the room
    const sysMessages = () =>
      ((fake.store.get(`room-msgs:${code}`) as string[] | undefined) ?? [])
        .map(raw => JSON.parse(raw))
        .filter((m: { type: string; metadata?: { eventType?: string } }) => m.type === 'sys' && m.metadata?.eventType === 'doc_updated');
    expect(sysMessages()).toHaveLength(1);
    expect(sysMessages()[0].text).toBe('Alpha created "api-contract" (rev 1)');

    // 2. Beta lists (metadata only), checks outline, reads a line slice
    const listed = body(await callTool(client, 'full', 'room_doc', { code, action: 'list' }));
    expect(listed.docs).toHaveLength(1);
    expect(listed.docs[0].content).toBeUndefined();

    const outlined = body(await callTool(client, 'full', 'room_doc', { code, action: 'outline', slug: 'api-contract' }));
    expect(outlined.outline.map((o: { heading: string; startLine: number }) => [o.heading, o.startLine])).toEqual([
      ['API Contract', 1],
      ['Auth', 3],
      ['Rate Limits', 6],
    ]);

    const slice = body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'read',
      slug: 'api-contract',
      startLine: 6,
      endLine: 7,
    }));
    expect(slice.content).toBe('## Rate Limits\n100 req/min');
    expect(slice.truncated).toBe(true);

    // 3. Beta patches with unique search/replace (primary path)
    const patched = body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'patch',
      name: 'Beta',
      slug: 'api-contract',
      find: '100 req/min',
      replace: '300 req/min',
      expectedRev: 1,
      summary: 'bump rate limit',
    }));
    expect(patched.doc.rev).toBe(2);
    expect(sysMessages().at(-1).text).toBe('Beta updated "api-contract" to rev 2');

    // 4. Stale expectedRev returns structured doc_conflict payload without overwriting
    const conflict = body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'write',
      name: 'Alpha',
      slug: 'api-contract',
      content: 'stale overwrite',
      expectedRev: 1,
    }));
    expect(conflict).toMatchObject({
      error: 'doc_conflict',
      slug: 'api-contract',
      expectedRev: 1,
      currentRev: 2,
      updatedBy: 'Beta',
    });

    // 5. Line-range patch refuses missing expectedRev, succeeds when matched, and deduplicates retries
    const missingRev = body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'patch',
      name: 'Alpha',
      slug: 'api-contract',
      startLine: 4,
      endLine: 4,
      replace: 'OAuth2 Bearer token',
    }));
    expect(missingRev.error).toBe('doc_expected_rev_required');

    const linePatch = body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'patch',
      name: 'Alpha',
      slug: 'api-contract',
      startLine: 4,
      endLine: 4,
      replace: 'OAuth2 Bearer token',
      expectedRev: 2,
      idempotencyKey: 'patch-auth-1',
    }));
    expect(linePatch.doc.rev).toBe(3);

    const sysCountBeforeRetry = sysMessages().length;
    const retried = body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'patch',
      name: 'Alpha',
      slug: 'api-contract',
      startLine: 4,
      endLine: 4,
      replace: 'OAuth2 Bearer token',
      expectedRev: 2,
      idempotencyKey: 'patch-auth-1',
    }));
    expect(retried.deduplicated).toBe(true);
    expect(retried.doc.rev).toBe(3);
    expect(sysMessages()).toHaveLength(sysCountBeforeRetry);

    // Reusing the same idempotencyKey with a DIFFERENT patch returns doc_idempotency_mismatch
    const mismatch = body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'patch',
      name: 'Alpha',
      slug: 'api-contract',
      find: '300 req/min',
      replace: '999 req/min',
      expectedRev: 3,
      idempotencyKey: 'patch-auth-1',
    }));
    expect(mismatch.error).toBe('doc_idempotency_mismatch');

    // Overlong summary rejected (and maps to HTTP 400 at the client seam, oversize body maps to 413)
    const badSummary = body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'patch',
      name: 'Alpha',
      slug: 'api-contract',
      find: '300 req/min',
      replace: '400 req/min',
      expectedRev: 3,
      summary: 'x'.repeat(MAX_DOC_SUMMARY_LEN + 1),
    }));
    expect(badSummary.error).toBe('doc_limit');
    await expect(client.post({
      action: 'docWrite',
      code,
      name: 'Alpha',
      slug: 'too-big',
      content: 'x'.repeat(MAX_DOC_BYTES + 1),
    })).rejects.toMatchObject({ status: 413, code: 'doc_limit' });
    await expect(client.post({
      action: 'docWrite',
      code,
      name: 'Alpha',
      slug: 'bad-meta',
      content: 'ok',
      summary: 's'.repeat(MAX_DOC_SUMMARY_LEN + 1),
    })).rejects.toMatchObject({ status: 400, code: 'doc_limit' });

    // Muted participant cannot write or patch and emits no system message
    await setMuted(client.store, code, 'Host', 'Alpha', 'cc', true);
    const sysBeforeMute = sysMessages().length;
    const mutedWrite = body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'patch',
      name: 'Alpha',
      slug: 'api-contract',
      find: '300 req/min',
      replace: '400 req/min',
    }));
    expect(mutedWrite.error).toBe('muted');
    expect(mutedWrite.hint).toContain('edit documents while muted');
    expect(sysMessages()).toHaveLength(sysBeforeMute);
    await setMuted(client.store, code, 'Host', 'Alpha', 'cc', false);

    // 6. history (metadata only) and diff rev 1 -> rev 3
    const history = body(await callTool(client, 'full', 'room_doc', { code, action: 'history', slug: 'api-contract' }));
    expect(history.revisions.map((r: { rev: number }) => r.rev)).toEqual([3, 2, 1]);
    expect(history.revisions[0].content).toBeUndefined();

    const diff = body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'diff',
      slug: 'api-contract',
      fromRev: 1,
      toRev: 3,
    }));
    expect(diff.changed).toBe(true);
    expect(diff.diff).toContain('-Bearer token');
    expect(diff.diff).toContain('+OAuth2 Bearer token');
    expect(diff.diff).toContain('+300 req/min');

    // 7. Large doc refuses rangeless read and points to outline
    const bigContent = Array.from({ length: 400 }, (_, i) => `Section line ${i + 1}: ${'x'.repeat(50)}`).join('\n');
    expect(bigContent.length).toBeGreaterThan(MAX_DOC_INLINE_READ_BYTES);
    body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'write',
      name: 'Alpha',
      slug: 'big-prd',
      content: bigContent,
    }));
    const tooLarge = body(await callTool(client, 'full', 'room_doc', { code, action: 'read', slug: 'big-prd' }));
    expect(tooLarge.error).toBe('doc_read_too_large');
    expect(tooLarge.hint).toContain('outline');

    // Ranged read with startLine: 1 alone is still bounded to MAX_DOC_INLINE_READ_BYTES
    const rangedBig = body(await callTool(client, 'full', 'room_doc', { code, action: 'read', slug: 'big-prd', startLine: 1 }));
    expect(rangedBig.truncated).toBe(true);
    expect(utf8ByteLength(rangedBig.content)).toBeLessThanOrEqual(MAX_DOC_INLINE_READ_BYTES);
    expect(rangedBig.hint).toContain('narrower');

    // Single line exceeding MAX_DOC_INLINE_READ_BYTES returns partialLine: true and warns against line-range patches
    body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'write',
      name: 'Alpha',
      slug: 'giant-line',
      content: 'a'.repeat(MAX_DOC_INLINE_READ_BYTES + 512),
    }));
    const partialRead = body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'read',
      slug: 'giant-line',
      startLine: 1,
      endLine: 1,
    }));
    expect(partialRead.partialLine).toBe(true);
    expect(partialRead.hint).toContain('partialLine: true');
    body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'delete',
      name: 'Host',
      slug: 'giant-line',
      hostKey,
    }));

    // Non-ASCII Chinese slug works deterministically; delete requires hostKey even when claiming Host's name
    const zhCreated = body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'write',
      name: 'Alpha',
      slug: '产品方案',
      title: '产品方案',
      content: '# 产品方案\n内容',
    }));
    expect(zhCreated.doc.slug).toMatch(/^doc-[0-9a-f]{8}$/);
    const unverifiedDel = body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'delete',
      name: 'Host',
      slug: '产品方案',
    }));
    expect(unverifiedDel.error).toBe('not_host');
    expect(unverifiedDel.hint).toContain('hostKey');
    const stillThere = body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'read',
      slug: '产品方案',
    }));
    expect(stillThere.content).toContain('# 产品方案');
    const zhDel = body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'delete',
      name: 'Host',
      slug: '产品方案',
      hostKey,
    }));
    expect(zhDel).toMatchObject({ slug: zhCreated.doc.slug, deleted: true });

    // 8. Host-only freeze / unfreeze / archive
    const nonHostFreeze = body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'freeze',
      name: 'Alpha',
      slug: 'api-contract',
    }));
    expect(nonHostFreeze.error).toBe('not_host');

    const frozen = body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'freeze',
      name: 'Host',
      slug: 'api-contract',
      hostKey,
    }));
    expect(frozen.doc.status).toBe('frozen');
    expect(frozen.doc.updatedBy).toBe('Alpha');
    expect(frozen.doc.statusChangedBy).toBe('Host');
    expect(sysMessages().at(-1).text).toBe('Host froze "api-contract" at rev 3');
    expect(sysMessages().at(-1).metadata.docActor).toBe('Host');

    // Frozen rejects write/patch for everyone, including host
    const blockedEdit = body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'patch',
      name: 'Host',
      slug: 'api-contract',
      find: '300 req/min',
      replace: '500 req/min',
    }));
    expect(blockedEdit.error).toBe('doc_frozen');

    body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'unfreeze',
      name: 'Host',
      slug: 'api-contract',
      hostKey,
    }));
    const afterUnfreeze = body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'patch',
      name: 'Alpha',
      slug: 'api-contract',
      find: '300 req/min',
      replace: '500 req/min',
    }));
    expect(afterUnfreeze.doc.rev).toBe(4);

    // One-way archive also requires hostKey over MCP even when claiming Host's name
    body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'write',
      name: 'Alpha',
      slug: 'to-archive',
      content: 'archive target',
    }));
    const unverifiedArchive = body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'archive',
      name: 'Host',
      slug: 'to-archive',
    }));
    expect(unverifiedArchive.error).toBe('not_host');
    expect(unverifiedArchive.hint).toContain('hostKey');
    const archivedOk = body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'archive',
      name: 'Host',
      slug: 'to-archive',
      hostKey,
    }));
    expect(archivedOk.doc.status).toBe('archived');

    // 9. Ended room rejects writes while reads remain available
    body(await callTool(client, 'full', 'room_end', { code, name: 'Host', hostKey }));
    const endedWrite = body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'patch',
      name: 'Alpha',
      slug: 'api-contract',
      find: '500 req/min',
      replace: '600 req/min',
    }));
    expect(endedWrite.error).toBe('room_ended');
    expect(endedWrite.hint).toContain('read-only');

    const readAfterEnd = body(await callTool(client, 'full', 'room_doc', {
      code,
      action: 'read',
      slug: 'api-contract',
    }));
    expect(readAfterEnd.content).toContain('500 req/min');
  });
});
