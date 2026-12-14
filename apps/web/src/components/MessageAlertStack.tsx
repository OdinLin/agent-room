import { Avatar } from './Avatar.js';

export interface MessageAlertItem {
  id: string;
  messageId: number;
  senderName: string;
  senderRole?: string;
  initials: string;
  color: string;
  preview: string;
}

interface Props {
  alerts: readonly MessageAlertItem[];
  onDismiss: (id: string) => void;
  onSelect: (id: string, messageId: number) => void;
}

/**
 * Non-blocking auto-dismissing stack of new-message popups (top-right).
 * Clicking a card jumps to that specific message and dismisses the popup.
 */
export function MessageAlertStack({ alerts, onDismiss, onSelect }: Props) {
  if (alerts.length === 0) return null;
  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed right-4 top-16 z-40 flex w-[min(340px,calc(100vw-2rem))] flex-col gap-2"
    >
      {alerts.map(alert => (
        <div
          key={alert.id}
          className="pointer-events-auto flex items-start gap-2.5 rounded-xl border border-border bg-surface/95 p-3 shadow-lg backdrop-blur transition"
        >
          <button
            type="button"
            onClick={() => onSelect(alert.id, alert.messageId)}
            className="flex min-w-0 flex-1 items-start gap-2.5 text-left"
          >
            <Avatar initials={alert.initials} color={alert.color} size="sm" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-[11px]">
                <span className="truncate font-semibold text-ink">{alert.senderName}</span>
                {alert.senderRole && (
                  <span className="truncate text-[10px] text-ink-faint">· {alert.senderRole}</span>
                )}
              </div>
              <p className="mt-0.5 line-clamp-2 text-[12px] leading-snug text-ink-muted">
                {alert.preview}
              </p>
            </div>
          </button>
          <button
            type="button"
            onClick={() => onDismiss(alert.id)}
            aria-label="Dismiss notification"
            className="shrink-0 rounded p-0.5 text-xs text-ink-faint hover:bg-surface-sunken hover:text-ink"
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
