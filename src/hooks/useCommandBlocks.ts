import { useState, useCallback, useRef } from 'react';
import type { CommandBlock } from '../types';
import { CommandBlockParser } from '../utils/commandBlocks';

const MAX_BLOCKS = 200;

/** Tracks the commands a shell with OSC 133 integration has run in a pane. */
export function useCommandBlocks() {
  const [blocks, setBlocks] = useState<CommandBlock[]>([]);
  const parserRef = useRef<CommandBlockParser | null>(null);

  const appendOutput = useCallback((data: string) => {
    parserRef.current ??= new CommandBlockParser();
    const finished = parserRef.current.push(data);
    if (finished.length > 0) {
      setBlocks((prev) => [...prev, ...finished].slice(-MAX_BLOCKS));
    }
  }, []);

  const toggleCollapse = useCallback((blockId: string) => {
    setBlocks((prev) =>
      prev.map((b) =>
        b.id === blockId ? { ...b, collapsed: !b.collapsed } : b,
      ),
    );
  }, []);

  const clearBlocks = useCallback(() => {
    setBlocks([]);
    parserRef.current = null;
  }, []);

  return { blocks, appendOutput, toggleCollapse, clearBlocks };
}
