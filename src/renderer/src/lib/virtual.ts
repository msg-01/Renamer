/**
 * Row virtualization: mount only the rows the viewport can see.
 *
 * The preview's scroll container is `.sheet` (rendered above the views), so
 * the hook finds it with `closest` and listens there. One scroller is shared
 * by all four views, so the hook adopts the scroller's current position when
 * it attaches - otherwise a view switch would render a window around this
 * view's stale position while the viewport sits somewhere else.
 *
 * Row height is measured from a real mounted row - matched by `rowSelector`,
 * so a spacer never pollutes the measurement - and re-measured whenever the
 * row count or a height-changing revision (the density setting) changes.
 * CSS stays the single source of the heights.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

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

export function useWindowedRange(
  rowCount: number,
  rowSelector: string,
  /** Changes when row height can change (density); forces a re-measure. */
  revision: string = '',
): WindowedRange {
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(800);
  const [rowHeight, setRowHeight] = useState(0);
  const scrollerRef = useRef<HTMLElement | null>(null);
  const containerRef = useRef<HTMLElement | null>(null);
  /** Distance from the scroller's top to row 0's layout position. */
  const offsetRef = useRef(0);

  const onScroll = useCallback((event: Event) => {
    setScrollTop((event.target as HTMLElement).scrollTop);
  }, []);

  const detach = useCallback(() => {
    if (scrollerRef.current) {
      scrollerRef.current.removeEventListener('scroll', onScroll);
      scrollerRef.current = null;
    }
  }, [onScroll]);

  const measure = useCallback(() => {
    const container = containerRef.current;
    const scroller = scrollerRef.current;
    if (!container) return;

    // A real row, never a spacer.
    const row = container.querySelector(rowSelector) as HTMLElement | null;
    const height = row?.getBoundingClientRect().height ?? 0;
    if (height > 0) {
      setRowHeight((prev) => (Math.abs(prev - height) > 0.5 ? height : prev));
    }

    if (scroller) {
      // Scroll-independent: the scroller's scrollTop cancels the visible
      // offset, leaving row 0's content position (sticky header included).
      offsetRef.current =
        container.getBoundingClientRect().top -
        scroller.getBoundingClientRect().top +
        scroller.scrollTop;
      setViewport(scroller.clientHeight);
    }
  }, [rowSelector]);

  const attachRows = useCallback(
    (element: HTMLElement | null) => {
      containerRef.current = element;
      if (!element) {
        detach();
        return;
      }

      const sheet = element.closest('.sheet');
      if (sheet && sheet !== scrollerRef.current) {
        detach();
        scrollerRef.current = sheet as HTMLElement;
        sheet.addEventListener('scroll', onScroll, { passive: true });
        // Adopt the shared scroller's position; the previous view left it
        // wherever the user was reading.
        setScrollTop(sheet.scrollTop);
      }

      measure();
    },
    [detach, measure, onScroll],
  );

  // Re-measure after layout whenever the row set or its height can change.
  // The ref callback alone cannot see a density toggle: it only flips a class.
  useLayoutEffect(() => {
    measure();
  }, [measure, revision, rowCount]);

  useEffect(() => {
    const onResize = () => measure();
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      detach();
    };
  }, [detach, measure]);

  if (rowCount === 0 || rowHeight === 0) {
    return {
      start: 0,
      end: Math.min(rowCount, FIRST_PAINT),
      rowHeight,
      rowsRef: attachRows,
    };
  }

  const visible = Math.ceil(viewport / rowHeight) + OVERSCAN * 2;
  // Clamp to the row set: a filter can shrink 1200 rows to 3 while the user
  // is scrolled deep, and an unclamped window would mount nothing at all.
  const maxStart = Math.max(0, rowCount - visible);
  const rawStart = Math.floor((scrollTop - offsetRef.current) / rowHeight) - OVERSCAN;
  const start = Math.min(maxStart, Math.max(0, rawStart));
  const end = Math.min(rowCount, start + visible);

  return { start, end, rowHeight, rowsRef: attachRows };
}
