export type ChatWidthMode = 'standard' | 'focused' | 'wide';

export interface RoomLayoutPrefs {
  peopleCollapsed: boolean;
  tasksCollapsed: boolean;
  chatWidth: ChatWidthMode;
}

const STORAGE_KEY = 'agent-room:layout-prefs:v1';
const DEFAULT_PREFS: RoomLayoutPrefs = {
  peopleCollapsed: false,
  tasksCollapsed: false,
  chatWidth: 'standard',
};

function isChatWidthMode(value: unknown): value is ChatWidthMode {
  return value === 'standard' || value === 'focused' || value === 'wide';
}

export function loadRoomLayoutPrefs(): RoomLayoutPrefs {
  if (typeof window === 'undefined') return { ...DEFAULT_PREFS };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw) as Partial<RoomLayoutPrefs>;
    return {
      peopleCollapsed: typeof parsed.peopleCollapsed === 'boolean' ? parsed.peopleCollapsed : false,
      tasksCollapsed: typeof parsed.tasksCollapsed === 'boolean' ? parsed.tasksCollapsed : false,
      chatWidth: isChatWidthMode(parsed.chatWidth) ? parsed.chatWidth : 'standard',
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function saveRoomLayoutPrefs(prefs: RoomLayoutPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch { /* ignore storage quota / privacy mode */ }
}

/** Static Tailwind grid-column classes so Tailwind JIT preserves every variant. */
export function desktopGridColsClass(peopleCollapsed: boolean, tasksCollapsed: boolean): string {
  if (peopleCollapsed && tasksCollapsed) return 'lg:grid-cols-[44px_minmax(0,1fr)_44px]';
  if (peopleCollapsed) return 'lg:grid-cols-[44px_minmax(0,1fr)_344px]';
  if (tasksCollapsed) return 'lg:grid-cols-[232px_minmax(0,1fr)_44px]';
  return 'lg:grid-cols-[232px_minmax(0,1fr)_344px]';
}

/**
 * Standard matches the existing full-width chat layout (no visual change by default).
 * Focused opts into a centred 780px reading column; Wide expands bubbles across the full track.
 */
export function chatTrackWidthClass(mode: ChatWidthMode): string {
  if (mode === 'focused') return 'mx-auto w-full max-w-[780px]';
  return 'w-full';
}

export function bubbleMaxWidthClass(mode: ChatWidthMode = 'standard'): string {
  if (mode === 'wide') return 'max-w-[96%]';
  return 'max-w-[min(640px,86%)]';
}
