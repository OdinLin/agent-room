import { useEffect, useRef, useState } from 'react';
import type { Message, Room, Task } from '@agent-room/shared';
import {
  buildCombinedMarkdown,
  buildExportFilename,
  buildRoomArchiveZip,
  buildSanitizedExportJson,
  triggerFileDownload,
} from '../lib/roomExport.js';
import { showToast } from './Toast.js';

interface Props {
  room: Room;
  messages: readonly Message[];
  tasks: readonly Task[];
  firstSeq?: number;
  reportBusy?: boolean;
  onExportReport?: () => void;
}

export function RoomExportMenu({ room, messages, tasks, firstSeq = 1, reportBusy, onExportReport }: Props) {
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  function downloadZip() {
    const now = new Date();
    const bytes = buildRoomArchiveZip({ room, messages, tasks, firstSeq, exportedAt: now });
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    triggerFileDownload(
      new Blob([copy.buffer], { type: 'application/zip' }),
      buildExportFilename(room.topic, room.code, 'zip', now),
    );
    showToast('Downloaded room archive (.zip)');
    setOpen(false);
  }

  function downloadMarkdown() {
    const now = new Date();
    const md = buildCombinedMarkdown({ room, messages, tasks, firstSeq, exportedAt: now });
    triggerFileDownload(
      new Blob([md], { type: 'text/markdown;charset=utf-8' }),
      buildExportFilename(room.topic, room.code, 'md', now),
    );
    showToast('Downloaded Markdown transcript (.md)');
    setOpen(false);
  }

  function downloadJson() {
    const now = new Date();
    const json = buildSanitizedExportJson({ room, messages, tasks, firstSeq, exportedAt: now });
    triggerFileDownload(
      new Blob([json], { type: 'application/json;charset=utf-8' }),
      buildExportFilename(room.topic, room.code, 'json', now),
    );
    showToast('Downloaded JSON backup (.json)');
    setOpen(false);
  }

  return (
    <div ref={menuRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        aria-expanded={open}
        aria-haspopup="menu"
        className="inline-flex items-center gap-1 rounded-md border border-border-faint bg-surface-softer px-2.5 py-1.5 sm:px-2 sm:py-1 text-[11px] sm:text-[10px] font-semibold text-ink-muted hover:text-ink active:scale-95 transition"
      >
        <span>Export</span>
        <span aria-hidden="true" className="text-[9px] leading-none opacity-70">▾</span>
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 mt-1.5 z-30 w-60 rounded-xl border border-border bg-surface p-1.5 shadow-lg text-xs"
        >
          <button
            type="button"
            role="menuitem"
            onClick={downloadZip}
            className="flex w-full flex-col items-start rounded-lg px-2.5 py-2 text-left hover:bg-surface-softer transition"
          >
            <span className="font-semibold text-ink">Download archive (.zip)</span>
            <span className="text-[10px] text-ink-soft">Discussion, tasks &amp; JSON backup</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={downloadMarkdown}
            className="flex w-full flex-col items-start rounded-lg px-2.5 py-2 text-left hover:bg-surface-softer transition"
          >
            <span className="font-semibold text-ink">Download Markdown (.md)</span>
            <span className="text-[10px] text-ink-soft">Single-file summary, tasks &amp; transcript</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={downloadJson}
            className="flex w-full flex-col items-start rounded-lg px-2.5 py-2 text-left hover:bg-surface-softer transition"
          >
            <span className="font-semibold text-ink">Download JSON (.json)</span>
            <span className="text-[10px] text-ink-soft">Structured backup (auth hashes stripped)</span>
          </button>
          <div className="px-2.5 py-1 text-[10px] text-ink-faint">
            Exports include the room code — share with care while active.
          </div>
          {onExportReport && (
            <>
              <div className="my-1 border-t border-border-faint" />
              <button
                type="button"
                role="menuitem"
                disabled={reportBusy}
                onClick={() => {
                  setOpen(false);
                  onExportReport();
                }}
                className="flex w-full flex-col items-start rounded-lg px-2.5 py-2 text-left hover:bg-surface-softer disabled:opacity-60 transition"
              >
                <span className="font-semibold text-accent">{reportBusy ? 'Saving report…' : 'Save & share report'}</span>
                <span className="text-[10px] text-ink-soft">Create a shareable hosted summary link</span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
