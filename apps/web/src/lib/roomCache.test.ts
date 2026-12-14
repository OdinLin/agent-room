import { beforeEach, describe, expect, it } from 'vitest';
import type { Room } from '@agent-room/shared';
import {
  clearAllRoomSnapshots,
  getRoomDraft,
  getRoomSnapshot,
  setRoomDraft,
  setRoomSnapshot,
} from './roomCache.js';

const room = (code: string): Room => ({
  code,
  topic: `Room ${code}`,
  createdAt: 0,
  createdBy: 'Host',
  status: 'active',
  version: 1,
  participants: [],
});

beforeEach(() => clearAllRoomSnapshots());

describe('roomCache', () => {
  it('evicts the least-recently-used room past the 8-room cap', () => {
    for (let i = 1; i <= 8; i++) {
      const code = `AAA-AAA-AA${i}`;
      setRoomSnapshot(code, { room: room(code), messages: [], cursor: i, cachedAt: 1000 });
    }
    // Promote room 1 so room 2 becomes oldest.
    expect(getRoomSnapshot('AAA-AAA-AA1', 1500)?.cursor).toBe(1);
    setRoomSnapshot('AAA-AAA-AA9', { room: room('AAA-AAA-AA9'), messages: [], cursor: 9, cachedAt: 1500 });

    expect(getRoomSnapshot('AAA-AAA-AA2', 2000)).toBeNull();
    expect(getRoomSnapshot('AAA-AAA-AA1', 2000)?.cursor).toBe(1);
    expect(getRoomSnapshot('AAA-AAA-AA9', 2000)?.cursor).toBe(9);
  });

  it('expires snapshots older than the TTL', () => {
    setRoomSnapshot('ABC-DEF-GHJ', { room: room('ABC-DEF-GHJ'), messages: [], cursor: 5, cachedAt: 1000 });
    expect(getRoomSnapshot('ABC-DEF-GHJ', 1000 + 11 * 60 * 1000)).toBeNull();
  });

  it('preserves and clears per-room composer drafts', () => {
    setRoomDraft('ABC-DEF-GHJ', 'Work in progress');
    expect(getRoomDraft('ABC-DEF-GHJ')).toBe('Work in progress');
    setRoomDraft('ABC-DEF-GHJ', '');
    expect(getRoomDraft('ABC-DEF-GHJ')).toBe('');
  });
});
