# Turbine — Feature Status Audit

Comparison of the 12 original requirements against the current implementation.

## Requirements Status

### Requirement 1: Application Shell and Cross-Platform Support
**Status: ✅ Implemented**

- Tauri v2 app with Rust backend and React 19 frontend
- Builds on macOS, Windows, and Linux. Windows is the least tested platform
- Main window with TabBar and workspace restoration on startup
- Standard window management (minimize, maximize, restore, close) via Tauri defaults

### Requirement 2: Workspace Management
**Status: ✅ Implemented**

- Create, rename, duplicate, delete workspaces (`workspaceStore.ts`)
- TabBar with drag-and-drop reordering. The workspace color shows in the status bar and on Home
- Workspace switching restores layout and pane contents
- Opening a folder starts with one terminal pane
- Keyboard shortcuts: Ctrl+Tab/Ctrl+Shift+Tab for next/prev, Ctrl+1-9 for direct access

### Requirement 3: Workspace Persistence
**Status: ✅ Implemented**

- SQLite persistence via `rusqlite` (workspaces, panes, settings, keybindings, themes tables)
- Auto-save on change (250ms, or 2s while resizing) plus periodic 30s safety-net save
- Stores workspace name, tab color, pane layout, pane types, working directories, startup commands. Env vars are stored but have no UI yet
- Pane label, title, and taskId are persisted
- An unusable database is renamed to `turbine.db.broken-<n>` and replaced. This is logged, not shown in the app

### Requirement 4: Multi-Pane Layout
**Status: ⚠️ Partially Implemented**

- Binary tree layout engine (`layoutEngine.ts`) with templates for 1 pane and even counts up to 16
- Resize via drag handles between panes
- Drag-and-drop pane rearrangement
- Ctrl+D splits in the direction the mouse position suggests, Ctrl+Shift+D always splits vertically
- Pane close redistributes space to siblings
- ⚠️ No minimum pane size. Splits are only limited to 1-99%

### Requirement 5: Terminal Emulation
**Status: ✅ Implemented**

- xterm.js with WebGL addon for hardware-accelerated rendering (DOM renderer on macOS 26.5+)
- `portable-pty` in Rust for native shell processes
- Full VT100/VT220/xterm escape sequence support via xterm.js
- Configurable scrollback (default 10,000 lines)
- Ctrl+F search within terminal panes (SearchAddon)
- Text selection, copy/paste support
- Commands from shells with OSC 133 integration are listed in a side panel

### Requirement 6: Rich Media Rendering in Terminal
**Status: ⚠️ Partially Implemented**

- ✅ Sixel graphics protocol support via `@xterm/addon-image`
- ✅ iTerm Image Protocol (IIP) support
- ⚠️ Kitty graphics protocol: not directly supported (xterm-addon-image supports Sixel + IIP, not Kitty)
- ✅ Inline PNG, JPEG, and GIF. WebP only opens in the media viewer
- ⚠️ Video URLs in terminal output are detected and offered as a link, not played in place
- ✅ Unsupported format placeholder (via `MediaViewer` component)

### Requirement 7: Broadcast Input Mode
**Status: ✅ Implemented**

- `useBroadcast` hook replicates keystrokes to the ticked terminal panes of the active workspace
- TabBar shows "BROADCAST" indicator when active
- Toggle via Ctrl+Shift+B
- Targets are picked in the Broadcast Targets panel

### Requirement 8: Built-in Code Viewer
**Status: ✅ Implemented**

- CodeMirror 6 with syntax highlighting for 15 languages
- Language detection from file extension (`languageDetect.ts`)
- Line numbers
- Ctrl+F search within files
- Incremental loading for large files (512KB chunks)
- Basic editing (insert, delete, modify)
- Dirty indicator on the file tab
- External file changes reload the file unless it has unsaved edits

### Requirement 9: Agent Auto-Launch
**Status: ✅ Implemented**

- Per-pane startup command configuration via PaneToolbar
- Auto-launch when the pane's shell starts and `autoLaunch` is true
- Sequential launch with configurable delay (default 500ms)
- Error display in affected pane terminal on failure
- Per-pane enable/disable toggle

### Requirement 10: Theming and Appearance
**Status: ✅ Implemented**

- 11 built-in dark themes (Subnautica default)
- Theme applies to all UI: TabBar, pane borders, terminal ANSI colors. The code editor itself always uses One Dark
- Custom theme JSON loading support
- Theme preference persisted to SQLite and restored on startup

### Requirement 11: Keyboard Shortcuts and Navigation
**Status: ✅ Implemented**

- Ctrl+T: new workspace (opens folder picker)
- Ctrl+W: close focused pane
- Ctrl+Shift+P: command palette
- Ctrl+Arrow keys: directional pane navigation
- Customizable keybindings via Settings panel
- Keybindings persisted to SQLite

### Requirement 12: Auto-Updates
**Status: ⚠️ Partially Implemented**

- ✅ `tauri-plugin-updater` integrated
- ✅ `check_for_updates` / `install_update` Rust commands
- ✅ `UpdateNotification` component with update/dismiss/retry UI
- ✅ User can disable auto-update checks in settings
- ✅ Updater signing pubkey is configured in `src-tauri/tauri.conf.json`
- ⚠️ Releases up to v0.1.6 did not include update files, so those versions have to be updated by hand once
- Release builds need the `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` GitHub secrets

## Bonus Features (Beyond Original Spec)

These features were added beyond the 12 original requirements:

| Feature | Description |
|---------|-------------|
| **Home Screen** | Welcome screen with quick actions, workspace list, and folder opener |
| **Task Board** | Kanban board (custom columns can be added) scoped per project, with drag-and-drop task management |
| **Swarm Panel** | Multi-agent orchestration: agent presets, workflow steps, run history, mailbox messages |
| **Diff Viewer** | Uncommitted changes, including staged and new files |
| **File Browser** | Side panel with tree view, git status indicators, file icons, and search |
| **Agent Presets** | Configurable CLI templates for Claude Code, Gemini CLI, Codex, and custom agents |
| **Activity Bar** | VS Code-style sidebar with file browser, task board, and swarm panel toggles |
| **Notification Center** | Toasts when a background process fails, and a native alert when an agent rings the bell |
| **Log Dashboard** | Streams several log sources into one filterable list |
| **Cross-Pane Search** | Ctrl+Shift+F to search terminal scrollback, optionally across all panes |
| **Custom Pane Titles** | Double-click to rename any pane; titles now persisted across restarts |
| **Pane Detach** | Detach a pane into its own new workspace tab |
| **Context Menus** | Right-click menus for workspaces and terminal panes |
| **Starter Presets** | "Code + Console" and "Web Dev" workspace layout presets |
| **Auto-Save** | Periodic workspace persistence to prevent data loss on crash |
