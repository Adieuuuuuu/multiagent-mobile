import { useLayoutEffect, useRef, useState } from 'react';

/**
 * Long user messages / subagent prompts start collapsed to `collapsedHeightPx` and offer
 * an inline "Show more / Show less" toggle matching Claude Code Desktop's bubble UX.
 */
export function CollapsibleUserText({
  text,
  collapsedHeightPx = 411,
  className = 'user-msg-text',
}: {
  text: string;
  collapsedHeightPx?: number;
  className?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      setOverflows(el.scrollHeight > collapsedHeightPx + 18);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text, collapsedHeightPx]);

  return (
    <>
      <div
        ref={ref}
        className={`${className}${overflows && !expanded ? ' is-collapsed' : ''}`}
        style={overflows && !expanded ? { maxHeight: `${collapsedHeightPx}px` } : undefined}
      >
        {text}
      </div>
      {overflows && (
        <button
          type="button"
          className="user-msg-toggle-btn"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? 'Show less' : 'Show more'}
        </button>
      )}
    </>
  );
}
