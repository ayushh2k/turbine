import { useEffect, useRef, useCallback, useState, memo } from 'react';
import { Terminal } from '@xterm/xterm';
import { WebglAddon } from '@xterm/addon-webgl';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { ImageAddon } from '@xterm/addon-image';
import { invoke } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import { useSettingsStore } from '../../state/settingsStore';
import { getXtermTheme } from '../../themes/themeEngine';
import { useCommandBlocks } from '../../hooks/useCommandBlocks';
import { TerminalSearch } from './TerminalSearch';
import { CommandBlocksPanel } from './CommandBlocksPanel';
import { MediaOverlay, detectMediaUrl, type MediaItem } from '../viewers/MediaOverlay';
import { TerminalContextMenu } from './TerminalContextMenu';
import { usePtyStatusStore } from '../../hooks/usePtyStatus';
import { useWorkspaceStore } from '../../state/workspaceStore';
import { useSearchStore } from '../../state/searchStore';
import { spawnPaneSession, type StartupCommand } from '../../state/terminalSession';
import { allTerminals, getTerminal, registerTerminal } from '../../state/terminalRegistry';
import { attachPtyConsumer } from '../../utils/ptyData';
import { isTerminalReport, stripPasteMarkers } from '../../utils/terminalInput';
import '@xterm/xterm/css/xterm.css';
import './TerminalPane.css';

// macOS 26.5's WKWebView garbles xterm's WebGL glyph atlas (xtermjs/xterm.js#5816).
// Gate the WebGL renderer off there and let the DOM renderer take over until the
// upstream fix ships. Resolved once at module load; terminals created before the
// version arrives skip WebGL for that first frame only.
let webglBroken = false;
const webglGateReady = invoke<string | null>('get_macos_version')
  .then((v) => {
    if (!v) return;
    const [maj = 0, min = 0] = v.split('.').map(Number);
    webglBroken = maj > 26 || (maj === 26 && min >= 5);
  })
  .catch(() => {});

// Longest unterminated line kept while scanning for media URLs.
const MAX_SCAN_LINE_CHARS = 8192;

// A WebGL context lost sooner than this after it was created was evicted because the
// webview has too many. Asking for another would evict the next terminal's, forever.
const WEBGL_EVICTION_WINDOW_MS = 60_000;

/** Fits the terminal to its container. False when hidden, where any size would be wrong. */
function fitIfVisible(container: HTMLElement | null, fitAddon: FitAddon): boolean {
  if (!container || container.offsetWidth === 0 || container.offsetHeight === 0) return false;
  try {
    fitAddon.fit();
    return true;
  } catch {
    return false;
  }
}

// Detached node where we park xterm's DOM element during the gap between unmount and
// remount, so the canvas / WebGL context isn't destroyed and we don't lose render state.
function getParkingNode(): HTMLElement {
  let node = document.getElementById('turbine-terminal-parking');
  if (!node) {
    node = document.createElement('div');
    node.id = 'turbine-terminal-parking';
    node.style.position = 'absolute';
    node.style.left = '-9999px';
    node.style.top = '0';
    node.style.width = '0';
    node.style.height = '0';
    node.style.overflow = 'hidden';
    node.style.visibility = 'hidden';
    node.setAttribute('aria-hidden', 'true');
    document.body.appendChild(node);
  }
  return node;
}

interface TerminalPaneProps {
  paneId: string;
  cwd?: string;
  env?: Record<string, string>;
  shell?: string | null;
  startupCommand?: string | null;
  autoLaunch?: boolean;
  runOnce?: boolean;
  isFocused?: boolean;
  onFocus?: () => void;
  broadcastWrite?: (data: Uint8Array) => void;
  themeId?: string;
  onSplitH?: () => void;
  onSplitV?: () => void;
  onClosePane?: () => void;
  onDetachPane?: () => void;
  onRestart?: () => void;
}

function TerminalPaneInner({
  paneId,
  cwd = '.',
  env = {},
  shell = null,
  startupCommand = null,
  autoLaunch = false,
  runOnce = false,
  isFocused = false,
  onFocus,
  broadcastWrite,
  themeId,
  onSplitH,
  onSplitV,
  onClosePane,
  onDetachPane,
  onRestart,
}: TerminalPaneProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const [showSearch, setShowSearch] = useState(false);
  const [showCommandBlocks, setShowCommandBlocks] = useState(false);
  const [mediaItems, setMediaItems] = useState<MediaItem[]>([]);
  const [showScrollDown, setShowScrollDown] = useState(false);
  const showScrollDownRef = useRef(false);
  const scrollRafRef = useRef<number | null>(null);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  const [fileDragOver, setFileDragOver] = useState(false);
  const broadcastWriteRef = useRef<typeof broadcastWrite>(broadcastWrite);
  const isFocusedRef = useRef(isFocused);
  const launchRef = useRef({ startupCommand, autoLaunch, runOnce });
  const {
    blocks: commandBlocks,
    appendOutput,
    toggleCollapse,
    clearBlocks,
  } = useCommandBlocks();

  const scrollbackLines = useSettingsStore((s) => s.settings.terminalScrollbackLines);
  const defaultShell = useSettingsStore((s) => s.settings.defaultShell);

  // Global search-across-panes state
  const globalSearchQuery = useSearchStore((s) => s.query);
  const globalSearchVisible = useSearchStore((s) => s.visible);
  const globalSearchScope = useSearchStore((s) => s.paneScope);
  const globalFindTick = useSearchStore((s) => s.findTick);
  const globalFindDirection = useSearchStore((s) => s.findDirection);
  const setStatus = usePtyStatusStore((s) => s.setStatus);
  const setPaneSize = usePtyStatusStore((s) => s.setPaneSize);
  const effectiveShell = shell ?? defaultShell;

  // PTY process status for session-ended overlay
  const ptyEntry = usePtyStatusStore((s) => s.statuses.get(paneId));
  const processExited = ptyEntry != null && ptyEntry.status !== 'running';
  const exitCode = ptyEntry?.exitCode;

  const hasCommandBlocks = commandBlocks.length > 0;
  useEffect(() => {
    if (hasCommandBlocks) {
      setShowCommandBlocks(true);
    }
  }, [hasCommandBlocks]);

  useEffect(() => {
    broadcastWriteRef.current = broadcastWrite;
    isFocusedRef.current = isFocused;
    launchRef.current = { startupCommand, autoLaunch, runOnce };
  }, [broadcastWrite, isFocused, startupCommand, autoLaunch, runOnce]);

  useEffect(() => {
    const handleSearch = (event: Event) => {
      const customEvent = event as CustomEvent<{ paneId?: string }>;
      if (customEvent.detail?.paneId !== paneId) {
        return;
      }

      setShowSearch(true);
      terminalRef.current?.focus();
    };

    window.addEventListener('turbine:search-focused-pane', handleSearch);
    return () => window.removeEventListener('turbine:search-focused-pane', handleSearch);
  }, [paneId]);

  useEffect(() => {
    if (isFocused) {
      terminalRef.current?.focus();
    }
  }, [isFocused]);

  // Global search-across-panes: highlight matches when query changes
  useEffect(() => {
    const addon = searchAddonRef.current;
    if (!addon) return;

    // Determine if this pane should participate in global search
    const shouldSearch = globalSearchVisible && globalSearchQuery &&
      (globalSearchScope === 'all' || (globalSearchScope === 'focused' && isFocused));

    if (shouldSearch) {
      addon.findNext(globalSearchQuery);
    } else {
      addon.clearDecorations();
    }
  }, [globalSearchQuery, globalSearchVisible, globalSearchScope, isFocused]);

  // Global search: respond to find-next / find-previous button clicks
  useEffect(() => {
    if (globalFindTick === 0) return; // skip initial render
    const addon = searchAddonRef.current;
    if (!addon || !globalSearchQuery || !globalSearchVisible) return;

    const shouldSearch = globalSearchScope === 'all' || (globalSearchScope === 'focused' && isFocused);
    if (!shouldSearch) return;

    if (globalFindDirection === 'next') {
      addon.findNext(globalSearchQuery);
    } else {
      addon.findPrevious(globalSearchQuery);
    }
  }, [globalFindTick, globalFindDirection, globalSearchQuery, globalSearchVisible, globalSearchScope, isFocused]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) {
      return;
    }

    terminal.options.theme = themeId
      ? getXtermTheme(themeId)
      : {
          background: '#0b1929',
          foreground: '#c8dce8',
          cursor: '#00e5c8',
          selectionBackground: '#1a355080',
        };
  }, [themeId]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) {
      return;
    }

    terminal.options.scrollback = scrollbackLines;
  }, [scrollbackLines]);

  // Initialize terminal and spawn the PTY once per session-defining input.
  useEffect(() => {
    if (!containerRef.current) return;

    const cached = getTerminal(paneId);
    let terminal: Terminal;
    let fitAddon: FitAddon;
    let searchAddon: SearchAddon;
    const isCacheHit = cached !== undefined;

    if (cached) {
      terminal = cached.terminal;
      fitAddon = cached.fitAddon;
      searchAddon = cached.searchAddon;
      // Move parked xterm element back into the live container.
      if (terminal.element && terminal.element.parentNode !== containerRef.current) {
        containerRef.current.appendChild(terminal.element);
      }
    } else {
      terminal = new Terminal({
        scrollback: scrollbackLines,
        cursorBlink: true,
        fontSize: 13,
        fontFamily: "'JetBrains Mono', 'Fira Code', 'Cascadia Code', monospace",
        theme: (themeId ? getXtermTheme(themeId) : undefined) ?? {
          background: '#0b1929',
          foreground: '#c8dce8',
          cursor: '#00e5c8',
          selectionBackground: '#1a355080',
        },
        allowProposedApi: true,
        macOptionIsMeta: true,
        linkHandler: {
          activate: (_event, uri) => {
            openUrl(uri).catch(() => {});
          },
        },
      });

      fitAddon = new FitAddon();
      searchAddon = new SearchAddon();

      terminal.loadAddon(fitAddon);
      terminal.loadAddon(searchAddon);

      // Web links addon — make URLs in terminal output clickable
      const webLinksAddon = new WebLinksAddon((_event, uri) => {
        openUrl(uri).catch(() => {});
      });
      terminal.loadAddon(webLinksAddon);

      terminal.open(containerRef.current);

      // Try WebGL addon, fall back silently to the DOM renderer.
      const capturedTerminal = terminal;
      webglGateReady.then(() => {
        if (webglBroken) return;
        // Each new addon needs its own handler or the second loss leaves a dead renderer.
        const attachWebgl = () => {
          const attachedAt = Date.now();
          const webglAddon = new WebglAddon();
          webglAddon.onContextLoss(() => {
            webglAddon.dispose();
            if (Date.now() - attachedAt < WEBGL_EVICTION_WINDOW_MS) return;
            try {
              attachWebgl();
            } catch {
              // WebGL gone for good — DOM renderer takes over.
            }
          });
          capturedTerminal.loadAddon(webglAddon);
        };
        try {
          attachWebgl();
        } catch {
          // WebGL not available or terminal disposed — DOM renderer is fine.
        }
      });

      // Image addon — Sixel + iTerm image protocol (IIP) support
      try {
        const imageAddon = new ImageAddon({
          enableSizeReports: true,
          storageLimit: 128,
          showPlaceholder: true,
          sixelSupport: true,
          sixelScrolling: true,
          sixelPaletteLimit: 256,
          sixelSizeLimit: 25_000_000,
          iipSupport: true,
          iipSizeLimit: 20_000_000,
        });
        terminal.loadAddon(imageAddon);
      } catch {
        // Image addon not available
      }

      registerTerminal(paneId, { terminal, fitAddon, searchAddon });
    }

    terminalRef.current = terminal;
    fitAddonRef.current = fitAddon;
    searchAddonRef.current = searchAddon;

    const fitted = fitIfVisible(containerRef.current, fitAddon);
    setPaneSize(paneId, terminal.cols, terminal.rows);
    // The [isFocused] effect runs before this terminal exists.
    if (isFocusedRef.current) terminal.focus();

    if (!isCacheHit) {
      setStatus(paneId, 'running', null);
      clearBlocks();
      setShowCommandBlocks(false);

      const { startupCommand: command, autoLaunch: launch, runOnce: once } = launchRef.current;
      const startup: StartupCommand | null =
        launch && command ? { kind: once ? 'process' : 'typed', command } : null;
      if (startup?.kind === 'process') terminal.writeln(`\x1b[2m$ ${startup.command}\x1b[0m`);

      spawnPaneSession({
        paneId,
        cwd,
        env,
        shell: effectiveShell,
        startup,
        cols: terminal.cols,
        rows: terminal.rows,
      }).then(() => {
        // The job is done once: a restart of the pane or the app gets a plain shell.
        if (once) {
          useWorkspaceStore.setState((s) => ({
            workspaces: s.workspaces.map((w) => ({
              ...w,
              panes: w.panes.map((p) =>
                p.id === paneId
                  ? { ...p, autoLaunch: false, startupCommand: null, runOnce: false }
                  : p,
              ),
            })),
          }));
        }
      }).catch((err) => {
        setStatus(paneId, 'errored', null);
        terminal.writeln(`\r\n\x1b[31mFailed to spawn shell: ${err}\x1b[0m`);
      });
    } else if (fitted) {
      // PTY is still alive; just re-sync the size in case it changed.
      invoke('pty_resize', { paneId, cols: terminal.cols, rows: terminal.rows }).catch(() => {});
    }

    // Scan output for command blocks and media URLs (line-buffered)
    const decoder = new TextDecoder();
    let lineBuffer = '';
    const detachScanner = attachPtyConsumer(paneId, {
      onBytes: (bytes) => {
        const text = decoder.decode(bytes, { stream: true });
        appendOutput(text);
        const lines = (lineBuffer + text).split('\n');
        lineBuffer = (lines.pop() ?? '').slice(-MAX_SCAN_LINE_CHARS);
        for (const line of lines) {
          const media = detectMediaUrl(line);
          if (media) {
            setMediaItems((prev) => [...prev.slice(-4), media]); // keep last 5
          }
        }
      },
    });

    const writeToPty = (data: string) => {
      const bytes = new TextEncoder().encode(data);
      if (broadcastWriteRef.current && !isTerminalReport(data)) {
        broadcastWriteRef.current(bytes);
      } else {
        invoke('pty_write', { paneId, data: Array.from(bytes) }).catch(() => {
          // write failed — pane may be dead
        });
      }
    };

    // Send keystrokes to PTY (or broadcast to multiple panes)
    const dataDisposable = terminal.onData(writeToPty);

    // Handle resize
    const syncSize = () => {
      if (!fitIfVisible(containerRef.current, fitAddon)) return;
      setPaneSize(paneId, terminal.cols, terminal.rows);
      invoke('pty_resize', { paneId, cols: terminal.cols, rows: terminal.rows }).catch(() => {});
    };
    const resizeObserver = new ResizeObserver(syncSize);
    resizeObserver.observe(containerRef.current);

    // WebGL glyph atlas can corrupt (garbled text a resize clears by rebuilding).
    // clearTextureAtlas() rebuilds it, but each call costs a re-raster flash, so
    // only fire on the rare events where corruption surfaces — not per output.
    // Mid-session corruption is cleared manually via Ctrl/Cmd+Shift+L.
    const clearAtlas = () => {
      if (document.visibilityState !== 'visible') return;
      try {
        terminal.clearTextureAtlas();
      } catch {
        // Renderer disposed or DOM renderer active — nothing to clear.
      }
    };

    document.addEventListener('visibilitychange', clearAtlas);
    window.addEventListener('focus', clearAtlas);

    // DPR change (window moved to a monitor with a different pixel ratio)
    // desyncs the WebGL canvas — re-fit, then rebuild the atlas.
    const dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    const onDprChange = () => {
      syncSize();
      clearAtlas();
    };
    dprQuery.addEventListener('change', onDprChange);

    // Copy/paste keybindings
    terminal.attachCustomKeyEventHandler((e) => {
      // Ctrl+Shift+C — copy
      if (e.ctrlKey && e.shiftKey && e.key === 'C' && e.type === 'keydown') {
        const selection = terminal.getSelection();
        if (selection) {
          navigator.clipboard.writeText(selection).catch(() => {});
        }
        return false;
      }
      // Ctrl+Shift+V — paste
      if (e.ctrlKey && e.shiftKey && e.key === 'V' && e.type === 'keydown') {
        navigator.clipboard.readText().then((text) => {
          terminal.paste(stripPasteMarkers(text));
        }).catch(() => {});
        return false;
      }
      // Ctrl+F — toggle search
      if (e.ctrlKey && !e.shiftKey && e.key === 'f' && e.type === 'keydown') {
        setShowSearch((prev) => !prev);
        return false;
      }
      // Ctrl/Cmd+Shift+L — force WebGL atlas rebuild (clears garbled glyphs)
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'L' && e.type === 'keydown') {
        for (const { terminal: t } of allTerminals()) {
          try {
            t.clearTextureAtlas();
          } catch {
            // renderer disposed or DOM renderer active
          }
        }
        return false;
      }
      // Option+Arrow / Option+Delete — word navigation/deletion (Mac)
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.type === 'keydown') {
        switch (e.key) {
          case 'ArrowLeft':
            writeToPty('\x1bb');
            return false;
          case 'ArrowRight':
            writeToPty('\x1bf');
            return false;
          case 'ArrowUp':
            writeToPty('\x1b[1;3A');
            return false;
          case 'ArrowDown':
            writeToPty('\x1b[1;3B');
            return false;
          case 'Backspace':
            writeToPty('\x1b\x7f');
            return false;
        }
      }
      return true;
    });

    // Scroll-to-bottom tracking: use rAF to batch updates and avoid re-render storms
    const updateScrollState = () => {
      const buffer = terminal.buffer.active;
      const isAtBottom = buffer.viewportY >= buffer.baseY;
      const shouldShow = !isAtBottom;
      if (showScrollDownRef.current !== shouldShow) {
        showScrollDownRef.current = shouldShow;
        setShowScrollDown(shouldShow);
      }
    };

    const scheduleScrollCheck = () => {
      if (scrollRafRef.current !== null) return;
      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = null;
        updateScrollState();
      });
    };

    const scrollDisposable = terminal.onScroll(scheduleScrollCheck);
    const writeDisposable = terminal.onWriteParsed(scheduleScrollCheck);

    return () => {
      detachScanner();
      dataDisposable.dispose();
      scrollDisposable.dispose();
      writeDisposable.dispose();
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
      resizeObserver.disconnect();
      document.removeEventListener('visibilitychange', clearAtlas);
      window.removeEventListener('focus', clearAtlas);
      dprQuery.removeEventListener('change', onDprChange);

      // Splits and tab moves unmount a pane whose shell is still running. Park its
      // element so the DOM, canvas and scrollback survive until it mounts again.
      if (terminal.element && getTerminal(paneId)?.terminal === terminal) {
        getParkingNode().appendChild(terminal.element);
      }

      terminalRef.current = null;
      fitAddonRef.current = null;
      searchAddonRef.current = null;
    };
  }, [paneId, cwd, env, effectiveShell, setPaneSize, setStatus, appendOutput, clearBlocks]);

  const handleFocus = useCallback(() => {
    onFocus?.();
    terminalRef.current?.focus();
  }, [onFocus]);

  const dismissMedia = useCallback((id: string) => {
    setMediaItems((prev) => prev.filter((m) => m.id !== id));
  }, []);

  const handleContextMenuEvent = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setContextMenu({ x: e.clientX, y: e.clientY });
  }, []);

  const handleContextCopy = useCallback(() => {
    const selection = terminalRef.current?.getSelection();
    if (selection) {
      navigator.clipboard.writeText(selection).catch(() => {});
    }
  }, []);

  const handleContextPaste = useCallback(() => {
    navigator.clipboard.readText().then((text) => {
      terminalRef.current?.paste(stripPasteMarkers(text));
    }).catch(() => {});
  }, []);

  const handleContextClear = useCallback(() => {
    terminalRef.current?.clear();
  }, []);

  const handleScrollToBottom = useCallback(() => {
    terminalRef.current?.scrollToBottom();
  }, []);

  const handleFileDragOver = useCallback((e: React.DragEvent) => {
    if (e.dataTransfer.types.includes('application/turbine-filepath') || e.dataTransfer.types.includes('text/plain')) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      setFileDragOver(true);
    }
  }, []);

  const handleFileDragLeave = useCallback(() => {
    setFileDragOver(false);
  }, []);

  const handleFileDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setFileDragOver(false);
    const filePath = e.dataTransfer.getData('application/turbine-filepath');
    if (filePath) {
      // Quote the path if it contains spaces
      const safePath = filePath.includes(' ') ? `"${filePath}"` : filePath;
      const encoder = new TextEncoder();
      invoke('pty_write', {
        paneId,
        data: Array.from(encoder.encode(safePath)),
      }).catch(() => {});
    }
  }, [paneId]);

  return (
    <div className={`terminal-pane${fileDragOver ? ' terminal-pane--file-drag-over' : ''}`} data-pane-id={paneId} onClick={handleFocus} onContextMenu={handleContextMenuEvent} onDragOver={handleFileDragOver} onDragLeave={handleFileDragLeave} onDrop={handleFileDrop}>
      <div className="terminal-pane__container" ref={containerRef} />
      {commandBlocks.length > 0 && !showCommandBlocks && (
        <button
          type="button"
          className="terminal-pane__blocks-toggle"
          onClick={() => setShowCommandBlocks(true)}
        >
          Blocks {commandBlocks.length}
        </button>
      )}
      {showCommandBlocks && commandBlocks.length > 0 && (
        <CommandBlocksPanel
          blocks={commandBlocks}
          onToggleCollapse={toggleCollapse}
          onClose={() => setShowCommandBlocks(false)}
        />
      )}
      {showSearch && searchAddonRef.current && (
        <TerminalSearch
          searchAddon={searchAddonRef.current}
          onClose={() => setShowSearch(false)}
        />
      )}
      <MediaOverlay items={mediaItems} onDismiss={dismissMedia} />
      {showScrollDown && (
        <button
          type="button"
          className="terminal-pane__scroll-down"
          onClick={handleScrollToBottom}
          title="Scroll to bottom"
        >
          ↓
        </button>
      )}
      {contextMenu && (
        <TerminalContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          onClose={() => setContextMenu(null)}
          onCopy={handleContextCopy}
          onPaste={handleContextPaste}
          onClear={handleContextClear}
          onSearch={() => setShowSearch(true)}
          onSplitH={() => onSplitH?.()}
          onSplitV={() => onSplitV?.()}
          onClosePane={() => onClosePane?.()}
          onDetachPane={onDetachPane}
          hasSelection={terminalRef.current?.hasSelection() ?? false}
        />
      )}
      {processExited && (
        <div className="terminal-pane__session-ended" aria-live="polite">
          <span>Process exited (code: {exitCode ?? 'unknown'})</span>
          {onRestart && (
            <button className="terminal-pane__restart-btn" onClick={onRestart}>
              Restart
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export const TerminalPane = memo(TerminalPaneInner);
