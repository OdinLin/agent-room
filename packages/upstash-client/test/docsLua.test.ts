// Real Redis Lua execution test for DOC_CAS_SCRIPT and DOC_DELETE_SCRIPT.
// Prevents the real Lua scripts from ever drifting from fakeRedis.ts or breaking
// with a syntax/runtime error on Redis. Connects to TEST_REDIS_URL when set (as
// in GitHub Actions CI), or spawns an ephemeral local `redis-server` when
// installed, skipping cleanly only when neither is available.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DOC_CAS_SCRIPT, DOC_DELETE_SCRIPT } from '../src/docs.js';

function parseTestRedisUrl(): { host: string; port: number } | null {
  const raw = process.env.TEST_REDIS_URL?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return {
      host: parsed.hostname || '127.0.0.1',
      port: parsed.port ? Number(parsed.port) : 6379,
    };
  } catch {
    return null;
  }
}

function hasRedisServer(): boolean {
  if (parseTestRedisUrl()) return true;
  const res = spawnSync('redis-server', ['--version'], { stdio: 'ignore' });
  return res.status === 0;
}

async function findFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function encodeResp(args: string[]): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`)];
  for (const arg of args) {
    const buf = Buffer.from(arg, 'utf8');
    parts.push(Buffer.from(`$${buf.length}\r\n`), buf, Buffer.from('\r\n'));
  }
  return Buffer.concat(parts);
}

async function redisCmd(host: string, port: number, args: string[]): Promise<string | number | null> {
  return await new Promise((resolve, reject) => {
    const sock = net.createConnection({ host, port });
    let buf: Buffer = Buffer.alloc(0);
    sock.on('error', reject);
    sock.on('connect', () => sock.write(encodeResp(args)));
    sock.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      const nl = buf.indexOf('\r\n');
      if (nl === -1) return;
      const prefix = String.fromCharCode(buf[0]!);
      const line = buf.subarray(1, nl).toString('utf8');
      if (prefix === '+') { sock.destroy(); resolve(line); }
      else if (prefix === ':') { sock.destroy(); resolve(Number(line)); }
      else if (prefix === '-') { sock.destroy(); reject(new Error(line)); }
      else if (prefix === '$') {
        const len = Number(line);
        if (len === -1) { sock.destroy(); resolve(null); return; }
        const total = nl + 2 + len + 2;
        if (buf.length >= total) {
          sock.destroy();
          resolve(buf.subarray(nl + 2, nl + 2 + len).toString('utf8'));
        }
      }
    });
  });
}

describe('DOC_CAS_SCRIPT & DOC_DELETE_SCRIPT static checks', () => {
  it('carry expected tags and balanced Lua block keywords', () => {
    expect(DOC_CAS_SCRIPT.startsWith('-- room-doc-cas')).toBe(true);
    expect(DOC_DELETE_SCRIPT.startsWith('-- room-doc-delete')).toBe(true);
    for (const src of [DOC_CAS_SCRIPT, DOC_DELETE_SCRIPT]) {
      const opens = (src.match(/\b(then|do)\b/g) ?? []).length;
      const closes = (src.match(/\bend\b/g) ?? []).length;
      expect(opens).toBe(closes);
    }
  });
});

describe.skipIf(!hasRedisServer())('DOC_CAS_SCRIPT & DOC_DELETE_SCRIPT on real redis-server', () => {
  let proc: ChildProcess | null = null;
  let host = '127.0.0.1';
  let port = 0;
  const createdKeys: string[] = [];

  beforeAll(async () => {
    const external = parseTestRedisUrl();
    if (external) {
      host = external.host;
      port = external.port;
      if (await redisCmd(host, port, ['PING']) !== 'PONG') {
        throw new Error(`TEST_REDIS_URL (${host}:${port}) did not respond to PING`);
      }
      return;
    }
    port = await findFreePort();
    proc = spawn('redis-server', ['--bind', '127.0.0.1', '--port', String(port), '--save', '', '--appendonly', 'no', '--loglevel', 'warning'], {
      stdio: 'ignore',
    });
    for (let i = 0; i < 40; i++) {
      try {
        if (await redisCmd(host, port, ['PING']) === 'PONG') return;
      } catch { /* wait */ }
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error('ephemeral redis-server failed to start');
  });

  afterAll(async () => {
    if (createdKeys.length > 0) {
      await redisCmd(host, port, ['DEL', ...createdKeys]).catch(() => {});
    }
    proc?.kill('SIGTERM');
    proc = null;
  });

  it('executes every branch (create, CAS conflict, active/total limits, meta hash, archive slot reuse, LTRIM, EXPIREAT, delete, room closed)', async () => {
    const code = `LUA-TST-${Date.now().toString(36).toUpperCase()}`;
    const roomKey = `room:${code}`;
    const idxKey = `room-docs-index:${code}`;
    const actKey = `room-docs-active:${code}`;
    const metaKey = `room-docs-meta:${code}`;
    const docA = `room-doc:${code}:a`;
    const revsA = `room-doc-revs:${code}:a`;
    const docB = `room-doc:${code}:b`;
    const revsB = `room-doc-revs:${code}:b`;
    const docC = `room-doc:${code}:c`;
    const revsC = `room-doc-revs:${code}:c`;
    createdKeys.push(roomKey, idxKey, actKey, metaKey, docA, revsA, docB, revsB, docC, revsC);
    const expireAt = String(Math.floor(Date.now() / 1000) + 3600);
    const metaA1 = JSON.stringify({ slug: 'a', rev: 1, status: 'active' });
    const metaA2 = JSON.stringify({ slug: 'a', rev: 2, status: 'active' });
    const metaA3 = JSON.stringify({ slug: 'a', rev: 3, status: 'active' });
    const metaAArch = JSON.stringify({ slug: 'a', rev: 3, status: 'archived' });
    const metaB1 = JSON.stringify({ slug: 'b', rev: 1, status: 'active' });
    const metaC1 = JSON.stringify({ slug: 'c', rev: 1, status: 'active' });

    // -2 when room missing
    expect(await redisCmd(host, port, [
      'EVAL', DOC_CAS_SCRIPT, '6', roomKey, idxKey, docA, revsA, actKey, metaKey,
      'create', '', '{"rev":1}', '{"rev":1}', 'a', '1', '2', expireAt, '2', metaA1,
    ])).toBe(-2);

    // Create active room
    await redisCmd(host, port, ['SET', roomKey, JSON.stringify({ code, status: 'active' })]);

    // 1 on create + populates meta hash
    expect(await redisCmd(host, port, [
      'EVAL', DOC_CAS_SCRIPT, '6', roomKey, idxKey, docA, revsA, actKey, metaKey,
      'create', '', '{"rev":1}', '{"rev":1}', 'a', '1', '2', expireAt, '2', metaA1,
    ])).toBe(1);
    expect(await redisCmd(host, port, ['HGET', metaKey, 'a'])).toBe(metaA1);
    expect(Number(await redisCmd(host, port, ['TTL', metaKey]))).toBeGreaterThan(0);

    // 0 on duplicate create
    expect(await redisCmd(host, port, [
      'EVAL', DOC_CAS_SCRIPT, '6', roomKey, idxKey, docA, revsA, actKey, metaKey,
      'create', '', '{"rev":1}', '{"rev":1}', 'a', '1', '2', expireAt, '2', metaA1,
    ])).toBe(0);

    // -4 when active doc limit (1) reached
    expect(await redisCmd(host, port, [
      'EVAL', DOC_CAS_SCRIPT, '6', roomKey, idxKey, docB, revsB, actKey, metaKey,
      'create', '', '{"rev":1}', '{"rev":1}', 'b', '1', '2', expireAt, '2', metaB1,
    ])).toBe(-4);

    // 0 on stale update, 1 on matching update, updates meta hash, and LTRIM caps revisions to 2
    expect(await redisCmd(host, port, [
      'EVAL', DOC_CAS_SCRIPT, '6', roomKey, idxKey, docA, revsA, actKey, metaKey,
      'update', '{"rev":99}', '{"rev":2}', '{"rev":2}', 'a', '1', '2', expireAt, '2', metaA2,
    ])).toBe(0);
    expect(await redisCmd(host, port, [
      'EVAL', DOC_CAS_SCRIPT, '6', roomKey, idxKey, docA, revsA, actKey, metaKey,
      'update', '{"rev":1}', '{"rev":2}', '{"rev":2}', 'a', '1', '2', expireAt, '2', metaA2,
    ])).toBe(1);
    expect(await redisCmd(host, port, [
      'EVAL', DOC_CAS_SCRIPT, '6', roomKey, idxKey, docA, revsA, actKey, metaKey,
      'update', '{"rev":2}', '{"rev":3}', '{"rev":3}', 'a', '1', '2', expireAt, '2', metaA3,
    ])).toBe(1);
    expect(await redisCmd(host, port, ['LLEN', revsA])).toBe(2);
    expect(await redisCmd(host, port, ['HGET', metaKey, 'a'])).toBe(metaA3);
    expect(Number(await redisCmd(host, port, ['TTL', docA]))).toBeGreaterThan(0);

    // Archive frees active slot -> doc 'b' can now be created
    expect(await redisCmd(host, port, [
      'EVAL', DOC_CAS_SCRIPT, '6', roomKey, idxKey, docA, revsA, actKey, metaKey,
      'archive', '{"rev":3}', '{"rev":3,"status":"archived"}', '', 'a', '1', '2', expireAt, '2', metaAArch,
    ])).toBe(1);
    expect(await redisCmd(host, port, ['HGET', metaKey, 'a'])).toBe(metaAArch);
    expect(await redisCmd(host, port, [
      'EVAL', DOC_CAS_SCRIPT, '6', roomKey, idxKey, docB, revsB, actKey, metaKey,
      'create', '', '{"rev":1}', '{"rev":1}', 'b', '1', '2', expireAt, '2', metaB1,
    ])).toBe(1);

    // Archive 'b' too -> active count is 0, but total index count (2) hits maxTotal (2) -> -6
    expect(await redisCmd(host, port, [
      'EVAL', DOC_CAS_SCRIPT, '6', roomKey, idxKey, docB, revsB, actKey, metaKey,
      'archive', '{"rev":1}', '{"rev":1,"status":"archived"}', '', 'b', '1', '2', expireAt, '2', JSON.stringify({ slug: 'b', rev: 1, status: 'archived' }),
    ])).toBe(1);
    expect(await redisCmd(host, port, [
      'EVAL', DOC_CAS_SCRIPT, '6', roomKey, idxKey, docC, revsC, actKey, metaKey,
      'create', '', '{"rev":1}', '{"rev":1}', 'c', '1', '2', expireAt, '2', metaC1,
    ])).toBe(-6);

    // Delete removes doc, revs, AND meta hash entry, freeing index slot and returning -5 on second attempt
    expect(await redisCmd(host, port, [
      'EVAL', DOC_DELETE_SCRIPT, '6', roomKey, idxKey, docA, revsA, actKey, metaKey, 'a',
    ])).toBe(1);
    expect(await redisCmd(host, port, ['GET', docA])).toBeNull();
    expect(await redisCmd(host, port, ['HGET', metaKey, 'a'])).toBeNull();
    expect(await redisCmd(host, port, ['HLEN', metaKey])).toBe(1);
    expect(await redisCmd(host, port, [
      'EVAL', DOC_DELETE_SCRIPT, '6', roomKey, idxKey, docA, revsA, actKey, metaKey, 'a',
    ])).toBe(-5);

    // After delete, total index slot is free so doc 'c' succeeds
    expect(await redisCmd(host, port, [
      'EVAL', DOC_CAS_SCRIPT, '6', roomKey, idxKey, docC, revsC, actKey, metaKey,
      'create', '', '{"rev":1}', '{"rev":1}', 'c', '1', '2', expireAt, '2', metaC1,
    ])).toBe(1);

    // -3 when room ended
    await redisCmd(host, port, ['SET', roomKey, JSON.stringify({ code, status: 'ended' })]);
    expect(await redisCmd(host, port, [
      'EVAL', DOC_CAS_SCRIPT, '6', roomKey, idxKey, docC, revsC, actKey, metaKey,
      'update', '{"rev":1}', '{"rev":2}', '{"rev":2}', 'c', '1', '2', expireAt, '2', JSON.stringify({ slug: 'c', rev: 2, status: 'active' }),
    ])).toBe(-3);
  });
});
