use crate::bell::BellScanner;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};

/// Per-pane output buffer capacity. When full, the reader thread blocks until
/// the frontend drains it, which in turn blocks the child process on the
/// kernel PTY buffer — real backpressure with zero data loss.
const OUTPUT_BUFFER_CAP: usize = 4 * 1024 * 1024;

/// Input accepted for a pane whose process has stopped reading.
const INPUT_QUEUE_CAP: usize = 16 * 1024 * 1024;

const EXIT_POLL_INTERVAL: Duration = Duration::from_millis(100);

/// How long to wait for the last output of a process that has ended. A background
/// job it left behind can keep the PTY open for as long as it runs.
const LAST_OUTPUT_TIMEOUT: Duration = Duration::from_millis(500);

/// How long app exit may be held up by processes that ignore SIGHUP.
const KILL_ALL_TIMEOUT: Duration = Duration::from_secs(1);

/// Pull-model output buffer. PTY output is NOT shipped through Tauri events:
/// every event payload is injected as a JSON literal inside an
/// evaluateJavaScript source string, so bulk data forces WebKit to parse and
/// compile megabytes of script per second — that melts the webview under
/// output floods. Instead the reader appends here and emits a tiny constant
/// `pty_data_ready` signal; the frontend pulls bytes via `pty_take_output`,
/// whose IPC response path carries raw bytes without JSON.
pub struct PaneOutput {
    buf: Mutex<Vec<u8>>,
    drained: Condvar,
    closed: AtomicBool,
    /// Lossy buffers drop their oldest bytes instead of blocking the reader.
    /// Used for log-dashboard panes, where only the newest output matters and
    /// the producing child must never be throttled by a slow consumer.
    lossy: bool,
}

impl PaneOutput {
    fn new(lossy: bool) -> Self {
        Self {
            buf: Mutex::new(Vec::new()),
            drained: Condvar::new(),
            closed: AtomicBool::new(false),
            lossy,
        }
    }

    /// Appends bytes. Lossless buffers block while over capacity (PTY
    /// backpressure); lossy buffers drop their oldest bytes instead.
    /// Returns true when the buffer was empty before the append (the caller
    /// should emit a data-ready signal) and false otherwise, or None when the
    /// pane was closed while waiting.
    fn append(&self, data: &[u8]) -> Option<bool> {
        let mut buf = self.buf.lock().ok()?;
        if self.lossy {
            if self.closed.load(Ordering::Relaxed) {
                return None;
            }
            let was_empty = buf.is_empty();
            buf.extend_from_slice(data);
            if buf.len() > OUTPUT_BUFFER_CAP {
                // Trim to half capacity so the O(len) front-drain amortizes to
                // ~one memmove per 2MB ingested instead of one per append.
                let excess = buf.len() - OUTPUT_BUFFER_CAP / 2;
                buf.drain(..excess);
            }
            return Some(was_empty);
        }
        while buf.len() >= OUTPUT_BUFFER_CAP {
            if self.closed.load(Ordering::Relaxed) {
                return None;
            }
            buf = self.drained.wait(buf).ok()?;
        }
        if self.closed.load(Ordering::Relaxed) {
            return None;
        }
        let was_empty = buf.is_empty();
        buf.extend_from_slice(data);
        Some(was_empty)
    }

    fn take(&self) -> Vec<u8> {
        let mut buf = match self.buf.lock() {
            Ok(b) => b,
            Err(_) => return Vec::new(),
        };
        let data = std::mem::take(&mut *buf);
        self.drained.notify_all();
        data
    }

    fn close(&self) {
        // Holding the buffer lock keeps this from landing between the reader's
        // `closed` check and its wait, which would leave it asleep forever.
        let _buf = self.buf.lock();
        self.closed.store(true, Ordering::Relaxed);
        self.drained.notify_all();
    }

    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Relaxed)
    }
}

/// Keystrokes and pastes on their way to a pane. Writing to a PTY blocks once the
/// process stops reading, so it happens on a thread of its own: a stuck pane must
/// not hold the entries lock or the main thread that every other pane needs.
struct PaneInput {
    queue: mpsc::Sender<Vec<u8>>,
    queued_bytes: Arc<AtomicUsize>,
}

impl PaneInput {
    fn start(mut writer: Box<dyn Write + Send>) -> Self {
        let (queue, pending) = mpsc::channel::<Vec<u8>>();
        let queued_bytes = Arc::new(AtomicUsize::new(0));
        let queued = Arc::clone(&queued_bytes);
        std::thread::spawn(move || {
            for data in pending {
                let written = writer.write_all(&data).and_then(|()| writer.flush());
                queued.fetch_sub(data.len(), Ordering::Relaxed);
                if written.is_err() {
                    break;
                }
            }
        });
        Self {
            queue,
            queued_bytes,
        }
    }

    fn send(&self, data: Vec<u8>) -> Result<(), String> {
        let len = data.len();
        if self.queued_bytes.load(Ordering::Relaxed) + len > INPUT_QUEUE_CAP {
            return Err("The process in this pane is not reading its input".into());
        }
        self.queued_bytes.fetch_add(len, Ordering::Relaxed);
        self.queue
            .send(data)
            .map_err(|_| "The process in this pane has closed its input".into())
    }
}

type SharedChild = Arc<Mutex<Box<dyn Child + Send + Sync>>>;

/// A running (or finished but not yet closed) process and its PTY.
pub struct PtyEntry {
    input: PaneInput,
    master: Box<dyn MasterPty + Send>,
    child: SharedChild,
    output: Arc<PaneOutput>,
}

impl PtyEntry {
    /// Ends the process. Blocks while it gets a chance to react to SIGHUP.
    fn terminate(self) {
        let Self {
            input,
            master,
            child,
            output,
        } = self;
        output.close();
        let Ok(mut child) = child.lock() else { return };
        // A reaped process has given up its pid, which may be someone else's now.
        if matches!(child.try_wait(), Ok(Some(_))) {
            return;
        }
        let killed = child.kill().is_ok();
        // Dropping the writer sends a newline, which would run whatever is typed at a
        // live prompt, so it has to come after the kill. It has to come before the
        // wait because an exiting process can block until its PTY is gone.
        drop(input);
        drop(master);
        if killed {
            let _ = child.wait();
        }
    }
}

/// Managed state: a map from pane_id to its PtyEntry.
pub struct PtyManager {
    pub entries: Mutex<HashMap<String, PtyEntry>>,
}

impl Default for PtyManager {
    fn default() -> Self {
        Self::new()
    }
}

impl PtyManager {
    pub fn new() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
        }
    }

    /// Close a pane's PTY and end its process. Does nothing if the pane has none.
    pub fn kill_by_pane_id(&self, pane_id: &str) -> Result<(), String> {
        let entry = self
            .entries
            .lock()
            .map_err(|e| e.to_string())?
            .remove(pane_id);
        if let Some(entry) = entry {
            std::thread::spawn(move || entry.terminate());
        }
        Ok(())
    }

    /// Kill all active PTY processes. Called on app exit to prevent orphaned shells.
    pub fn kill_all(&self) {
        let entries: Vec<PtyEntry> = match self.entries.lock() {
            Ok(mut entries) => entries.drain().map(|(_, entry)| entry).collect(),
            Err(_) => return,
        };
        let count = entries.len();
        let (done, finished) = mpsc::channel();
        for entry in entries {
            let done = done.clone();
            std::thread::spawn(move || {
                entry.terminate();
                let _ = done.send(());
            });
        }
        let deadline = Instant::now() + KILL_ALL_TIMEOUT;
        for _ in 0..count {
            let left = deadline.saturating_duration_since(Instant::now());
            if finished.recv_timeout(left).is_err() {
                break;
            }
        }
    }

    /// Queue input for a pane's process.
    pub fn write(&self, pane_id: &str, data: Vec<u8>) -> Result<(), String> {
        let entries = self.entries.lock().map_err(|e| e.to_string())?;
        entries
            .get(pane_id)
            .ok_or_else(|| format!("No PTY found for pane '{pane_id}'"))?
            .input
            .send(data)
    }

    /// Drain a pane's pending output. Empty when there is none, or no such pane.
    pub fn take_output(&self, pane_id: &str) -> Result<Vec<u8>, String> {
        let output = {
            let entries = self.entries.lock().map_err(|e| e.to_string())?;
            entries.get(pane_id).map(|e| Arc::clone(&e.output))
        };
        Ok(output.map(|o| o.take()).unwrap_or_default())
    }
}

/// What a pane's reader thread reports.
#[derive(Debug, Clone, PartialEq)]
pub enum PtyEvent {
    /// The output buffer went from empty to non-empty.
    DataReady,
    /// The process rang the bell.
    Attention,
    /// The process ended on its own. Not reported for panes that were closed.
    Exit { exit_code: Option<i32> },
}

#[derive(Clone, Serialize)]
struct PtyDataReadyPayload {
    pane_id: String,
}

#[derive(Clone, Serialize)]
pub struct PtyExitPayload {
    pub pane_id: String,
    pub exit_code: Option<i32>,
}

#[derive(Clone, Serialize)]
struct PtyAttentionPayload {
    pane_id: String,
}

/// Waits for the process to end and reports it. Not tied to the PTY's EOF, which
/// comes before the exit status is available, late when a background job still holds
/// the terminal, and on Windows not at all.
fn report_exit(
    child: &SharedChild,
    output: &PaneOutput,
    reader_done: &mpsc::Receiver<()>,
    emit: impl Fn(PtyEvent),
) {
    let exit_code = loop {
        if output.is_closed() {
            return;
        }
        match child.lock().map(|mut child| child.try_wait()) {
            Ok(Ok(Some(status))) => break Some(status.exit_code() as i32),
            Ok(Ok(None)) => std::thread::sleep(EXIT_POLL_INTERVAL),
            _ => break None,
        }
    };
    let _ = reader_done.recv_timeout(LAST_OUTPUT_TIMEOUT);
    if !output.is_closed() {
        emit(PtyEvent::Exit { exit_code });
    }
}

/// Reader thread body: appends to the pane's pull buffer and signals readiness.
/// The empty→non-empty transition is the only data signal, so the signal rate can
/// never exceed the frontend's drain rate — floods self-pace with no timers.
fn pump_output(mut reader: Box<dyn Read + Send>, output: &PaneOutput, emit: impl Fn(PtyEvent)) {
    const BELL_THROTTLE: Duration = Duration::from_secs(3);
    let mut buf = [0u8; 65536];
    let mut bell = BellScanner::default();
    let mut last_bell: Option<Instant> = None;
    loop {
        let chunk = match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => &buf[..n],
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        let throttled = last_bell
            .map(|t| t.elapsed() < BELL_THROTTLE)
            .unwrap_or(false);
        if bell.rang_in(chunk) && !throttled {
            last_bell = Some(Instant::now());
            emit(PtyEvent::Attention);
        }
        match output.append(chunk) {
            Some(true) => emit(PtyEvent::DataReady),
            Some(false) => {}
            // The pane was closed. Keep emptying the terminal, because a killed process
            // cannot finish while its last output is still waiting to be read.
            None => {}
        }
    }
}

/// UTF-8 locale for shells started by an app that Finder launched, which inherits
/// none: without it, CLI tools print and accept non-ASCII text as garbage.
fn fallback_locale(var: impl Fn(&str) -> Option<String>) -> Option<&'static str> {
    let is_set = |name| var(name).is_some_and(|value| !value.is_empty());
    let has_locale = ["LC_ALL", "LC_CTYPE", "LANG"].into_iter().any(is_set);
    if has_locale || cfg!(windows) {
        None
    } else if cfg!(target_os = "macos") {
        Some("en_US.UTF-8")
    } else {
        Some("C.UTF-8")
    }
}

/// PATH for shells, with the common install locations in front of `inherited`.
///
/// Finder and launchd start apps with only /usr/bin:/bin:/usr/sbin:/sbin, so tools
/// from Homebrew, cargo, go and the like would be missing. The user's profile extends
/// this further, but the shell and its plugins need a usable base first.
#[cfg(unix)]
fn search_path(inherited: &str) -> String {
    let home = dirs::home_dir().unwrap_or_else(|| "/".into());
    let in_home = |dir: &str| home.join(dir).to_string_lossy().into_owned();
    let mut dirs = vec![
        "/opt/homebrew/bin".to_string(),
        "/opt/homebrew/sbin".to_string(),
        "/usr/local/bin".to_string(),
        "/usr/local/sbin".to_string(),
        in_home(".local/bin"),
        in_home(".cargo/bin"),
        in_home("go/bin"),
        "/usr/local/go/bin".to_string(),
        in_home(".volta/bin"),
        in_home(".pyenv/shims"),
        in_home(".pyenv/bin"),
        "/usr/bin".to_string(),
        "/bin".to_string(),
        "/usr/sbin".to_string(),
        "/sbin".to_string(),
    ];
    for dir in inherited.split(':').filter(|dir| !dir.is_empty()) {
        if !dirs.iter().any(|known| known == dir) {
            dirs.push(dir.to_string());
        }
    }
    dirs.join(":")
}

/// How to start a pane's process.
#[derive(Default)]
pub struct SpawnRequest {
    pub pane_id: String,
    pub cwd: Option<String>,
    pub env: HashMap<String, String>,
    pub shell: Option<String>,
    /// Run this in the login shell and exit with its status, instead of a prompt.
    pub command: Option<String>,
    pub cols: Option<u16>,
    pub rows: Option<u16>,
}

/// Start a pane's process and the threads that feed it. Returns false when the pane
/// already has one, so a remounted component keeps its session.
pub fn spawn_pty(
    request: SpawnRequest,
    pty_mgr: &PtyManager,
    emit: impl Fn(PtyEvent) + Clone + Send + 'static,
) -> Result<bool, String> {
    let SpawnRequest {
        pane_id,
        cwd,
        env,
        shell,
        command,
        cols,
        rows,
    } = request;

    {
        let entries = pty_mgr.entries.lock().map_err(|e| e.to_string())?;
        if entries.contains_key(&pane_id) {
            return Ok(false);
        }
    }

    let pty_system = native_pty_system();
    let cols = cols.unwrap_or(80).max(2);
    let rows = rows.unwrap_or(24).max(2);

    let pair = pty_system
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("Failed to open PTY: {e}"))?;

    // Determine shell path: prefer explicit > $SHELL env > platform default
    let shell_path = shell.unwrap_or_else(|| {
        std::env::var("SHELL").unwrap_or_else(|_| {
            if cfg!(target_os = "macos") {
                "/bin/zsh".to_string()
            } else if cfg!(target_os = "windows") {
                std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".to_string())
            } else {
                "/bin/bash".to_string()
            }
        })
    });

    let mut cmd = CommandBuilder::new(&shell_path);

    // Login (-l) and interactive (-i) make the shell read the user's profile files.
    // An app launched from Finder doesn't inherit their environment, so without
    // them tools that .zprofile or .zshrc put on PATH are missing.
    if cfg!(unix) {
        cmd.arg("-l");
    }
    if let Some(command) = &command {
        if cfg!(unix) {
            cmd.args(["-i", "-c", command]);
            // Kiro and Amazon Q hook into interactive shells and replace them with a
            // wrapper that always exits with 0. This tells the hook to stay out.
            cmd.env("PROCESS_LAUNCHED_BY_Q", "1");
        } else {
            cmd.args(["/C", command]);
        }
    }

    // Use provided cwd, falling back to the user's home directory.
    // When launched from Finder, the process cwd is "/" which is not useful.
    let effective_cwd = match &cwd {
        Some(dir) if dir != "." && !dir.is_empty() => dir.clone(),
        _ => dirs::home_dir()
            .unwrap_or_else(|| std::path::PathBuf::from("/"))
            .to_string_lossy()
            .into_owned(),
    };
    cmd.cwd(&effective_cwd);

    // Ensure TERM is always set. When the app is launched from Finder / launchd
    // (production builds), the parent environment has no TERM variable. Without
    // TERM, the shell cannot properly configure the PTY (e.g. zsh doesn't
    // disable raw echo when entering zle), causing every character to appear
    // twice: once from PTY echo and once from the shell's line-editor rendering.
    cmd.env("TERM", "xterm-256color");
    // Set COLORTERM so programs can detect true-color support
    cmd.env("COLORTERM", "truecolor");
    if let Some(locale) = fallback_locale(|name| std::env::var(name).ok()) {
        cmd.env("LANG", locale);
    }

    #[cfg(unix)]
    cmd.env(
        "PATH",
        search_path(&std::env::var("PATH").unwrap_or_default()),
    );

    for (key, value) in &env {
        cmd.env(key, value);
    }

    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("Failed to spawn shell '{}': {}", shell_path, e))?;

    // Clone reader for the streaming thread
    let reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("Failed to clone PTY reader: {e}"))?;

    // Take writer for pty_write
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| format!("Failed to take PTY writer: {e}"))?;

    // Log-dashboard panes only display the newest output, so their buffers drop
    // oldest bytes rather than throttling the child via backpressure.
    let output = Arc::new(PaneOutput::new(pane_id.starts_with("log_")));

    let child: SharedChild = Arc::new(Mutex::new(child));

    // Store entry in managed state
    {
        let mut entries = pty_mgr.entries.lock().map_err(|e| e.to_string())?;
        entries.insert(
            pane_id.clone(),
            PtyEntry {
                input: PaneInput::start(writer),
                master: pair.master,
                child: Arc::clone(&child),
                output: Arc::clone(&output),
            },
        );
    }

    let (reader_finished, reader_done) = mpsc::channel();
    let reader_output = Arc::clone(&output);
    let reader_emit = emit.clone();
    std::thread::spawn(move || {
        pump_output(reader, &reader_output, reader_emit);
        let _ = reader_finished.send(());
    });
    std::thread::spawn(move || report_exit(&child, &output, &reader_done, emit));

    Ok(true)
}

/// Forward a pane's events to the main window.
fn emit_to_frontend(app: AppHandle, pane_id: String) -> impl Fn(PtyEvent) + Clone + Send + 'static {
    move |event| {
        let pane_id = pane_id.clone();
        let _ = match event {
            PtyEvent::DataReady => {
                app.emit_to("main", "pty_data_ready", PtyDataReadyPayload { pane_id })
            }
            PtyEvent::Attention => {
                app.emit_to("main", "pty_attention", PtyAttentionPayload { pane_id })
            }
            PtyEvent::Exit { exit_code } => {
                app.emit_to("main", "pty_exit", PtyExitPayload { pane_id, exit_code })
            }
        };
    }
}

/// Drain and return the pending output bytes for a pane. The raw-byte IPC
/// response path avoids JSON entirely — see `PaneOutput` for why.
#[tauri::command]
pub fn pty_take_output(
    pane_id: String,
    pty_state: State<'_, PtyManager>,
) -> Result<tauri::ipc::Response, String> {
    pty_state
        .take_output(&pane_id)
        .map(tauri::ipc::Response::new)
}

/// Spawn a new PTY process for the given pane.
///
/// - Uses the user's default shell if `shell` is None.
/// - On macOS defaults to /bin/zsh, on Linux /bin/bash.
/// - With `command`, runs it in that shell and exits with its status.
/// - If a PTY already exists for this pane_id, returns Ok immediately (no-op).
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn pty_spawn(
    pane_id: String,
    cwd: Option<String>,
    env: Option<HashMap<String, String>>,
    shell: Option<String>,
    command: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
    pty_state: State<'_, PtyManager>,
    app_handle: AppHandle,
) -> Result<bool, String> {
    let emit = emit_to_frontend(app_handle, pane_id.clone());
    let request = SpawnRequest {
        pane_id,
        cwd,
        env: env.unwrap_or_default(),
        shell,
        command,
        cols,
        rows,
    };
    spawn_pty(request, &pty_state, emit)
}

/// Write input data to a PTY's master writer.
#[tauri::command]
pub fn pty_write(
    pane_id: String,
    data: Vec<u8>,
    pty_state: State<'_, PtyManager>,
) -> Result<(), String> {
    pty_state.write(&pane_id, data)
}

/// Resize the PTY to the given cols/rows.
#[tauri::command]
pub fn pty_resize(
    pane_id: String,
    cols: u16,
    rows: u16,
    pty_state: State<'_, PtyManager>,
) -> Result<(), String> {
    let entries = pty_state.entries.lock().map_err(|e| e.to_string())?;
    let entry = entries
        .get(&pane_id)
        .ok_or_else(|| format!("No PTY found for pane '{pane_id}'"))?;
    entry
        .master
        .resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("Failed to resize PTY: {e}"))?;
    Ok(())
}

/// Close the pane's PTY and end its process.
#[tauri::command]
pub fn pty_kill(pane_id: String, pty_state: State<'_, PtyManager>) -> Result<(), String> {
    pty_state.kill_by_pane_id(&pane_id)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::path::Path;
    use std::sync::mpsc::Receiver;

    const SOON: Duration = Duration::from_secs(5);

    fn run(manager: &PtyManager, pane_id: &str, command: &str) -> Receiver<PtyEvent> {
        run_at_home(Path::new("/var/empty"), manager, pane_id, command)
    }

    /// The home folder decides which profile files the shell reads.
    fn run_at_home(
        home: &Path,
        manager: &PtyManager,
        pane_id: &str,
        command: &str,
    ) -> Receiver<PtyEvent> {
        let (tx, events) = mpsc::channel();
        let request = SpawnRequest {
            pane_id: pane_id.into(),
            shell: Some("/bin/sh".into()),
            command: Some(command.into()),
            env: HashMap::from([("HOME".into(), home.to_string_lossy().into_owned())]),
            ..Default::default()
        };
        let spawned = spawn_pty(request, manager, move |event| {
            let _ = tx.send(event);
        });
        assert_eq!(spawned, Ok(true));
        events
    }

    fn wait_for_exit(events: &Receiver<PtyEvent>) -> Option<PtyEvent> {
        let deadline = Instant::now() + SOON;
        while let Ok(event) =
            events.recv_timeout(deadline.saturating_duration_since(Instant::now()))
        {
            if matches!(event, PtyEvent::Exit { .. }) {
                return Some(event);
            }
        }
        None
    }

    fn eventually(mut check: impl FnMut() -> bool) -> bool {
        let deadline = Instant::now() + SOON;
        while Instant::now() < deadline {
            if check() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        false
    }

    fn read_until(manager: &PtyManager, pane_id: &str, needle: &str) -> String {
        let mut text = String::new();
        eventually(|| {
            text.push_str(&String::from_utf8_lossy(
                &manager.take_output(pane_id).unwrap(),
            ));
            text.contains(needle)
        });
        text
    }

    #[test]
    fn a_process_that_ignores_its_input_does_not_block_other_panes() {
        let manager = Arc::new(PtyManager::new());
        let _stuck = run(&manager, "stuck", "sleep 30");
        let _echo = run(&manager, "echo", "cat");

        let (tx, done) = mpsc::channel();
        let paste = "a pasted line\n".repeat(20_000).into_bytes();
        let writer = Arc::clone(&manager);
        std::thread::spawn(move || {
            writer.write("stuck", paste).unwrap();
            writer.write("echo", b"still alive\n".to_vec()).unwrap();
            let _ = tx.send(());
        });

        assert!(done.recv_timeout(SOON).is_ok(), "pty write blocked");
        assert!(read_until(&manager, "echo", "still alive").contains("still alive"));
        manager.kill_all();
    }

    #[test]
    fn input_for_a_stuck_process_is_bounded() {
        let manager = PtyManager::new();
        let _events = run(&manager, "stuck", "sleep 30");
        let chunk = vec![b'\n'; INPUT_QUEUE_CAP / 2];
        assert!(manager.write("stuck", chunk.clone()).is_ok());
        assert!(manager.write("stuck", chunk.clone()).is_ok());
        assert!(manager.write("stuck", chunk).is_err());
        manager.kill_all();
    }

    #[test]
    fn large_input_reaches_the_process_complete_and_in_order() {
        let manager = PtyManager::new();
        let _events = run(
            &manager,
            "p",
            "stty -echo; echo ready; head -n 3000 | cksum",
        );
        read_until(&manager, "p", "ready");
        let lines: Vec<String> = (0..3000).map(|i| format!("line {i}\n")).collect();
        for line in &lines {
            manager.write("p", line.clone().into_bytes()).unwrap();
        }
        let expected_len = lines.concat().len().to_string();
        let output = read_until(&manager, "p", &expected_len);
        assert!(output.contains(&expected_len), "got: {output}");
    }

    #[test]
    fn reports_the_real_exit_code() {
        let manager = PtyManager::new();
        for code in [0, 1, 42] {
            let events = run(&manager, &format!("p{code}"), &format!("exit {code}"));
            let expected = PtyEvent::Exit {
                exit_code: Some(code),
            };
            assert_eq!(wait_for_exit(&events), Some(expected));
        }
    }

    #[test]
    fn a_shell_wrapper_in_the_profile_does_not_hide_the_exit_code() {
        let home = tempfile::tempdir().unwrap();
        // What the Kiro and Amazon Q hooks do in an interactive shell.
        std::fs::write(
            home.path().join(".profile"),
            "[ -z \"$PROCESS_LAUNCHED_BY_Q\" ] && exec true\n",
        )
        .unwrap();
        let manager = PtyManager::new();
        let events = run_at_home(home.path(), &manager, "p", "exit 7");
        assert_eq!(
            wait_for_exit(&events),
            Some(PtyEvent::Exit { exit_code: Some(7) })
        );
    }

    #[test]
    fn output_printed_just_before_exit_can_still_be_read() {
        let manager = PtyManager::new();
        let events = run(&manager, "p", "echo last words");
        wait_for_exit(&events).expect("exit event");
        assert!(manager
            .take_output("p")
            .unwrap()
            .ends_with(b"last words\r\n"));
    }

    #[test]
    fn exit_is_reported_while_a_background_job_holds_the_terminal() {
        let manager = PtyManager::new();
        let events = run(&manager, "p", "(trap '' HUP; sleep 30) & exit 3");
        assert_eq!(
            wait_for_exit(&events),
            Some(PtyEvent::Exit { exit_code: Some(3) })
        );
    }

    /// macOS closes the terminal along with the shell, so the test above can only
    /// catch a wait for its end on Linux.
    #[test]
    fn exit_does_not_wait_for_the_terminal_to_close() {
        let process = std::process::Command::new("false").spawn().unwrap();
        let child: SharedChild = Arc::new(Mutex::new(Box::new(process)));
        let (_still_open, reader_done) = mpsc::channel();
        let (tx, events) = mpsc::channel();
        std::thread::spawn(move || {
            report_exit(&child, &PaneOutput::new(false), &reader_done, |event| {
                let _ = tx.send(event);
            })
        });
        assert_eq!(
            wait_for_exit(&events),
            Some(PtyEvent::Exit { exit_code: Some(1) })
        );
    }

    #[test]
    fn search_path_keeps_inherited_folders_once() {
        let path = search_path("/bin:/opt/mine:/usr/bin");
        let dirs: Vec<&str> = path.split(':').collect();
        assert_eq!(dirs.last(), Some(&"/opt/mine"));
        assert_eq!(dirs.iter().filter(|dir| **dir == "/bin").count(), 1);
    }

    #[test]
    fn closing_a_pane_does_not_report_an_exit() {
        let manager = PtyManager::new();
        let events = run(&manager, "p", "sleep 30");
        manager.kill_by_pane_id("p").unwrap();
        assert_eq!(wait_for_exit(&events), None);
    }

    #[test]
    fn closing_a_pane_with_a_full_output_buffer_ends_process_and_reader() {
        let manager = PtyManager::new();
        let events = run(&manager, "p", "yes");
        let output = Arc::clone(&manager.entries.lock().unwrap()["p"].output);
        assert!(eventually(
            || output.buf.lock().unwrap().len() >= OUTPUT_BUFFER_CAP
        ));

        manager.kill_by_pane_id("p").unwrap();

        // The pane's threads own the event sender, so a hang-up means they returned.
        assert!(eventually(|| matches!(
            events.try_recv(),
            Err(mpsc::TryRecvError::Disconnected)
        )));
        assert!(eventually(|| Arc::strong_count(&output) == 1));
    }

    #[test]
    fn closing_a_flooding_pane_with_unread_input_leaves_no_process_behind() {
        let manager = PtyManager::new();
        let _events = run(&manager, "p", "yes");
        // Whole lines, because macOS drops the excess of an unfinished one.
        manager.write("p", b"unread\n".repeat(800)).unwrap();
        let (output, child) = {
            let entries = manager.entries.lock().unwrap();
            (
                Arc::clone(&entries["p"].output),
                Arc::clone(&entries["p"].child),
            )
        };
        assert!(eventually(
            || output.buf.lock().unwrap().len() >= OUTPUT_BUFFER_CAP
        ));

        manager.kill_by_pane_id("p").unwrap();

        assert!(eventually(|| child
            .try_lock()
            .is_ok_and(|mut child| matches!(child.try_wait(), Ok(Some(_))))));
        assert!(eventually(|| Arc::strong_count(&output) == 1));
    }

    #[test]
    fn close_never_misses_a_reader_that_is_about_to_wait() {
        for _ in 0..500 {
            let output = Arc::new(PaneOutput::new(false));
            output.buf.lock().unwrap().resize(OUTPUT_BUFFER_CAP, 0);
            let (tx, returned) = mpsc::channel();
            let reader = Arc::clone(&output);
            std::thread::spawn(move || {
                let _ = tx.send(reader.append(b"x"));
            });
            output.close();
            assert_eq!(returned.recv_timeout(SOON), Ok(None));
        }
    }

    #[test]
    fn closing_a_finished_pane_is_not_an_error() {
        let manager = PtyManager::new();
        let events = run(&manager, "p", "true");
        wait_for_exit(&events).expect("exit event");
        assert_eq!(manager.kill_by_pane_id("p"), Ok(()));
        assert_eq!(manager.kill_by_pane_id("p"), Ok(()));
    }

    #[test]
    fn kill_all_ends_processes_that_ignore_hangup() {
        let manager = PtyManager::new();
        let _events = run(
            &manager,
            "p",
            "trap '' HUP; echo pid=$$.; while :; do sleep 0.1; done",
        );
        let output = read_until(&manager, "p", ".");
        let pid = output
            .trim()
            .trim_start_matches("pid=")
            .trim_end_matches('.')
            .to_string();

        manager.kill_all();

        let alive = || {
            std::process::Command::new("/bin/kill")
                .args(["-0", &pid])
                .stderr(std::process::Stdio::null())
                .status()
                .unwrap()
                .success()
        };
        assert!(eventually(|| !alive()), "pid {pid} survived");
    }

    #[test]
    fn a_remounted_pane_keeps_its_process() {
        let manager = PtyManager::new();
        let _events = run(&manager, "p", "sleep 30");
        let again = SpawnRequest {
            pane_id: "p".into(),
            ..Default::default()
        };
        assert_eq!(spawn_pty(again, &manager, |_| {}), Ok(false));
        manager.kill_all();
    }

    #[test]
    fn log_panes_keep_the_newest_output_instead_of_blocking() {
        let output = PaneOutput::new(true);
        output.append(&vec![b'a'; OUTPUT_BUFFER_CAP]);
        output.append(b"newest");
        let kept = output.take();
        assert!(kept.len() <= OUTPUT_BUFFER_CAP);
        assert!(kept.ends_with(b"newest"));
    }

    #[test]
    fn locale_fallback_only_fills_a_gap() {
        assert_eq!(
            fallback_locale(|n| (n == "LC_CTYPE").then(|| "de_DE.UTF-8".into())),
            None
        );
        let expected = Some(if cfg!(target_os = "macos") {
            "en_US.UTF-8"
        } else {
            "C.UTF-8"
        });
        assert_eq!(fallback_locale(|_| None), expected);
        assert_eq!(fallback_locale(|_| Some(String::new())), expected);
    }
}
