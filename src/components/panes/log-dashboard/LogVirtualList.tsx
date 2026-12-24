import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { LogEntry, TimestampFormat } from '../../../types';
import { LogEntryRow } from './LogEntryRow';
import { ROW_HEIGHT, visibleRange } from './visibleRange';

interface LogVirtualListProps {
  entries: LogEntry[];
  expandedIds: Set<string>;
  onToggleExpand: (id: string) => void;
  autoScroll: boolean;
  onAutoScrollChange: (v: boolean) => void;
  timestampFormat?: TimestampFormat;
}

export function LogVirtualList({
  entries,
  expandedIds,
  onToggleExpand,
  autoScroll,
  onAutoScrollChange,
  timestampFormat = 'HH:mm:ss.SSS',
}: LogVirtualListProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const lastScrollTop = useRef(0);
  const isUserScrolling = useRef(false);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(600);

  // Expanded rows are taller
  const getRowHeight = useCallback(
    (index: number) => {
      const entry = entries[index];
      if (entry && expandedIds.has(entry.id)) {
        // Expanded: estimate based on raw text lines
        const lineCount = Math.max(1, entry.rawText.split('\n').length);
        return ROW_HEIGHT + 20 + lineCount * 18;
      }
      return ROW_HEIGHT;
    },
    [entries, expandedIds],
  );

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const observer = new ResizeObserver(() => {
      setViewportHeight(container.clientHeight);
      // A hidden list reports position 0 and gets its real one back when it is shown.
      setScrollTop(container.scrollTop);
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  // Auto-scroll to bottom when new entries arrive, before the browser paints: a large
  // batch moves the bottom past the rows drawn for the old position.
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!autoScroll || !container) return;
    container.scrollTop = container.scrollHeight;
    // The scroll event for this move must not look like the user scrolling up.
    lastScrollTop.current = container.scrollTop;
    setScrollTop(container.scrollTop);
  }, [entries.length, autoScroll, viewportHeight]);

  const handleScrollToBottom = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    container.scrollTop = container.scrollHeight;
    isUserScrolling.current = false;
    onAutoScrollChange(true);
  }, [onAutoScrollChange]);

  const handleScroll = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;

    const { scrollTop, scrollHeight, clientHeight } = container;
    setScrollTop(scrollTop);
    const isAtBottom = scrollHeight - scrollTop - clientHeight < ROW_HEIGHT;

    // Detect scroll direction
    if (scrollTop < lastScrollTop.current && !isAtBottom) {
      // Scrolling up — disable auto-scroll. A list that got shorter stays at the bottom.
      if (autoScroll) {
        isUserScrolling.current = true;
        onAutoScrollChange(false);
      }
    } else if (isAtBottom && !autoScroll) {
      // Scrolled to bottom — re-enable auto-scroll
      isUserScrolling.current = false;
      onAutoScrollChange(true);
    }

    lastScrollTop.current = scrollTop;
  }, [autoScroll, onAutoScrollChange]);

  const range = visibleRange(entries.length, getRowHeight, scrollTop, viewportHeight);

  return (
    <div className="log-virtual-list__wrap">
      <div
        ref={containerRef}
        className="log-virtual-list"
        onScroll={handleScroll}
      >
        <div className="log-virtual-list__spacer" style={{ height: range.totalHeight }}>
          <div
            className="log-virtual-list__viewport"
            style={{ transform: `translateY(${range.offsetTop}px)` }}
          >
            {entries.slice(range.start, range.end).map((entry) => (
              <LogEntryRow
                key={entry.id}
                entry={entry}
                isExpanded={expandedIds.has(entry.id)}
                onToggle={() => onToggleExpand(entry.id)}
                timestampFormat={timestampFormat}
              />
            ))}
          </div>
        </div>
      </div>
      {!autoScroll && (
        <button
          type="button"
          className="log-virtual-list__scroll-down"
          onClick={handleScrollToBottom}
          title="Scroll to bottom"
        >
          ↓
        </button>
      )}
    </div>
  );
}
