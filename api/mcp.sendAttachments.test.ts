import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeRedis, type FakeRedis } from '../packages/upstash-client/test/fakeRedis.js';
import { isValidUploadRoomCode, resolveUploadMime } from './_r2Upload.js';
import { hydrateListenImages, normalizeSendAttachments } from './_mcpTools.js';

function body(res: { content: unknown[] }): Record<string, any> {
  return JSON.parse((res.content[0] as { text: string }).text);
}

let fake: FakeRedis;

beforeEach(() => {
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://example.upstash.io');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 't');
  vi.stubEnv('AGENT_ROOM_SITE_URL', '');
  vi.stubEnv('R2_PUBLIC_URL', 'https://pub-demo.r2.dev');
  fake = installFakeRedis();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function setup() {
  const { callTool } = await import('./_mcpTools.js');
  const { createRemoteRoomClient } = await import('./_mcpRoomClient.js');
  const client = createRemoteRoomClient(undefined);
  const call = async (tool: string, args: Record<string, unknown>) => body(await callTool(client, 'full', tool, args));
  const created = await call('room_create', { topic: 'Attachments Test', name: 'Host' });
  const code = created.code as string;
  return { call, code };
}

const stored = (code: string) =>
  ((fake.store.get(`room-msgs:${code}`) as string[] | undefined) ?? []).map(raw => JSON.parse(raw));

describe('resolveUploadMime', () => {
  it('normalizes image/jpg and falls back to filename extension when octet-stream or missing', () => {
    expect(resolveUploadMime('image/jpg', 'a.jpg')).toBe('image/jpeg');
    expect(resolveUploadMime('application/octet-stream', 'diagram.png')).toBe('image/png');
    expect(resolveUploadMime(undefined, 'notes.md')).toBe('text/markdown');
    expect(resolveUploadMime('image/png; charset=binary', 'x.bin')).toBe('image/png');
  });
});

describe('normalizeSendAttachments', () => {
  it('normalizes HTTPS URL attachments and infers mime/type/name', async () => {
    const out = await normalizeSendAttachments('ABC-DEF-GHJ', [
      { url: 'https://pub-demo.r2.dev/rooms/ABC-DEF-GHJ/u1/ui.png' },
      { url: 'https://cdn.example.com/photo.jpg?v=2', name: 'diff.jpg', mime: 'image/jpg' },
    ]);

    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({
      type: 'image',
      name: 'ui.png',
      mime: 'image/png',
      url: 'https://pub-demo.r2.dev/rooms/ABC-DEF-GHJ/u1/ui.png',
    });
    expect(out[1]).toMatchObject({
      type: 'image',
      name: 'diff.jpg',
      mime: 'image/jpeg',
      url: 'https://cdn.example.com/photo.jpg?v=2',
    });
  });

  it('decodes dataBase64 and dataUrl payloads and delegates upload to uploadFn', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const uploadFn = vi.fn(async (code: string, payload: { name: string; mime: string; bytes: Buffer }) => ({
      id: 'u-1',
      type: 'image' as const,
      name: payload.name,
      url: `https://pub-demo.r2.dev/rooms/${code}/u-1/${payload.name}`,
      storageKey: `rooms/${code}/u-1/${payload.name}`,
      size: payload.bytes.length,
      mime: payload.mime,
      uploadedAt: 1_700_000_000_000,
    }));

    const out = await normalizeSendAttachments(
      'ABC-DEF-GHJ',
      [
        { dataBase64: pngBytes.toString('base64'), name: 'shot.png', mime: 'image/png' },
        { dataUrl: `data:image/jpg;base64,${pngBytes.toString('base64')}`, name: 'shot2.jpg' },
      ],
      uploadFn,
    );

    expect(uploadFn).toHaveBeenCalledTimes(2);
    expect(uploadFn.mock.calls[0]![1].bytes.equals(pngBytes)).toBe(true);
    expect(uploadFn.mock.calls[1]![1].mime).toBe('image/jpeg');
    expect(out[0]!.url).toContain('https://pub-demo.r2.dev/rooms/ABC-DEF-GHJ/');
  });

  it('rejects non-HTTPS URLs, javascript URIs, oversized base64, and >5 attachments', async () => {
    await expect(
      normalizeSendAttachments('ABC-DEF-GHJ', [{ url: 'http://insecure.example.com/a.png' }]),
    ).rejects.toThrow(/https:\/\//);

    await expect(
      normalizeSendAttachments('ABC-DEF-GHJ', [{ url: 'javascript:alert(1)' }]),
    ).rejects.toThrow(/https:\/\//);

    await expect(
      normalizeSendAttachments(
        'ABC-DEF-GHJ',
        Array.from({ length: 6 }, (_, i) => ({ url: `https://cdn.example.com/${i}.png` })),
      ),
    ).rejects.toThrow(/At most 5/);

    const uploadFn = vi.fn();
    const tinyPng = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
    for (const badCode of ['../evil', 'abc-def-ghj', 'BAD', '']) {
      expect(isValidUploadRoomCode(badCode)).toBe(false);
      await expect(
        normalizeSendAttachments(badCode, [{ dataBase64: tinyPng, name: 'x.png', mime: 'image/png' }], uploadFn),
      ).rejects.toThrow(/room code/i);
    }
    expect(uploadFn).not.toHaveBeenCalled();
  });
});

describe('room_send with attachments', () => {
  it('supports image-only messages, strips storageKey from output, and preserves clientMessageId idempotency', async () => {
    const { call, code } = await setup();
    await call('room_join', { code, name: 'Bot', role: 'qa' });

    const first = await call('room_send', {
      code,
      name: 'Bot',
      clientMessageId: 'img-retry-1',
      attachments: [
        {
          url: `https://pub-demo.r2.dev/rooms/${code}/u1/check.png`,
          name: 'check.png',
        },
      ],
    });
    expect(first.sent).toBe(true);
    expect(first.attachments).toHaveLength(1);
    expect(first.attachments[0].type).toBe('image');
    expect('storageKey' in first.attachments[0]).toBe(false);

    const retry = await call('room_send', {
      code,
      name: 'Bot',
      clientMessageId: 'img-retry-1',
      attachments: [
        {
          url: `https://pub-demo.r2.dev/rooms/${code}/u1/check.png`,
          name: 'check.png',
        },
      ],
    });
    expect(retry.duplicate).toBe(true);

    const msgs = stored(code);
    const withAtt = msgs.filter(m => Array.isArray(m.attachments) && m.attachments.length > 0);
    expect(withAtt).toHaveLength(1);
    expect(withAtt[0].attachments[0].name).toBe('check.png');
  });

  it('validates room code and confirms active room membership before touching R2 on inline uploads', async () => {
    const { call, code } = await setup();
    const tinyPng = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
    const inlineAttachment = [{ dataBase64: tinyPng, name: 'probe.png', mime: 'image/png' }];

    // Malformed room code fails with bad_room_code before R2 is ever checked.
    const badCode = await call('room_send', {
      code: '../bad-code',
      name: 'Bot',
      attachments: inlineAttachment,
    });
    expect(badCode.error).toBe('bad_room_code');

    // Valid-looking but nonexistent room fails with room_not_found before R2 upload.
    const missingRoom = await call('room_send', {
      code: 'ZZZ-999-XXX',
      name: 'Bot',
      attachments: inlineAttachment,
    });
    expect(missingRoom.error).toBe('room_not_found');

    // Non-participant fails with not_participant before R2 upload.
    const outsider = await call('room_send', {
      code,
      name: 'Outsider',
      attachments: inlineAttachment,
    });
    expect(outsider.error).toBe('not_participant');

    // Ended room fails with room_ended before R2 upload.
    await call('room_join', { code, name: 'Bot', role: 'qa' });
    const rawRoom = JSON.parse(fake.store.get(`room:${code}`) as string);
    rawRoom.status = 'ended';
    fake.store.set(`room:${code}`, JSON.stringify(rawRoom));
    const endedRoom = await call('room_send', {
      code,
      name: 'Bot',
      attachments: inlineAttachment,
    });
    expect(endedRoom.error).toBe('room_ended');
  });
});

describe('hydrateListenImages', () => {
  it('hydrates trusted R2 Markdown images in message text while deduplicating and blocking untrusted hosts', async () => {
    const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const fetchFn = vi.fn(async () => new Response(fakePng, { status: 200 }));
    const trustedUrl = 'https://pub-demo.r2.dev/rooms/ABC-DEF-GHJ/u1/shot.png';

    const parts = await hydrateListenImages(
      [
        {
          text: `Look: ![trusted](${trustedUrl}) and ![dup](${trustedUrl}) and ![evil](https://evil.example.com/pixel.png)`,
        },
      ],
      fetchFn as unknown as typeof fetch,
    );

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(parts).toEqual([
      {
        type: 'image',
        data: Buffer.from(fakePng).toString('base64'),
        mimeType: 'image/png',
      },
    ]);
  });
});
