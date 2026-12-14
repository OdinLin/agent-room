export interface RoomTabItem {
  code: string;
  topic: string;
  status: 'active' | 'ended';
  lastVisitedAt: number;
}

const OPEN_TABS_KEY = 'agent-room:open-tabs:v1';
const RECENT_ROOMS_KEY = 'agent-room:recent-rooms:v1';
const MAX_OPEN_TABS = 12;
const MAX_RECENT_ROOMS = 24;

function readList(key: string): RoomTabItem[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is RoomTabItem =>
      Boolean(item && typeof item.code === 'string' && typeof item.topic === 'string'),
    );
  } catch {
    return [];
  }
}

function writeList(key: string, items: RoomTabItem[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, JSON.stringify(items));
  } catch { /* ignore storage quota / privacy mode */ }
}

export function loadOpenTabs(): RoomTabItem[] {
  return readList(OPEN_TABS_KEY);
}

export function loadRecentRooms(): RoomTabItem[] {
  return readList(RECENT_ROOMS_KEY);
}

/** Add or refresh a room tab in place (preserves existing tab order). */
export function upsertOpenTab(entry: RoomTabItem, current: readonly RoomTabItem[] = loadOpenTabs()): RoomTabItem[] {
  const idx = current.findIndex(t => t.code === entry.code);
  let next: RoomTabItem[];
  if (idx >= 0) {
    next = current.slice();
    next[idx] = { ...next[idx]!, ...entry };
  } else {
    next = [...current, entry].slice(-MAX_OPEN_TABS);
  }
  writeList(OPEN_TABS_KEY, next);
  return next;
}

/** Close a tab and return the updated list plus the neighbor code to focus if active. */
export function closeOpenTab(
  code: string,
  activeCode: string,
  current: readonly RoomTabItem[] = loadOpenTabs(),
): { tabs: RoomTabItem[]; nextActiveCode: string | null } {
  const idx = current.findIndex(t => t.code === code);
  if (idx === -1) return { tabs: [...current], nextActiveCode: null };
  const tabs = current.filter(t => t.code !== code);
  writeList(OPEN_TABS_KEY, tabs);
  if (code !== activeCode || tabs.length === 0) {
    return { tabs, nextActiveCode: null };
  }
  const fallback = tabs[Math.min(idx, tabs.length - 1)]!;
  return { tabs, nextActiveCode: fallback.code };
}

/** Record a visited room in the local recent-rooms list (most recent first). */
export function recordRecentRoom(entry: RoomTabItem, current: readonly RoomTabItem[] = loadRecentRooms()): RoomTabItem[] {
  const filtered = current.filter(r => r.code !== entry.code);
  const next = [entry, ...filtered].slice(0, MAX_RECENT_ROOMS);
  writeList(RECENT_ROOMS_KEY, next);
  return next;
}
