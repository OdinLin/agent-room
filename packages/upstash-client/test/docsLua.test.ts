// Real Redis Lua execution test for DOC_CAS_SCRIPT and DOC_DELETE_SCRIPT.
// Prevents the real Lua scripts from ever drifting from fakeRedis.ts or breaking
// with a syntax/runtime error on Redis. Runs automatically whenever
// `redis-server` is installed on the host and skips cleanly otherwise.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DOC_CAS_SCRIPT, DOC_DELETE_SCRIPT } from '../src/docs.js';

function hasRedisServer(): boolean {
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

async function redisCmd(port: number, args: string[]): Promise<string | number | null> {
  return await new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    let buf = '';
    sock.on('error', reject);
    sock.on('connect', () => sock.write(encodeResp(args)));
    sock.on('data', chunk => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\r\n');
      if (nl === -1) return;
      const prefix = buf[0];
      const line = buf.slice(1, nl);
      if (prefix === '+') { sock.destroy(); resolve(line); }
      else if (prefix === ':') { sock.destroy(); resolve(Number(line)); }
      else if (prefix === '-') { sock.destroy(); reject(new Error(line)); }
      else if (prefix === '$') {
        const len = Number(line);
        if (len === -1) { sock.destroy(); resolve(null); return; }
        const total = nl + 2 + len + 2;
        if (buf.length >= total) {
          sock.destroy();
          resolve(buf.slice(nl + 2, nl + 2 + len));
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
  let port = 0;

  beforeAll(async () => {
    port = await findFreePort();
    proc = spawn('redis-server', ['--bind', '127.0.0.1', '--port', String(port), '--save', '', '--appendonly', 'no', '--loglevel', 'warning'], {
      stdio: 'ignore',
    });
    for (let i = 0; i < 40; i++) {
      try {
        if (await redisCmd(port, ['PING']) === 'PONG') return;
      } catch { /* wait */ }
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error('ephemeral redis-server failed to start');
  });

  afterAll(() => {
    proc?.kill('SIGTERM');
    proc = null;
  });

  it('executes every branch (create, CAS conflict, active limit, archive slot reuse, LTRIM, EXPIREAT, delete, room closed)', async () => {
    const code = 'LUA-TST-001';
    const roomKey = `room:${code}`;
    const idxKey = `room-docs-index:${code}`;
    const actKey = `room-docs-active:${code}`;
    const docA = `room-doc:${code}:a`;
    const revsA = `room-doc-revs:${code}:a`;
    const expireAt = String(Math.floor(Date.now() / 1000) + 3600);

    // -2 when room missing
    expect(await redisCmd(port, [
      'EVAL', DOC_CAS_SCRIPT, '5', roomKey, idxKey, docA, revsA, actKey,
      'create', '', '{"rev":1}', '{"rev":1}', 'a', '1', '2', expireAt, '3',
    ])).toBe(-2);

    // Create active room
    await redisCmd(port, ['SET', roomKey, JSON.stringify({ code, status: 'active' })]);

    // 1 on create
    expect(await redisCmd(port, [
      'EVAL', DOC_CAS_SCRIPT, '5', roomKey, idxKey, docA, revsA, actKey,
      'create', '', '{"rev":1}', '{"rev":1}', 'a', '1', '2', expireAt, '3',
    ])).toBe(1);

    // 0 on duplicate create
    expect(await redisCmd(port, [
      'EVAL', DOC_CAS_SCRIPT, '5', roomKey, idxKey, docA, revsA, actKey,
      'create', '', '{"rev":1}', '{"rev":1}', 'a', '1', '2', expireAt, '3',
    ])).toBe(0);

    // -4 when active doc limit (1) reached
    expect(await redisCmd(port, [
      'EVAL', DOC_CAS_SCRIPT, '5', roomKey, idxKey, `room-doc:${code}:b`, `room-doc-revs:${code}:b`, actKey,
      'create', '', '{"rev":1}', '{"rev":1}', 'b', '1', '2', expireAt, '3',
    ])).toBe(-4);

    // 0 on stale update, 1 on matching update, and LTRIM caps revisions to 2
    expect(await redisCmd(port, [
      'EVAL', DOC_CAS_SCRIPT, '5', roomKey, idxKey, docA, revsA, actKey,
      'update', '{"rev":99}', '{"rev":2}', '{"rev":2}', 'a', '1', '2', expireAt, '3',
    ])).toBe(0);
    expect(await redisCmd(port, [
      'EVAL', DOC_CAS_SCRIPT, '5', roomKey, idxKey, docA, revsA, actKey,
      'update', '{"rev":1}', '{"rev":2}', '{"rev":2}', 'a', '1', '2', expireAt, '3',
    ])).toBe(1);
    expect(await redisCmd(port, [
      'EVAL', DOC_CAS_SCRIPT, '5', roomKey, idxKey, docA, revsA, actKey,
      'update', '{"rev":2}', '{"rev":3}', '{"rev":3}', 'a', '1', '2', expireAt, '3',
    ])).toBe(1);
    expect(await redisCmd(port, ['LLEN', revsA])).toBe(2);
    expect(Number(await redisCmd(port, ['TTL', docA]))).toBeGreaterThan(0);

    // Archive frees active slot -> doc 'b' can now be created
    expect(await redisCmd(port, [
      'EVAL', DOC_CAS_SCRIPT, '5', roomKey, idxKey, docA, revsA, actKey,
      'archive', '{"rev":3}', '{"rev":3,"status":"archived"}', '', 'a', '1', '2', expireAt, '3',
    ])).toBe(1);
    expect(await redisCmd(port, [
      'EVAL', DOC_CAS_SCRIPT, '5', roomKey, idxKey, `room-doc:${code}:b`, `room-doc-revs:${code}:b`, actKey,
      'create', '', '{"rev":1}', '{"rev":1}', 'b', '1', '2', expireAt, '3',
    ])).toBe(1);

    // Delete removes doc & revs and returns -5 on second attempt
    expect(await redisCmd(port, [
      'EVAL', DOC_DELETE_SCRIPT, '5', roomKey, idxKey, docA, revsA, actKey, 'a',
    ])).toBe(1);
    expect(await redisCmd(port, ['GET', docA])).toBeNull();
    expect(await redisCmd(port, [
      'EVAL', DOC_DELETE_SCRIPT, '5', roomKey, idxKey, docA, revsA, actKey, 'a',
    ])).toBe(-5);

    // -3 when room ended
    await redisCmd(port, ['SET', roomKey, JSON.stringify({ code, status: 'ended' })]);
    expect(await redisCmd(port, [
      'EVAL', DOC_CAS_SCRIPT, '5', roomKey, idxKey, `room-doc:${code}:b`, `room-doc-revs:${code}:b`, actKey,
      'update', '{"rev":1}', '{"rev":2}', '{"rev":2}', 'b', '1', '2', expireAt, '3',
    ])).toBe(-3);
  });
});
