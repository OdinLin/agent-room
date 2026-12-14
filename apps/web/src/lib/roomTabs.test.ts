import { describe, expect, it } from 'vitest';
import { closeOpenTab, recordRecentRoom, upsertOpenTab, type RoomTabItem } from './roomTabs.js';

const item = (code: string, topic: string, ts = 100): RoomTabItem => ({
  code,
  topic,
  status: 'active',
  lastVisitedAt: ts,
});

describe('roomTabs', () => {
  it('preserves tab order when updating an existing open tab', () => {
    const t1 = upsertOpenTab(item('AAA-AAA-AAA', 'Alpha', 1), []);
    const t2 = upsertOpenTab(item('BBB-BBB-BBB', 'Beta', 2), t1);
    const t3 = upsertOpenTab(item('AAA-AAA-AAA', 'Alpha Renamed', 3), t2);
    expect(t3.map(t => `${t.code}:${t.topic}`)).toEqual([
      'AAA-AAA-AAA:Alpha Renamed',
      'BBB-BBB-BBB:Beta',
    ]);
  });

  it('picks the adjacent tab when closing the active tab', () => {
    const tabs = [
      item('AAA-AAA-AAA', 'A'),
      item('BBB-BBB-BBB', 'B'),
      item('CCC-CCC-CCC', 'C'),
    ];
    const closedMiddle = closeOpenTab('BBB-BBB-BBB', 'BBB-BBB-BBB', tabs);
    expect(closedMiddle.tabs.map(t => t.code)).toEqual(['AAA-AAA-AAA', 'CCC-CCC-CCC']);
    expect(closedMiddle.nextActiveCode).toBe('CCC-CCC-CCC');

    const closedInactive = closeOpenTab('AAA-AAA-AAA', 'CCC-CCC-CCC', tabs);
    expect(closedInactive.nextActiveCode).toBeNull();
  });

  it('orders recent rooms by most recently visited without duplicates', () => {
    const r1 = recordRecentRoom(item('AAA-AAA-AAA', 'A', 1), []);
    const r2 = recordRecentRoom(item('BBB-BBB-BBB', 'B', 2), r1);
    const r3 = recordRecentRoom(item('AAA-AAA-AAA', 'A2', 3), r2);
    expect(r3.map(r => r.code)).toEqual(['AAA-AAA-AAA', 'BBB-BBB-BBB']);
    expect(r3[0]!.topic).toBe('A2');
  });
});
