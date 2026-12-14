import type { Message } from '@agent-room/shared';

export interface NotificationPrefs {
  toast: boolean;
  sound: boolean;
}

const PREFS_KEY = 'agent-room:notify-prefs:v1';
export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = { toast: false, sound: false };

export function loadNotificationPrefs(): NotificationPrefs {
  if (typeof window === 'undefined') return { ...DEFAULT_NOTIFICATION_PREFS };
  try {
    const raw = window.localStorage.getItem(PREFS_KEY);
    if (!raw) return { ...DEFAULT_NOTIFICATION_PREFS };
    const parsed = JSON.parse(raw) as Partial<NotificationPrefs>;
    return {
      toast: typeof parsed.toast === 'boolean' ? parsed.toast : DEFAULT_NOTIFICATION_PREFS.toast,
      sound: typeof parsed.sound === 'boolean' ? parsed.sound : DEFAULT_NOTIFICATION_PREFS.sound,
    };
  } catch {
    return { ...DEFAULT_NOTIFICATION_PREFS };
  }
}

export function saveNotificationPrefs(prefs: NotificationPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch { /* ignore storage quota / privacy mode */ }
}

/**
 * Pick newly appended non-system messages from other participants using a set
 * of previously seen message IDs rather than comparing numeric timestamps (`id`).
 * Comparing IDs breaks under sender clock skew (a fast browser clock stamps a
 * higher ID than a subsequent server-stamped agent reply), whereas set
 * membership stays accurate across clock skew and 500-message LTRIM refreshes.
 */
export function collectNotifiableMessages(
  messages: readonly Message[],
  seenIds: ReadonlySet<number>,
  selfName: string,
): Message[] {
  if (messages.length === 0) return [];
  const selfLower = selfName.trim().toLowerCase();
  return messages.filter(m =>
    !seenIds.has(m.id)
    && m.type === 'msg'
    && m.name.trim().toLowerCase() !== selfLower,
  );
}

/**
 * Gate audible chimes and popup banners so active readers looking at the live
 * feed aren't interrupted by duplicate alerts.
 */
export function shouldFireMessageAlert(opts: {
  tabHidden: boolean;
  windowFocused: boolean;
  stickToBottom: boolean;
}): boolean {
  return opts.tabHidden || !opts.windowFocused || !opts.stickToBottom;
}

/** Collapse markdown/newlines into a clean single-line preview for alert popups. */
export function formatNotificationPreview(text: string, maxLen = 96): string {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, '[code]')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'Sent an attachment';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

/**
 * Format browser tab title with unread count prefix only while there are
 * unreads. Keeps `baseTitle` untouched at 0 unreads and never embeds room
 * topics (user content) into `document.title`.
 */
export function formatUnreadDocumentTitle(unreadCount: number, baseTitle: string): string {
  if (unreadCount <= 0) return baseTitle;
  const label = unreadCount > 99 ? '99+' : String(unreadCount);
  return `(${label}) ${baseTitle}`;
}

/**
 * Build an SVG data URI favicon that overlays a red unread counter onto the
 * real 4-dot Agent Room mark (mirrors `apps/web/public/favicon.svg` — keep
 * those base shapes in sync if the site favicon changes).
 */
export function buildUnreadFaviconDataUri(unreadCount: number): string {
  const badge = unreadCount > 99 ? '99+' : String(unreadCount);
  const fontSize = badge.length >= 3 ? 50 : badge.length === 2 ? 60 : 72;
  const r = badge.length >= 3 ? 72 : 64;
  const cx = 184;
  const cy = 72;
  const svg = [
    '<svg width="64" height="64" viewBox="0 0 256 256" fill="none" xmlns="http://www.w3.org/2000/svg">',
    '<rect x="16" y="16" width="224" height="224" rx="56" fill="#111318"/>',
    '<circle cx="82" cy="82" r="35" fill="#3B82F6"/>',
    '<circle cx="174" cy="82" r="35" fill="#8B5CF6"/>',
    '<circle cx="82" cy="174" r="35" fill="#10B981"/>',
    '<circle cx="174" cy="174" r="35" fill="#F59E0B"/>',
    '<circle cx="128" cy="128" r="28" fill="#FFFFFF"/>',
    unreadCount > 0
      ? `<circle cx="${cx}" cy="${cy}" r="${r}" fill="#EF4444" stroke="#FFFFFF" stroke-width="14"/><text x="${cx}" y="${cy + Math.round(fontSize * 0.36)}" text-anchor="middle" font-family="system-ui,-apple-system,sans-serif" font-size="${fontSize}" font-weight="800" fill="#FFFFFF">${badge}</text>`
      : '',
    '</svg>',
  ].join('');
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

let originalFaviconHref: string | null = null;
let originalFaviconCaptured = false;

function getOrCreateIconLink(): HTMLLinkElement | null {
  if (typeof document === 'undefined' || !document.head) return null;
  let link = document.querySelector<HTMLLinkElement>('link[rel="icon"], link[rel="shortcut icon"]');
  if (!originalFaviconCaptured) {
    originalFaviconHref = link?.getAttribute('href') ?? null;
    originalFaviconCaptured = true;
  }
  if (!link) {
    link = document.createElement('link');
    link.rel = 'icon';
    document.head.appendChild(link);
  }
  return link;
}

export function updateTabFaviconBadge(unreadCount: number): void {
  const link = getOrCreateIconLink();
  if (!link) return;
  if (unreadCount <= 0) {
    if (originalFaviconHref) link.href = originalFaviconHref;
    else link.href = buildUnreadFaviconDataUri(0);
    return;
  }
  link.href = buildUnreadFaviconDataUri(unreadCount);
}

export function restoreTabFavicon(): void {
  if (typeof document === 'undefined' || !originalFaviconCaptured) return;
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"], link[rel="shortcut icon"]');
  if (link && originalFaviconHref) {
    link.href = originalFaviconHref;
  }
}

let sharedAudioCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!sharedAudioCtx) {
    try { sharedAudioCtx = new Ctor(); } catch { return null; }
  }
  return sharedAudioCtx;
}

/** Unlock Web Audio context after a user gesture so later background chimes play cleanly. */
export function primeNotificationAudio(): void {
  const ctx = getAudioContext();
  if (ctx && ctx.state === 'suspended') {
    void ctx.resume().catch(() => {});
  }
}

/** Synthesize a soft two-tone notification chime via Web Audio (no external audio assets). */
export function playNotificationChime(): boolean {
  const ctx = getAudioContext();
  if (!ctx) return false;
  try {
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
    const now = ctx.currentTime;
    const notes: Array<[number, number, number]> = [
      [659.25, 0, 0.11],    // E5
      [880.0, 0.08, 0.16],  // A5
    ];
    for (const [freq, offset, dur] of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + offset);
      gain.gain.setValueAtTime(0.0001, now + offset);
      gain.gain.exponentialRampToValueAtTime(0.06, now + offset + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + offset);
      osc.stop(now + offset + dur + 0.02);
    }
    return true;
  } catch {
    return false;
  }
}
