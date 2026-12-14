import { describe, expect, it } from 'vitest';
import type { Message } from '@agent-room/shared';
import {
  buildMessagePermalink,
  firstMessageSeq,
  isMessageSeqInRange,
  lastMessageSeq,
  parseFloorJumpInput,
  parseMessageSeqParam,
  preserveMsgQuery,
  reconcileFetchedMessages,
} from './messageLinks.js';

describe('messageLinks', () => {
  it('parses valid 1-based ?msg=N parameters and ignores invalid ones', () => {
    expect(parseMessageSeqParam('?msg=42')).toBe(42);
    expect(parseMessageSeqParam('?foo=1&msg=7')).toBe(7);
    expect(parseMessageSeqParam('')).toBeNull();
    expect(parseMessageSeqParam('?msg=0')).toBeNull();
    expect(parseMessageSeqParam('?msg=-5')).toBeNull();
    expect(parseMessageSeqParam('?msg=12abc')).toBeNull();
  });

  it('preserves only valid ?msg=N queries across join redirects', () => {
    expect(preserveMsgQuery('?msg=15&extra=1')).toBe('?msg=15');
    expect(preserveMsgQuery('?extra=1')).toBe('');
    expect(preserveMsgQuery('?msg=nope')).toBe('');
  });

  it('builds clean message permalinks', () => {
    expect(buildMessagePermalink('https://www.agent-room.com/', 'ABC-DEF-GHJ', 18))
      .toBe('https://www.agent-room.com/r/ABC-DEF-GHJ?msg=18');
  });

  it('computes stable absolute bounds before and after the 500-message LTRIM window', () => {
    expect(firstMessageSeq(0, 0)).toBe(1);
    expect(lastMessageSeq(0, 0)).toBe(0);
    expect(firstMessageSeq(120, 120)).toBe(1);
    expect(lastMessageSeq(120, 120)).toBe(120);
    // Past MAX_MESSAGES_PER_ROOM: totalCount=540, server keeps last 500 -> #41..#540
    expect(firstMessageSeq(540, 500)).toBe(41);
    expect(lastMessageSeq(540, 500)).toBe(540);
    // Legacy room fallback when totalCount lags loadedCount
    expect(firstMessageSeq(0, 35)).toBe(1);
    expect(lastMessageSeq(0, 35)).toBe(35);
  });

  it('checks whether a target sequence number is inside the retained window', () => {
    expect(isMessageSeqInRange(41, 41, 540)).toBe(true);
    expect(isMessageSeqInRange(540, 41, 540)).toBe(true);
    expect(isMessageSeqInRange(40, 41, 540)).toBe(false);
    expect(isMessageSeqInRange(541, 41, 540)).toBe(false);
    expect(isMessageSeqInRange(1, 1, 0)).toBe(false);
  });

  it('parses floor-jump input without silently clamping out-of-range numbers', () => {
    expect(parseFloorJumpInput('12')).toBe(12);
    expect(parseFloorJumpInput('#540')).toBe(540);
    expect(parseFloorJumpInput('999')).toBe(999);
    expect(parseFloorJumpInput('0')).toBeNull();
    expect(parseFloorJumpInput('abc')).toBeNull();
    expect(parseFloorJumpInput('')).toBeNull();
  });
});

const sampleMsg = (id: number, name = 'Robin'): Message => ({
  id,
  type: 'msg',
  name,
  initials: name.slice(0, 2).toUpperCase(),
  color: '#5B6AFF',
  role: '',
  text: `m${id}`,
  client: name === 'Robin' ? 'web' : 'cc',
  time: id * 1000,
});

describe('reconcileFetchedMessages', () => {
  it('reorders an optimistic local send to match server order when another message landed first', () => {
    const m1 = sampleMsg(1);
    const m2 = sampleMsg(2);
    const optA = sampleMsg(100, 'Robin');
    const agentB = sampleMsg(99, 'Codex');

    const { messages, changed, newlyAddedCount } = reconcileFetchedMessages(
      [m1, m2, optA],
      [agentB, optA],
      new Set([optA.id]),
    );

    expect(changed).toBe(true);
    expect(newlyAddedCount).toBe(1);
    expect(messages.map(m => m.id)).toEqual([1, 2, 99, 100]);
  });

  it('keeps still-in-flight optimistic messages at the tail behind fetched server messages', () => {
    const m1 = sampleMsg(1);
    const optA = sampleMsg(100, 'Robin');
    const optC = sampleMsg(101, 'Robin');
    const agentB = sampleMsg(99, 'Codex');

    const { messages, changed } = reconcileFetchedMessages(
      [m1, optA, optC],
      [agentB, optA],
      new Set([optA.id, optC.id]),
    );

    expect(changed).toBe(true);
    expect(messages.map(m => m.id)).toEqual([1, 99, 100, 101]);
  });

  it('leaves confirmed messages untouched and reports changed=false when nothing changed', () => {
    const existing = [sampleMsg(1), sampleMsg(2)];
    const { messages, changed, newlyAddedCount } = reconcileFetchedMessages(
      existing,
      [sampleMsg(2)],
      new Set(),
    );
    expect(changed).toBe(false);
    expect(newlyAddedCount).toBe(0);
    expect(messages).toBe(existing);
  });
});
