import { showToast } from '../components/Toast.js';

function fallbackExecCommandCopy(text: string): boolean {
  if (typeof document === 'undefined' || !document.body) return false;
  const active = document.activeElement as HTMLElement | null;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '0';
  ta.style.left = '-9999px';
  ta.style.opacity = '0';
  ta.style.pointerEvents = 'none';
  document.body.appendChild(ta);
  ta.focus({ preventScroll: true });
  ta.select();
  ta.setSelectionRange(0, ta.value.length);
  let ok = false;
  try {
    ok = typeof document.execCommand === 'function' && document.execCommand('copy');
  } catch {
    ok = false;
  } finally {
    document.body.removeChild(ta);
    if (active && typeof active.focus === 'function') {
      try { active.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  }
  return ok;
}

/**
 * Copy text to the system clipboard. Uses the Async Clipboard API on secure
 * origins and falls back to a hidden textarea + execCommand('copy') on plain
 * HTTP self-hosted origins where navigator.clipboard is unavailable.
 */
export async function writeClipboardText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to legacy execCommand path (e.g. non-HTTPS origin or permission prompt denial).
  }
  return fallbackExecCommandCopy(text);
}

export async function copyText(text: string, successMsg: string): Promise<boolean> {
  const ok = await writeClipboardText(text);
  showToast(ok ? successMsg : 'Failed to copy');
  return ok;
}
