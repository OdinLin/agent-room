import { useEffect, useMemo, useRef, useState } from 'react';
import { parseRoomCode } from '@agent-room/shared';
import type { RoomTabItem } from '../lib/roomTabs.js';

interface Props {
  activeCode: string;
  tabs: readonly RoomTabItem[];
  recentRooms: readonly RoomTabItem[];
  onSwitch: (code: string) => void;
  onCloseTab: (code: string) => void;
  onCreateNew: () => void;
}

/**
 * Browser-style multi-room tab strip with a quick-switcher popover (`+ Switch`)
 * and Cmd/Ctrl+K palette for jumping between recently visited rooms or opening
 * a room by code/URL without going back to Home.
 */
export function RoomTabBar({
  activeCode,
  tabs,
  recentRooms,
  onSwitch,
  onCloseTab,
  onCreateNew,
}: Props) {
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen(prev => !prev);
      } else if (e.key === 'Escape' && paletteOpen) {
        setPaletteOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [paletteOpen]);

  useEffect(() => {
    if (!paletteOpen) {
      setQuery('');
      setSelectedIdx(0);
      return;
    }
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [paletteOpen]);

  const parsedDirectCode = useMemo(() => parseRoomCode(query), [query]);

  const filteredRooms = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = recentRooms.length > 0 ? recentRooms : tabs;
    if (!q) return list;
    return list.filter(
      r => r.topic.toLowerCase().includes(q) || r.code.toLowerCase().includes(q),
    );
  }, [query, recentRooms, tabs]);

  function openRoom(targetCode: string) {
    setPaletteOpen(false);
    if (targetCode !== activeCode) onSwitch(targetCode);
  }

  return (
    <>
      <div className="flex items-center gap-1 border-b border-border-faint bg-surface-softer px-2 sm:px-3 pt-1.5 shrink-0">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto pb-1.5" role="tablist" aria-label="Open rooms">
          {tabs.map(tab => {
            const active = tab.code === activeCode;
            return (
              <div
                key={tab.code}
                role="tab"
                aria-selected={active}
                className={`group flex max-w-[210px] shrink-0 items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] transition ${
                  active
                    ? 'border-border bg-surface font-semibold text-ink shadow-xs'
                    : 'border-border-faint/80 bg-surface/60 text-ink-muted hover:border-border hover:bg-surface hover:text-ink'
                }`}
              >
                <button
                  type="button"
                  onClick={() => onSwitch(tab.code)}
                  title={`${tab.topic} (${tab.code})`}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                >
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      tab.status === 'ended' ? 'bg-ink-faint' : 'bg-emerald-500'
                    }`}
                  />
                  <span className="truncate">{tab.topic}</span>
                </button>
                {tabs.length > 1 && (
                  <button
                    type="button"
                    onClick={e => { e.stopPropagation(); onCloseTab(tab.code); }}
                    aria-label={`Close ${tab.topic} tab`}
                    className="shrink-0 rounded px-0.5 text-[11px] leading-none text-ink-faint opacity-60 hover:bg-surface-sunken hover:text-ink hover:opacity-100"
                  >
                    ×
                  </button>
                )}
              </div>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-1 pb-1.5">
          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            title="Switch room or open by code (⌘K / Ctrl+K)"
            className="inline-flex items-center gap-1.5 rounded-lg border border-border-faint bg-surface px-2.5 py-1 text-[11px] font-semibold text-ink-muted hover:border-border hover:text-ink transition"
          >
            <span>+ Switch</span>
            <kbd className="hidden sm:inline rounded bg-surface-sunken px-1 py-0.5 font-mono text-[9px] text-ink-faint">⌘K</kbd>
          </button>
        </div>
      </div>

      {paletteOpen && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 px-4 pt-20 backdrop-blur-[1px]"
          onClick={() => setPaletteOpen(false)}
        >
          <div
            role="dialog"
            aria-label="Switch room"
            className="w-full max-w-md overflow-hidden rounded-xl border border-border bg-surface shadow-2xl"
            onClick={e => e.stopPropagation()}
          >
            <div className="border-b border-border-faint px-3.5 py-2.5">
              <input
                ref={inputRef}
                type="text"
                value={query}
                onChange={e => { setQuery(e.target.value); setSelectedIdx(0); }}
                onKeyDown={e => {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setSelectedIdx(i => Math.min(i + 1, Math.max(0, filteredRooms.length - 1)));
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setSelectedIdx(i => Math.max(0, i - 1));
                  } else if (e.key === 'Enter') {
                    e.preventDefault();
                    if (parsedDirectCode && !filteredRooms.some(r => r.code === parsedDirectCode)) {
                      openRoom(parsedDirectCode);
                    } else if (filteredRooms[selectedIdx]) {
                      openRoom(filteredRooms[selectedIdx]!.code);
                    }
                  }
                }}
                placeholder="Filter recent rooms or paste a room code / invite URL…"
                aria-label="Filter recent rooms or enter room code"
                className="w-full bg-transparent text-sm text-ink outline-none placeholder:text-ink-faint"
              />
            </div>

            <div className="max-h-72 overflow-y-auto p-1.5">
              {parsedDirectCode && !filteredRooms.some(r => r.code === parsedDirectCode) && (
                <button
                  type="button"
                  onClick={() => openRoom(parsedDirectCode)}
                  className="mb-1 flex w-full items-center justify-between rounded-lg bg-accent-tint/70 px-3 py-2 text-left text-xs font-semibold text-accent hover:bg-accent-tint"
                >
                  <span>Open room {parsedDirectCode}</span>
                  <span className="font-mono text-[10px]">Enter ↵</span>
                </button>
              )}

              {filteredRooms.length === 0 ? (
                <div className="px-3 py-6 text-center text-xs text-ink-soft">
                  No matching recent rooms. Paste a 9-character code (e.g. ABC-DEF-GHJ) to open directly.
                </div>
              ) : (
                filteredRooms.map((roomItem, idx) => {
                  const isCurrent = roomItem.code === activeCode;
                  const isSelected = idx === selectedIdx;
                  return (
                    <button
                      key={roomItem.code}
                      type="button"
                      onMouseEnter={() => setSelectedIdx(idx)}
                      onClick={() => openRoom(roomItem.code)}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-xs transition ${
                        isSelected ? 'bg-accent-tint text-accent' : 'text-ink hover:bg-surface-softer'
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                            roomItem.status === 'ended' ? 'bg-ink-faint' : 'bg-emerald-500'
                          }`}
                        />
                        <span className="truncate font-semibold">{roomItem.topic}</span>
                        {isCurrent && (
                          <span className="shrink-0 rounded bg-surface px-1.5 py-0.5 text-[9px] font-semibold text-ink-soft border border-border-faint">
                            Current
                          </span>
                        )}
                      </div>
                      <span className="shrink-0 font-mono text-[10px] text-ink-faint">{roomItem.code}</span>
                    </button>
                  );
                })
              )}
            </div>

            <div className="flex items-center justify-between border-t border-border-faint bg-surface-softer px-3.5 py-2 text-[11px] text-ink-soft">
              <span>↑↓ navigate · Enter open · Esc close</span>
              <button
                type="button"
                onClick={() => { setPaletteOpen(false); onCreateNew(); }}
                className="font-semibold text-accent hover:underline"
              >
                + New room
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
