import type { Message } from '@agent-room/shared';

/** Parse a 1-based absolute message sequence number from `?msg=N` query strings. */
export function parseMessageSeqParam(search: string): number | null {
  if (!search) return null;
  const params = new URLSearchParams(search);
  const raw = params.get('msg')?.trim();
  if (!raw || !/^\d+$/.test(raw)) return null;
  const seq = Number.parseInt(raw, 10);
  return Number.isSafeInteger(seq) && seq >= 1 ? seq : null;
}

/** Preserve `?msg=N` across redirects (e.g. `/r/CODE?msg=12` -> `/j/CODE?msg=12` -> `/r/CODE?msg=12`). */
export function preserveMsgQuery(search: string): string {
  const seq = parseMessageSeqParam(search);
  return seq ? `?msg=${seq}` : '';
}

/** Build a shareable permalink pointing directly to message #seq in a room. */
export function buildMessagePermalink(origin: string, roomCode: string, seq: number): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  return `${cleanOrigin}/r/${encodeURIComponent(roomCode)}?msg=${seq}`;
}

/**
 * Compute the 1-based absolute sequence number of the oldest message currently
 * retained in the client list. Remains stable after the server LTRIMs beyond
 * `MAX_MESSAGES_PER_ROOM` (500), e.g. `totalCount=540, loadedCount=500 -> 41`.
 */
export function firstMessageSeq(totalCount: number, loadedCount: number): number {
  if (loadedCount <= 0) return 1;
  const effectiveTotal = Math.max(totalCount, loadedCount);
  return Math.max(1, effectiveTotal - loadedCount + 1);
}

/** Compute the 1-based absolute sequence number of the newest loaded message (0 when empty). */
export function lastMessageSeq(totalCount: number, loadedCount: number): number {
  if (loadedCount <= 0) return 0;
  return Math.max(totalCount, loadedCount);
}

/** True when `seq` is present in the retained `[firstSeq, lastSeq]` window. */
export function isMessageSeqInRange(seq: number, firstSeq: number, lastSeq: number): boolean {
  return Number.isSafeInteger(seq) && lastSeq >= firstSeq && seq >= firstSeq && seq <= lastSeq;
}

/**
 * Parse a user-entered floor-jump input (e.g. "42" or "#42"). Returns null for
 * empty, zero, or non-numeric input without clamping out-of-range values so the
 * caller can notify the user when a message is no longer in the room.
 */
export function parseFloorJumpInput(raw: string): number | null {
  const cleaned = raw.trim().replace(/^#/, '');
  if (!/^\d+$/.test(cleaned)) return null;
  const seq = Number.parseInt(cleaned, 10);
  return Number.isSafeInteger(seq) && seq >= 1 ? seq : null;
}

/**
 * Merge a server-ordered batch (`fresh`) into the local message list while
 * keeping optimistic sends aligned with server order.
 *
 * If an agent message B hits the server between the user pressing Enter (A)
 * and A's write landing, the server returns `[B, A]`. Dropping local copies
 * tracked in `unconfirmedOptimisticIds` before appending `fresh` ensures the
 * sender's list becomes `[..., B, A]` instead of `[..., A, B]`, keeping `#seq`
 * permalinks identical across all clients. Any optimistic messages not yet in
 * `fresh` stay at the tail.
 */
export function reconcileFetchedMessages(
  existing: readonly Message[],
  fresh: readonly Message[],
  unconfirmedOptimisticIds: ReadonlySet<number>,
): { messages: Message[]; changed: boolean; newlyAddedCount: number } {
  const freshIds = new Set(fresh.map(m => m.id));
  const confirmed: Message[] = [];
  const remainingOptimistic: Message[] = [];

  for (const m of existing) {
    if (unconfirmedOptimisticIds.has(m.id)) {
      if (!freshIds.has(m.id)) remainingOptimistic.push(m);
    } else {
      confirmed.push(m);
    }
  }

  const confirmedIds = new Set(confirmed.map(m => m.id));
  const freshToAppend = fresh.filter(m => !confirmedIds.has(m.id));
  const next = [...confirmed, ...freshToAppend, ...remainingOptimistic];

  const changed = next.length !== existing.length
    || next.some((m, i) => m.id !== existing[i]?.id);
  const existingIds = new Set(existing.map(m => m.id));
  const newlyAddedCount = freshToAppend.filter(m => !existingIds.has(m.id)).length;
  return { messages: changed ? next : (existing as Message[]), changed, newlyAddedCount };
}
