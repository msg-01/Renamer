/**
 * Row virtualization: mount only the rows the viewport can see.
 *
 * The preview's scroll container is `.sheet` (rendered above the views), so
 * the hook finds it with `closest` and listens there. Row height is measured
 * from a real mounted row - matched by `rowSelector`, so the top spacer never
 * pollutes the measurement - and CSS stays the single source of the heights
 * the density toggle owns.
 *
 * The first paint mounts a handful of rows regardless, so there is always
 * something to measure before the window math runs.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

export interface WindowedRange {
  start: number;
  /** Exclusive. */
  end: number;
  /** Measured row height; 0 until the first row is on screen. */
  rowHeight: number;
  /** Attach to the rows container; the hook measures and finds the scroller. */
  rowsRef: (element: HTMLElement | null) => void;
}

const OVERSCAN = 10;
/** Rows mounted on first paint, before any measurement exists. */
const FIRST_PAINT = 24;

export function useWindowedRange(rowCount: number, rowSelector: string): WindowedRange {
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(800);
  const [rowHeight, setRowHeight] = useState(0);
  const scrollerRef = useRef<HTMLElement | null>(null);

  const onScroll = useCallback((event: Event) => {
    setScrollTop((event.target as HTMLElement).scrollTop);
  }, []);

  const detach = useCallback(() => {
    if (scrollerRef.current) {
      scrollerRef.current.removeEventListener('scroll', onScroll);
      scrollerRef.current = null;
    }
  }, [onScroll]);

  const attachRows = useCallback(
    (element: HTMLElement | null) => {
      if (!element) {
        detach();
        return;
      }

      // Find (or re-find) the scroll container this list lives in.
      const sheet = element.closest('.sheet');
      if (sheet && sheet !== scrollerRef.current) {
        detach();
        scrollerRef.current = sheet as HTMLElement;
        sheet.addEventListener('scroll', onScroll, { passive: true });
      }

      // Measure a real row; density changes and view switches show up here.
      const row = element.querySelector(rowSelector) as HTMLElement | null;
      const height = row?.getBoundingClientRect().height ?? 0;
      if (height > 0) {
        setRowHeight((prev) => (Math.abs(prev - height) > 0.5 ? height : prev));
      }
      setViewport(scrollerRef.current?.clientHeight ?? 800);
    },
    [detach, onScroll, rowSelector],
  );

  useEffect(() => {
    const onResize = () => setViewport(scrollerRef.current?.clientHeight ?? 800);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      detach();
    };
  }, [detach]);

  if (rowCount === 0 || rowHeight === 0) {
    return {
      start: 0,
      end: Math.min(rowCount, FIRST_PAINT),
      rowHeight,
      rowsRef: attachRows,
    };
  }

  // Distance from the scroller's top to the first row, including whatever is
  // already scrolled past. Sticky headers occupy layout space, so this is the
  // honest offset of row 0.
  const rows = scrollerRef.current;
  const container = rows?.querySelector(rowSelector)?.parentElement ?? null;
  let offset = 0;
  if (rows && container) {
    offset =
      container.getBoundingClientRect().top -
      rows.getBoundingClientRect().top +
      rows.scrollTop;
  }

  const start = Math.max(0, Math.floor((scrollTop - offset) / rowHeight) - OVERSCAN);
  const visible = Math.ceil(viewport / rowHeight) + OVERSCAN * 2;
  const end = Math.min(rowCount, start + visible);

  return { start, end, rowHeight, rowsRef: attachRows };
}
