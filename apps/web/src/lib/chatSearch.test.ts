import { describe, expect, it } from 'vitest';
import type { Message } from '@agent-room/shared';
import {
  countTextMatches,
  dedupeParticipantNames,
  filterMessages,
  splitTextByQuery,
  stepMatchIndex,
} from './chatSearch.js';

const msg = (id: number, overrides: Partial<Message>): Message => ({
  id,
  type: 'msg',
  name: 'Alice',
  initials: 'AL',
  color: '#111',
  role: '',
  text: '',
  client: 'web',
  time: id * 1000,
  ...overrides,
});

describe('filterMessages', () => {
  const sample: Message[] = [
    msg(1, { name: 'Alice', text: 'Check `buildConfig()` before deploy' }),
    msg(2, { type: 'sys', name: 'system', text: 'Reply mode changed to open' }),
    msg(3, { name: 'Codex', client: 'cc', text: 'Deploy looks green' }),
  ];

  it('matches case-insensitively on body text without matching sender names', () => {
    expect(filterMessages(sample, { query: 'BUILDCONFIG', author: '', hideSystem: false }).map(m => m.id)).toEqual([1]);
    expect(filterMessages(sample, { query: 'Alice', author: '', hideSystem: false })).toEqual([]);
  });

  it('combines author filter and hideSystem cleanly', () => {
    expect(filterMessages(sample, { query: '', author: '', hideSystem: true }).map(m => m.id)).toEqual([1, 3]);
    expect(filterMessages(sample, { query: 'deploy', author: 'Codex', hideSystem: true }).map(m => m.id)).toEqual([3]);
  });
});

describe('dedupeParticipantNames', () => {
  it('deduplicates repeated display names across web and CLI clients', () => {
    expect(dedupeParticipantNames([
      { name: 'Robin' },
      { name: 'Robin' },
      { name: 'Codex' },
      { name: 'Robin' },
    ])).toEqual(['Robin', 'Codex']);
  });
});

describe('splitTextByQuery & countTextMatches', () => {
  it('returns an unhighlighted segment when query is empty', () => {
    expect(splitTextByQuery('hello world', '')).toEqual([{ text: 'hello world', match: false }]);
    expect(splitTextByQuery('hello world', '   ')).toEqual([{ text: 'hello world', match: false }]);
    expect(countTextMatches('hello world', '   ')).toBe(0);
  });

  it('highlights all case-insensitive occurrences while preserving original casing and escaping regex chars', () => {
    expect(splitTextByQuery('Foo bar fOo!', 'foo')).toEqual([
      { text: 'Foo', match: true },
      { text: ' bar ', match: false },
      { text: 'fOo', match: true },
      { text: '!', match: false },
    ]);
    expect(splitTextByQuery('price is $10 (net)', '$10 (net)')).toEqual([
      { text: 'price is ', match: false },
      { text: '$10 (net)', match: true },
    ]);
    expect(countTextMatches('Foo bar fOo!', 'foo')).toBe(2);
  });

  it('keeps exact offsets after Unicode characters whose lowercase expands in UTF-16 (e.g. Turkish İ)', () => {
    // 'İ'.toLowerCase() is 2 code units ('i\u0307'), which breaks toLowerCase().indexOf() slicing.
    expect(splitTextByQuery('İstanbul deploy target', 'deploy')).toEqual([
      { text: 'İstanbul ', match: false },
      { text: 'deploy', match: true },
      { text: ' target', match: false },
    ]);
    expect(countTextMatches('İstanbul deploy target', 'deploy')).toBe(1);
  });
});

describe('stepMatchIndex', () => {
  it('wraps cleanly forward and backward', () => {
    expect(stepMatchIndex(-1, 3, 1)).toBe(0);
    expect(stepMatchIndex(0, 3, 1)).toBe(1);
    expect(stepMatchIndex(2, 3, 1)).toBe(0);
    expect(stepMatchIndex(0, 3, -1)).toBe(2);
    expect(stepMatchIndex(0, 0, 1)).toBe(-1);
  });
});
