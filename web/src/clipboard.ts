/** Copy plain text with the async Clipboard API, falling back to a hidden textarea + execCommand. */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Permission denied / insecure context / WebView restriction: fall through to execCommand.
  }
  return copyWithExecCommand(text);
}

function copyWithExecCommand(text: string): boolean {
  if (typeof document === 'undefined' || !document.body) return false;
  let previousFocus: { focus?: (options?: FocusOptions) => void } | null = null;
  let ta: HTMLTextAreaElement | null = null;
  try {
    const active = document.activeElement as { focus?: (options?: FocusOptions) => void } | null;
    previousFocus = active && typeof active.focus === 'function' ? active : null;
    ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.setAttribute('aria-hidden', 'true');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '-9999px';
    ta.style.opacity = '0';
    ta.style.fontSize = '16px';
    document.body.appendChild(ta);
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, text.length);
    return typeof document.execCommand === 'function' && document.execCommand('copy');
  } catch {
    return false;
  } finally {
    try {
      ta?.remove();
    } catch {
      // ignore cleanup failure
    }
    try {
      previousFocus?.focus?.({ preventScroll: true });
    } catch {
      // ignore focus restore failure
    }
  }
}
