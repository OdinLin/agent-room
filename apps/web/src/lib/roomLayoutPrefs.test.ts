import { describe, expect, it } from 'vitest';
import {
  bubbleMaxWidthClass,
  chatTrackWidthClass,
  desktopGridColsClass,
} from './roomLayoutPrefs.js';

describe('roomLayoutPrefs', () => {
  it('maps collapsed rail states to explicit desktop grid templates', () => {
    expect(desktopGridColsClass(false, false)).toBe('lg:grid-cols-[232px_minmax(0,1fr)_344px]');
    expect(desktopGridColsClass(true, false)).toBe('lg:grid-cols-[44px_minmax(0,1fr)_344px]');
    expect(desktopGridColsClass(false, true)).toBe('lg:grid-cols-[232px_minmax(0,1fr)_44px]');
    expect(desktopGridColsClass(true, true)).toBe('lg:grid-cols-[44px_minmax(0,1fr)_44px]');
  });

  it('keeps standard matching the existing full-width layout with focused/wide opt-ins', () => {
    expect(chatTrackWidthClass('standard')).toBe('w-full');
    expect(chatTrackWidthClass('focused')).toContain('max-w-[780px]');
    expect(chatTrackWidthClass('wide')).toBe('w-full');

    expect(bubbleMaxWidthClass('standard')).toBe('max-w-[min(640px,86%)]');
    expect(bubbleMaxWidthClass('focused')).toBe('max-w-[min(640px,86%)]');
    expect(bubbleMaxWidthClass('wide')).toBe('max-w-[96%]');
  });
});
