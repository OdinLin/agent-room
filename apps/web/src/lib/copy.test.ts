import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeClipboardText } from './copy.js';

const originalNavigator = globalThis.navigator;
const originalDocument = globalThis.document;

afterEach(() => {
  Object.defineProperty(globalThis, 'navigator', { value: originalNavigator, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: originalDocument, configurable: true, writable: true });
  vi.restoreAllMocks();
});

describe('writeClipboardText', () => {
  it('uses navigator.clipboard.writeText when available', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText } },
      configurable: true,
    });
    expect(await writeClipboardText('hello')).toBe(true);
    expect(writeText).toHaveBeenCalledWith('hello');
  });

  it('falls back to document.execCommand("copy") when navigator.clipboard rejects or is unavailable', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('insecure context'));
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText } },
      configurable: true,
    });
    const appended: unknown[] = [];
    const removed: unknown[] = [];
    const textarea = {
      value: '',
      style: {} as Record<string, string>,
      setAttribute: vi.fn(),
      focus: vi.fn(),
      select: vi.fn(),
      setSelectionRange: vi.fn(),
    };
    const execCommand = vi.fn().mockReturnValue(true);
    Object.defineProperty(globalThis, 'document', {
      value: {
        activeElement: null,
        body: {
          appendChild: (node: unknown) => appended.push(node),
          removeChild: (node: unknown) => removed.push(node),
        },
        createElement: () => textarea,
        execCommand,
      },
      configurable: true,
    });

    expect(await writeClipboardText('http://intranet:3000/r/ABC-DEF-GHJ?msg=12')).toBe(true);
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(textarea.value).toBe('http://intranet:3000/r/ABC-DEF-GHJ?msg=12');
    expect(appended).toHaveLength(1);
    expect(removed).toHaveLength(1);
  });

  it('returns false when both clipboard paths fail', async () => {
    Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
    Object.defineProperty(globalThis, 'document', { value: undefined, configurable: true });
    expect(await writeClipboardText('nope')).toBe(false);
  });
});
