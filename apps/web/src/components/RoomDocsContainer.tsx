import { useEffect } from 'react';
import type { DocActor } from '@agent-room/upstash-client';
import { useRoomDocs } from '../hooks/useRoomDocs.js';
import { RoomDocsPane } from './RoomDocsPane.js';

interface Props {
  code: string;
  actor: DocActor | null;
  open: boolean;
  isHost: boolean;
  ended: boolean;
  canSpeak: boolean;
  compact?: boolean;
  onCountChange?: (activeCount: number) => void;
}

/**
 * Lazy-loaded boundary that owns `useRoomDocs` + `RoomDocsPane`, keeping all
 * live-document storage, diffing, and editor code out of the main room bundle
 * until a user opens the Docs tab or Split view.
 */
export function RoomDocsContainer({
  code,
  actor,
  open,
  isHost,
  ended,
  canSpeak,
  compact = false,
  onCountChange,
}: Props) {
  const roomDocs = useRoomDocs(code, actor, { open });

  useEffect(() => {
    if (roomDocs.loaded) onCountChange?.(roomDocs.activeDocCount);
  }, [roomDocs.loaded, roomDocs.activeDocCount, onCountChange]);

  return (
    <RoomDocsPane
      roomDocs={roomDocs}
      roomCode={code}
      isHost={isHost}
      ended={ended}
      canSpeak={canSpeak}
      compact={compact}
    />
  );
}
