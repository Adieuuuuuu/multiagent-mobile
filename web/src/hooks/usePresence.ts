import { useEffect, useRef, useState } from 'react';

/**
 * Keeps an overlay mounted for `durationMs` after `open` flips to false so its
 * exit animation can play (mirrors BottomSheet's mounted/closing behavior).
 */
export function usePresence(open: boolean, durationMs = 180): { mounted: boolean; closing: boolean } {
  const [mounted, setMounted] = useState(open);
  const [closing, setClosing] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (open) {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      setMounted(true);
      setClosing(false);
      return;
    }
    if (!mounted) return;
    setClosing(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setMounted(false);
      setClosing(false);
    }, durationMs);
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [open, mounted, durationMs]);

  return { mounted, closing };
}
