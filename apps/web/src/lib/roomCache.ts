import type { Message, Room } from '@agent-room/shared';

export interface RoomSnapshot {
  room: Room;
  messages: Message[];
  cursor: number;
  cachedAt: number;
}

const MAX_CACHED_ROOMS = 8;
const SNAPSHOT_TTL_MS = 10 * 60 * 1000;

const snapshots = new Map<string, RoomSnapshot>();
const drafts = new Map<string, string>();

/** Retrieve a fresh cached snapshot and promote it as most-recently used. */
export function getRoomSnapshot(code: string, now = Date.now()): RoomSnapshot | null {
  const entry = snapshots.get(code);
  if (!entry) return null;
  if (now - entry.cachedAt > SNAPSHOT_TTL_MS) {
    snapshots.delete(code);
    return null;
  }
  // Refresh LRU order
  snapshots.delete(code);
  snapshots.set(code, entry);
  return entry;
}

/** Store a room snapshot in the bounded LRU cache. */
export function setRoomSnapshot(code: string, snapshot: RoomSnapshot): void {
  if (snapshots.has(code)) snapshots.delete(code);
  snapshots.set(code, snapshot);
  while (snapshots.size > MAX_CACHED_ROOMS) {
    const oldestKey = snapshots.keys().next().value;
    if (oldestKey !== undefined) snapshots.delete(oldestKey);
  }
}

export function clearRoomSnapshot(code: string): void {
  snapshots.delete(code);
}

export function clearAllRoomSnapshots(): void {
  snapshots.clear();
  drafts.clear();
}

export function getRoomDraft(code: string): string {
  return drafts.get(code) ?? '';
}

export function setRoomDraft(code: string, text: string): void {
  if (!text) {
    drafts.delete(code);
    return;
  }
  drafts.set(code, text);
}
