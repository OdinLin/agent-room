import { describe, expect, it } from 'vitest';
import type { Message } from '@agent-room/shared';
import {
  DEFAULT_NOTIFICATION_PREFS,
  buildUnreadFaviconDataUri,
  collectNotifiableMessages,
  formatNotificationPreview,
  formatUnreadDocumentTitle,
  loadNotificationPrefs,
  shouldFireMessageAlert,
} from './roomNotifications.js';

const msg = (id: number, overrides: Partial<Message> = {}): Message => ({
  id,
  type: 'msg',
  name: 'Codex',
  initials: 'CO',
  color: '#5B6AFF',
  role: 'engineer',
  text: 'Ready for review',
  client: 'cc',
  time: id * 1000,
  ...overrides,
});

describe('notification defaults & gating', () => {
  it('defaults both sound chime and popup banners to off', () => {
    expect(DEFAULT_NOTIFICATION_PREFS).toEqual({ toast: false, sound: false });
    expect(loadNotificationPrefs()).toEqual({ toast: false, sound: false });
  });

  it('alerts only when the tab is hidden, unfocused, or scrolled away from the bottom', () => {
    expect(shouldFireMessageAlert({ tabHidden: false, windowFocused: true, stickToBottom: true })).toBe(false);
    expect(shouldFireMessageAlert({ tabHidden: true, windowFocused: true, stickToBottom: true })).toBe(true);
    expect(shouldFireMessageAlert({ tabHidden: false, windowFocused: false, stickToBottom: true })).toBe(true);
    expect(shouldFireMessageAlert({ tabHidden: false, windowFocused: true, stickToBottom: false })).toBe(true);
  });
});

describe('collectNotifiableMessages', () => {
  it('excludes system events, previously seen messages, and own messages', () => {
    const list = [
      msg(1, { name: 'Codex' }),
      msg(2, { type: 'sys', name: 'system', text: 'mode changed' }),
      msg(3, { name: 'Robin', client: 'web', text: 'my reply' }),
      msg(4, { name: 'Claude', text: 'LGTM' }),
    ];
    const alerts = collectNotifiableMessages(list, new Set([1]), 'robin');
    expect(alerts.map(m => m.id)).toEqual([4]);
  });

  it('detects agent replies even when a fast client clock gave an earlier own message a higher id', () => {
    const list = [
      msg(2_000_000_000, { name: 'Robin', client: 'web', text: 'my message with fast clock' }),
      msg(1_700_000_000, { name: 'Claude', client: 'cc', text: 'server-stamped reply' }),
    ];
    const alerts = collectNotifiableMessages(list, new Set([2_000_000_000]), 'Robin');
    expect(alerts.map(m => m.id)).toEqual([1_700_000_000]);
  });
});

describe('formatNotificationPreview', () => {
  it('strips markdown formatting and truncates cleanly', () => {
    expect(formatNotificationPreview('Checked `api/mcp.ts` and **tests**\n```ts\nconst x = 1;\n```'))
      .toBe('Checked api/mcp.ts and tests [code]');
    expect(formatNotificationPreview('   ')).toBe('Sent an attachment');
    expect(formatNotificationPreview('a'.repeat(120), 20)).toHaveLength(20);
  });
});

describe('tab badge formatting', () => {
  it('prefixes document title with capped unread count and restores base title at zero', () => {
    expect(formatUnreadDocumentTitle(0, 'Agent Room')).toBe('Agent Room');
    expect(formatUnreadDocumentTitle(4, 'Agent Room')).toBe('(4) Agent Room');
    expect(formatUnreadDocumentTitle(150, 'Agent Room')).toBe('(99+) Agent Room');
  });

  it('overlays the unread badge on the real 4-dot Agent Room favicon', () => {
    const plain = decodeURIComponent(buildUnreadFaviconDataUri(0));
    expect(plain).toContain('viewBox="0 0 256 256"');
    expect(plain).toContain('#3B82F6');
    expect(plain).toContain('#8B5CF6');
    expect(plain).toContain('#10B981');
    expect(plain).toContain('#F59E0B');
    expect(plain).not.toContain('#EF4444');
    const badged = decodeURIComponent(buildUnreadFaviconDataUri(7));
    expect(badged).toContain('#EF4444');
    expect(badged).toContain('>7<');
    const capped = decodeURIComponent(buildUnreadFaviconDataUri(120));
    expect(capped).toContain('>99+<');
  });
});
