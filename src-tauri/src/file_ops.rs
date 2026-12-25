use crate::types::{FileContent, FileTreeEntry, GitDiff};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::{self, ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, State};

/// Most entries one listing returns. `FileBrowser.tsx` shows a note at the same number.
const MAX_LISTED_ENTRIES: usize = 20_000;
const MAX_PREVIEW_BYTES: u64 = 100 * 1024 * 1024;
const MAX_DIFF_BYTES: usize = 2 * 1024 * 1024;
const MAX_UNTRACKED_FILES: usize = 500;
const MAX_UNTRACKED_FILE_BYTES: u64 = 256 * 1024;

/// Validate and canonicalize a file path to prevent path traversal attacks.
/// Rejects paths containing `..` components after canonicalization and ensures
/// the path doesn't escape expected boundaries.
fn validate_path(path: &str) -> Result<PathBuf, String> {
    let p = PathBuf::from(path);
    // Reject obviously malicious patterns before touching the filesystem
    for component in p.components() {
        if let std::path::Component::ParentDir = component {
            return Err("Path traversal (.. components) is not allowed".into());
        }
    }
    // Canonicalize to resolve symlinks
    p.canonicalize()
        .map_err(|e| format!("Invalid path '{}': {e}", path))
}

struct WatchedFile {
    /// The path the watcher reports, with symlinks resolved.
    real_path: PathBuf,
    viewers: usize,
}

/// Counts the viewers of each file and the watched files of each folder.
#[derive(Default)]
struct WatchCounts {
    files: HashMap<String, WatchedFile>,
    folders: HashMap<PathBuf, usize>,
}

impl WatchCounts {
    /// Register one viewer. Returns the folder to start watching when it is the first file there.
    fn add(&mut self, path: &str) -> Result<Option<PathBuf>, String> {
        if let Some(file) = self.files.get_mut(path) {
            file.viewers += 1;
            return Ok(None);
        }

        let real_path = resolve_through_links(Path::new(path))
            .ok_or_else(|| format!("Failed to watch file: '{path}' does not exist"))?;
        let folder = real_path
            .parent()
            .ok_or_else(|| format!("Failed to watch file: '{path}' has no folder"))?
            .to_path_buf();

        self.files.insert(
            path.to_string(),
            WatchedFile {
                real_path,
                viewers: 1,
            },
        );
        let files_in_folder = self.folders.entry(folder.clone()).or_insert(0);
        *files_in_folder += 1;
        Ok((*files_in_folder == 1).then_some(folder))
    }

    /// Drop one viewer. Returns the folder to stop watching when no file there is left.
    fn remove(&mut self, path: &str) -> Option<PathBuf> {
        let file = self.files.get_mut(path)?;
        file.viewers -= 1;
        if file.viewers > 0 {
            return None;
        }

        let folder = self.files.remove(path)?.real_path.parent()?.to_path_buf();
        let files_in_folder = self.folders.get_mut(&folder)?;
        *files_in_folder -= 1;
        if *files_in_folder > 0 {
            return None;
        }

        self.folders.remove(&folder);
        Some(folder)
    }

    /// The registered files among `changed`, spelled the way the viewers asked for them.
    fn affected_by(&self, changed: &[PathBuf]) -> Vec<String> {
        self.files
            .iter()
            .filter(|(_, file)| changed.contains(&file.real_path))
            .map(|(path, _)| path.clone())
            .collect()
    }
}

/// Canonicalize `path`. For a file that does not exist, canonicalize only its folder.
fn resolve_through_links(path: &Path) -> Option<PathBuf> {
    path.canonicalize().ok().or_else(|| {
        let folder = path.parent()?.canonicalize().ok()?;
        Some(folder.join(path.file_name()?))
    })
}

/// Managed state that reports changes to the files open in viewers.
///
/// Folders are watched instead of files, because an inotify watch on a file ends when a tool
/// replaces that file.
pub struct FileWatcher {
    watcher: RecommendedWatcher,
    counts: Arc<Mutex<WatchCounts>>,
}

impl FileWatcher {
    /// Create a watcher that calls `on_change` with the path of each registered file that changes.
    pub fn new(on_change: impl Fn(String) + Send + 'static) -> notify::Result<Self> {
        let counts = Arc::new(Mutex::new(WatchCounts::default()));
        let shared_counts = Arc::clone(&counts);
        let watcher = notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
            let Ok(event) = res else { return };
            if !matches!(
                event.kind,
                EventKind::Modify(_) | EventKind::Create(_) | EventKind::Remove(_)
            ) {
                return;
            }
            let affected = match shared_counts.lock() {
                Ok(counts) => counts.affected_by(&event.paths),
                Err(_) => return,
            };
            for path in affected {
                on_change(path);
            }
        })?;

        Ok(FileWatcher { watcher, counts })
    }

    // `watch` and `unwatch` on the watcher wait for its event thread, which locks the counts,
    // so the counts must not be locked during those calls.

    /// Start reporting changes to `path`. Each call needs its own `unwatch`.
    pub fn watch(&mut self, path: &str) -> Result<(), String> {
        let new_folder = self.counts.lock().map_err(|e| e.to_string())?.add(path)?;
        let Some(folder) = new_folder else {
            return Ok(());
        };

        if let Err(e) = self.watcher.watch(&folder, RecursiveMode::NonRecursive) {
            self.counts.lock().map_err(|e| e.to_string())?.remove(path);
            return Err(format!("Failed to watch file: {e}"));
        }
        Ok(())
    }

    /// Undo one `watch` of `path`. Unknown paths are ignored.
    pub fn unwatch(&mut self, path: &str) -> Result<(), String> {
        let unused_folder = self.counts.lock().map_err(|e| e.to_string())?.remove(path);
        if let Some(folder) = unused_folder {
            // This fails when the folder was deleted, which ends the watch anyway.
            let _ = self.watcher.unwatch(&folder);
        }
        Ok(())
    }
}

/// Initialize the file watcher. Call this in `setup()` and store as managed state.
pub fn init_file_watcher(app_handle: &AppHandle) -> FileWatcher {
    let handle = app_handle.clone();
    FileWatcher::new(move |path| {
        let _ = handle.emit_to("main", "file_changed", path);
    })
    .expect("failed to create file watcher")
}

type FileWatcherState = Mutex<FileWatcher>;

// ---------------------------------------------------------------------------
// File read / write
// ---------------------------------------------------------------------------

/// Read a file, or the part of it that starts at the byte `offset` and has at most `limit` bytes.
/// Pass `next_offset` as the next `offset` until `is_complete` is true.
#[tauri::command(async)]
pub fn read_file(
    path: String,
    offset: Option<u64>,
    limit: Option<u64>,
) -> Result<FileContent, String> {
    let mut file =
        fs::File::open(validate_path(&path)?).map_err(|e| format!("Failed to open file: {e}"))?;
    let metadata = file
        .metadata()
        .map_err(|e| format!("Failed to read file metadata: {e}"))?;
    if metadata.is_dir() {
        // The code viewer looks for this text.
        return Err("Is a directory".into());
    }
    let total_size = metadata.len();
    let offset = offset.unwrap_or(0);

    if offset > 0 {
        file.seek(SeekFrom::Start(offset))
            .map_err(|e| format!("Failed to seek: {e}"))?;
    }

    // At least one whole UTF-8 character must fit, or the caller would never get past it.
    let limit = limit.unwrap_or(u64::MAX).max(4);
    let mut bytes = Vec::new();
    // The extra byte tells whether the file goes on after this chunk.
    file.take(limit.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Failed to read file: {e}"))?;
    let is_complete = bytes.len() as u64 <= limit;
    if !is_complete {
        bytes.pop();
    }

    let is_utf8 = match std::str::from_utf8(&bytes) {
        Ok(_) => true,
        // The chunk ends inside a character, so leave that character for the next chunk.
        Err(e) if !is_complete && e.error_len().is_none() => {
            bytes.truncate(e.valid_up_to());
            true
        }
        Err(_) => false,
    };

    Ok(FileContent {
        content: String::from_utf8_lossy(&bytes).into_owned(),
        total_size,
        next_offset: offset + bytes.len() as u64,
        is_complete,
        is_text: is_utf8 && !bytes.contains(&0),
    })
}

/// Read a whole media file. The bytes skip JSON, which would need several times the memory.
#[tauri::command(async)]
pub fn read_binary_file(path: String) -> Result<tauri::ipc::Response, String> {
    let bytes = read_up_to(&validate_path(&path)?, MAX_PREVIEW_BYTES)?;
    Ok(tauri::ipc::Response::new(bytes))
}

fn read_up_to(path: &Path, max_bytes: u64) -> Result<Vec<u8>, String> {
    let file = fs::File::open(path).map_err(|e| format!("Failed to open file: {e}"))?;
    let size = file
        .metadata()
        .map_err(|e| format!("Failed to read file metadata: {e}"))?
        .len();
    if size > max_bytes {
        return Err(format!(
            "File is too large to preview ({}, limit {}). Open it in another app.",
            format_megabytes(size),
            format_megabytes(max_bytes)
        ));
    }

    let mut bytes = Vec::new();
    file.take(max_bytes)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Failed to read file: {e}"))?;
    Ok(bytes)
}

fn format_megabytes(bytes: u64) -> String {
    format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
}

/// Save a text file. A failed save leaves the old content in place.
#[tauri::command]
pub fn write_file(path: String, content: String) -> Result<(), String> {
    let path = PathBuf::from(path);
    if path.components().any(|c| c == Component::ParentDir) {
        return Err("Path traversal (.. components) is not allowed".into());
    }

    let target = resolve_through_links(&path).unwrap_or(path);
    replace_file(&target, content.as_bytes()).map_err(|e| format!("Failed to write file: {e}"))
}

/// Write `content` to a temporary file next to `target`, then rename it over `target`.
/// Writes in place where that cannot work, for example in a folder that is not writable.
fn replace_file(target: &Path, content: &[u8]) -> io::Result<()> {
    let current = match fs::metadata(target) {
        Ok(current) if current.is_file() => {
            // A rename would get past a read-only file.
            fs::OpenOptions::new().write(true).open(target)?;
            #[cfg(unix)]
            if std::os::unix::fs::MetadataExt::nlink(&current) > 1 {
                // A rename would split the file from its other names.
                return fs::write(target, content);
            }
            Some(current)
        }
        Ok(_) => return fs::write(target, content),
        // A link to a file that does not exist yet: write through it and keep the link.
        Err(_) if fs::symlink_metadata(target).is_ok() => return fs::write(target, content),
        Err(_) => None,
    };

    let temp = target.with_file_name(format!(".turbine-{}.tmp", uuid::Uuid::new_v4()));
    let mut file = match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
    {
        Ok(file) => file,
        Err(e)
            if matches!(
                e.kind(),
                ErrorKind::PermissionDenied | ErrorKind::ReadOnlyFilesystem
            ) =>
        {
            return fs::write(target, content);
        }
        Err(e) => return Err(e),
    };

    let keeps_access = match &current {
        Some(current) => copy_access(current, &file).is_ok(),
        None => true,
    };
    let written = if keeps_access {
        file.write_all(content).and_then(|()| sync_file(&file))
    } else {
        Ok(())
    };
    drop(file);

    if let Err(e) = written {
        let _ = fs::remove_file(&temp);
        return Err(e);
    }
    if !keeps_access || fs::rename(&temp, target).is_err() {
        let _ = fs::remove_file(&temp);
        return fs::write(target, content);
    }
    Ok(())
}

fn sync_file(file: &fs::File) -> io::Result<()> {
    const ENOTSUP: i32 = if cfg!(target_os = "macos") { 45 } else { 95 };
    match file.sync_all() {
        // Some network drives cannot sync, and saving there must still work.
        Err(e)
            if matches!(e.kind(), ErrorKind::Unsupported | ErrorKind::InvalidInput)
                || e.raw_os_error() == Some(ENOTSUP) =>
        {
            Ok(())
        }
        result => result,
    }
}

/// Give `file` the owner, group and permissions in `source`.
fn copy_access(source: &fs::Metadata, file: &fs::File) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{fchown, MetadataExt};
        let created = file.metadata()?;
        if (created.uid(), created.gid()) != (source.uid(), source.gid()) {
            fchown(file, Some(source.uid()), Some(source.gid()))?;
        }
    }
    file.set_permissions(source.permissions())
}

/// List the files and folders under `root`, up to `MAX_LISTED_ENTRIES`.
#[tauri::command(async)]
pub fn list_workspace_files(root: String) -> Result<Vec<FileTreeEntry>, String> {
    let requested = PathBuf::from(&root);
    let resolved_root = if requested.is_file() {
        requested
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or(requested)
    } else {
        requested
    };

    let canonical_root = resolved_root
        .canonicalize()
        .unwrap_or_else(|_| resolved_root.clone());

    if !canonical_root.exists() {
        return Err(format!("Path does not exist: {}", canonical_root.display()));
    }

    if !canonical_root.is_dir() {
        return Err(format!(
            "Path is not a directory: {}",
            canonical_root.display()
        ));
    }

    let mut entries = collect_file_entries(&canonical_root, MAX_LISTED_ENTRIES)?;
    entries.sort_by_cached_key(|entry| (entry.relative_path.to_lowercase(), !entry.is_dir));

    Ok(entries)
}

/// Walk level by level, so that a cut listing still has everything near the root.
fn collect_file_entries(root: &Path, max_entries: usize) -> Result<Vec<FileTreeEntry>, String> {
    let mut entries = Vec::new();
    let mut pending = VecDeque::from([root.to_path_buf()]);

    while let Some(folder) = pending.pop_front() {
        let mut children: Vec<_> = match fs::read_dir(&folder) {
            Ok(children) => children.flatten().collect(),
            Err(e) if folder == root => {
                return Err(format!(
                    "Failed to read directory '{}': {e}",
                    root.display()
                ));
            }
            Err(_) => continue,
        };
        children.sort_by_cached_key(|child| child.file_name().to_string_lossy().to_lowercase());

        for child in children {
            if entries.len() == max_entries {
                return Ok(entries);
            }
            if should_skip_path(&child.file_name().to_string_lossy()) {
                continue;
            }

            let path = child.path();
            let (Ok(file_type), Ok(relative_path)) = (child.file_type(), path.strip_prefix(root))
            else {
                continue;
            };

            entries.push(FileTreeEntry {
                path: path.to_string_lossy().to_string(),
                relative_path: relative_path.to_string_lossy().replace('\\', "/"),
                is_dir: file_type.is_dir(),
            });
            if file_type.is_dir() {
                pending.push_back(path);
            }
        }
    }

    Ok(entries)
}

fn should_skip_path(name: &str) -> bool {
    matches!(
        name,
        ".git" | "node_modules" | "target" | ".next" | "dist" | "build" | ".turbo"
    )
}

// ---------------------------------------------------------------------------
// Git status and diff
// ---------------------------------------------------------------------------

/// Git in `dir`, without the optional index lock that could make another git command fail
/// and without the monitor program that the repository's own config may name.
fn git_command(dir: &Path) -> Command {
    let mut command = Command::new("git");
    command
        .args(["--no-optional-locks", "-c", "core.fsmonitor=false"])
        .current_dir(dir)
        .stdin(Stdio::null());
    command
}

fn git_output(dir: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let output = git_command(dir)
        .args(args)
        .output()
        .map_err(|e| format!("Failed to run git: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("Git error: {stderr}"));
    }
    Ok(output.stdout)
}

/// Map each changed file under `path` to `new`, `modified`, `deleted` or `renamed`.
/// Keys are relative to `path`.
#[tauri::command(async)]
pub fn git_status(path: String) -> Result<HashMap<String, String>, String> {
    let workspace_root = PathBuf::from(&path);

    // Folders to ask, each with its own path inside its repository.
    let mut scans: Vec<(PathBuf, Vec<u8>)> = Vec::new();
    if !workspace_root.join(".git").exists() {
        if let Ok(prefix) = git_output(&workspace_root, &["rev-parse", "--show-prefix"]) {
            let prefix = prefix.strip_suffix(b"\n").unwrap_or(&prefix).to_vec();
            scans.push((workspace_root.clone(), prefix));
        }
    }
    for git_root in discover_git_roots(&workspace_root) {
        scans.push((git_root, Vec::new()));
    }

    if scans.is_empty() {
        return Err("Not a git repository or git not available".into());
    }

    let mut statuses = HashMap::new();

    for (folder, repo_prefix) in scans {
        let args = ["status", "--porcelain=v1", "-z", "-uall", "--", "."];
        let Ok(output) = git_output(&folder, &args) else {
            continue;
        };

        // Path prefix to map repo-relative paths back to workspace-relative paths.
        let workspace_prefix = folder
            .strip_prefix(&workspace_root)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();

        for (file_path, status) in parse_porcelain_z(&output) {
            let Some(file_path) = file_path.strip_prefix(repo_prefix.as_slice()) else {
                continue;
            };
            let file_path = String::from_utf8_lossy(file_path);
            let key = if workspace_prefix.is_empty() {
                file_path.into_owned()
            } else {
                format!("{workspace_prefix}/{file_path}")
            };

            statuses.insert(key, status.to_string());
        }
    }

    Ok(statuses)
}

/// Parse `git status --porcelain=v1 -z` into paths and badge names.
fn parse_porcelain_z(output: &[u8]) -> Vec<(&[u8], &'static str)> {
    let mut statuses = Vec::new();
    let mut records = output.split(|byte| *byte == 0);

    while let Some(record) = records.next() {
        let [x, y, b' ', path @ ..] = record else {
            continue;
        };
        let has = |code: u8| *x == code || *y == code;

        // The old path of a rename or copy follows as its own record.
        if has(b'R') || has(b'C') {
            records.next();
        }

        let status = if has(b'?') {
            "new"
        } else if has(b'D') {
            "deleted"
        } else if has(b'R') {
            "renamed"
        } else if has(b'M') || has(b'A') || has(b'U') {
            "modified"
        } else {
            continue;
        };
        statuses.push((path, status));
    }

    statuses
}

/// Diff of everything that is not committed: staged, unstaged and untracked files.
/// Covers the whole repository around `path`.
pub fn workspace_diff(path: &Path) -> Result<GitDiff, String> {
    diff_up_to(path, MAX_DIFF_BYTES)
}

fn diff_up_to(path: &Path, max_bytes: usize) -> Result<GitDiff, String> {
    let to_top = git_output(path, &["rev-parse", "--show-cdup"])?;
    let top = path.join(String::from_utf8_lossy(&to_top).trim_end());

    let base = if git_output(&top, &["rev-parse", "--verify", "--quiet", "HEAD"]).is_ok() {
        "HEAD".to_string()
    } else {
        // No commit yet, so compare with the empty tree.
        let empty_tree = git_output(&top, &["hash-object", "-t", "tree", "--stdin"])?;
        String::from_utf8_lossy(&empty_tree).trim().to_string()
    };

    let mut diff = tracked_diff(&top, &base, max_bytes)?;
    let mut truncated = diff.len() > max_bytes;

    if !truncated {
        let untracked = git_output(&top, &["ls-files", "--others", "--exclude-standard", "-z"])?;
        // A nested repository is listed as a folder.
        let names = untracked
            .split(|byte| *byte == 0)
            .filter(|name| !name.is_empty() && !name.ends_with(b"/"));
        for (index, name) in names.enumerate() {
            if index == MAX_UNTRACKED_FILES || diff.len() > max_bytes {
                truncated = true;
                break;
            }
            append_untracked_file(&mut diff, &top, &String::from_utf8_lossy(name));
        }
    }

    if diff.len() > max_bytes {
        truncated = true;
        let last_line_end = diff[..max_bytes].iter().rposition(|byte| *byte == b'\n');
        diff.truncate(last_line_end.map_or(max_bytes, |index| index + 1));
    }

    Ok(GitDiff {
        diff: String::from_utf8_lossy(&diff).into_owned(),
        truncated,
    })
}

/// Run `git diff` against `base` and stop it once it has printed more than `max_bytes`.
fn tracked_diff(top: &Path, base: &str, max_bytes: usize) -> Result<Vec<u8>, String> {
    let mut child = git_command(top)
        .args(["-c", "core.quotePath=false"])
        // `git diff` takes the index lock for this refresh even with --no-optional-locks.
        .args(["-c", "diff.autoRefreshIndex=false"])
        .args([
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            base,
            "--",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to run git: {e}"))?;

    // Read warnings on the side, because git waits when nobody empties that pipe.
    let stderr = child.stderr.take();
    let errors = std::thread::spawn(move || {
        let mut text = Vec::new();
        if let Some(mut stderr) = stderr {
            let _ = stderr.read_to_end(&mut text);
        }
        text
    });

    let mut diff = Vec::new();
    let read = match child.stdout.take() {
        Some(stdout) => stdout.take(max_bytes as u64 + 1).read_to_end(&mut diff),
        None => Ok(0),
    };

    let stopped_early = diff.len() > max_bytes;
    if stopped_early {
        let _ = child.kill();
    }
    let status = child
        .wait()
        .map_err(|e| format!("Failed to run git: {e}"))?;
    read.map_err(|e| format!("Failed to read git output: {e}"))?;

    if !stopped_early && !status.success() {
        let stderr = errors.join().unwrap_or_default();
        return Err(format!("Git error: {}", String::from_utf8_lossy(&stderr)));
    }
    Ok(diff)
}

/// Append an untracked file the way `git diff` prints a new one.
fn append_untracked_file(diff: &mut Vec<u8>, top: &Path, name: &str) {
    let path = top.join(name);
    let Ok(metadata) = fs::symlink_metadata(&path) else {
        return;
    };

    let content = if metadata.is_symlink() {
        fs::read_link(&path)
            .map(|link| link.to_string_lossy().into_owned().into_bytes())
            .ok()
    } else if !metadata.is_file() {
        return;
    } else if metadata.len() > MAX_UNTRACKED_FILE_BYTES {
        None
    } else {
        fs::read(&path).ok()
    };

    let name = name.replace('\n', "\\n");
    let mode = new_file_mode(&metadata);
    let mut text = format!("diff --git a/{name} b/{name}\nnew file mode {mode}\n").into_bytes();

    match content {
        None => {
            let size = format_megabytes(metadata.len());
            text.extend(format!("File not shown ({size})\n").into_bytes());
        }
        Some(content) if content.contains(&0) => {
            text.extend(format!("Binary files /dev/null and b/{name} differ\n").into_bytes());
        }
        Some(content) if content.is_empty() => {}
        Some(content) => {
            let lines: Vec<&[u8]> = content.split_inclusive(|byte| *byte == b'\n').collect();
            let count = lines.len();
            text.extend(
                format!("--- /dev/null\n+++ b/{name}\n@@ -0,0 +1,{count} @@\n").into_bytes(),
            );
            for line in lines {
                text.push(b'+');
                text.extend_from_slice(line);
            }
            if !content.ends_with(b"\n") {
                text.extend_from_slice(b"\n\\ No newline at end of file\n");
            }
        }
    }

    diff.append(&mut text);
}

fn new_file_mode(metadata: &fs::Metadata) -> &'static str {
    if metadata.is_symlink() {
        return "120000";
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o100 != 0 {
            return "100755";
        }
    }
    "100644"
}

/// Find git repos relevant to a workspace:
/// - If `root` itself is a git working tree, use only that.
/// - Otherwise recurse up to `MAX_GIT_SCAN_DEPTH` levels and collect every directory
///   that contains a `.git` entry. Doesn't descend into a repo once found.
fn discover_git_roots(root: &Path) -> Vec<PathBuf> {
    const MAX_GIT_SCAN_DEPTH: usize = 4;

    if root.join(".git").exists() {
        return vec![root.to_path_buf()];
    }

    let mut roots = Vec::new();
    walk_for_git_roots(root, 0, MAX_GIT_SCAN_DEPTH, &mut roots);
    roots
}

fn walk_for_git_roots(dir: &Path, depth: usize, max_depth: usize, out: &mut Vec<PathBuf>) {
    if depth >= max_depth {
        return;
    }

    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return,
    };

    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if should_skip_path(&name_str) {
            continue;
        }
        if p.join(".git").exists() {
            out.push(p);
            // Don't descend into a repo — its own ignored paths are git's problem.
            continue;
        }
        walk_for_git_roots(&p, depth + 1, max_depth, out);
    }
}

// ---------------------------------------------------------------------------
// File watch / unwatch
// ---------------------------------------------------------------------------

/// Emit `file_changed` when `path` changes on disk. Each call needs its own `unwatch_file`.
#[tauri::command]
pub fn watch_file(state: State<'_, FileWatcherState>, path: String) -> Result<(), String> {
    state.lock().map_err(|e| e.to_string())?.watch(&path)
}

/// Undo one `watch_file` of `path`.
#[tauri::command]
pub fn unwatch_file(state: State<'_, FileWatcherState>, path: String) -> Result<(), String> {
    state.lock().map_err(|e| e.to_string())?.unwatch(&path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::{Duration, SystemTime};
    use tempfile::{tempdir, TempDir};

    fn text(path: &Path) -> String {
        path.to_string_lossy().into_owned()
    }

    // --- read_file ---

    /// Load a file the way the editor does. Returns the joined text and whether all of it was text.
    fn read_in_chunks(path: &Path, limit: u64) -> (String, bool) {
        let mut content = String::new();
        let mut is_text = true;
        let mut offset = 0;
        loop {
            let chunk = read_file(text(path), Some(offset), Some(limit)).unwrap();
            content.push_str(&chunk.content);
            is_text &= chunk.is_text;
            if chunk.is_complete {
                assert_eq!(chunk.next_offset, chunk.total_size);
                return (content, is_text);
            }
            assert!(chunk.next_offset > offset, "no progress at {offset}");
            offset = chunk.next_offset;
        }
    }

    #[test]
    fn chunks_of_multibyte_text_join_to_the_original() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("a.txt");
        let original = "aé日🦀\n".repeat(50);
        fs::write(&path, &original).unwrap();

        for limit in [1, 4, 5, 6, 7, 64, original.len() as u64, 10_000] {
            assert_eq!(
                read_in_chunks(&path, limit),
                (original.clone(), true),
                "limit {limit}"
            );
        }
    }

    #[test]
    fn offsets_count_raw_bytes_for_a_file_that_is_not_utf8() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("latin1.txt");
        fs::write(&path, vec![0xE9u8; 900]).unwrap();

        let first = read_file(text(&path), Some(0), Some(512)).unwrap();
        assert!(!first.is_complete);
        assert!(!first.is_text);
        assert_eq!((first.next_offset, first.total_size), (512, 900));

        let (content, is_text) = read_in_chunks(&path, 512);
        assert_eq!(content, "\u{FFFD}".repeat(900));
        assert!(!is_text);
    }

    #[test]
    fn a_character_cut_off_by_the_end_of_the_file_is_not_text() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("cut.txt");
        fs::write(&path, [b'a', b'b', b'c', b'd', 0xE6, 0x97]).unwrap();

        let first = read_file(text(&path), Some(0), Some(5)).unwrap();
        assert_eq!((first.content.as_str(), first.next_offset), ("abcd", 4));
        assert!(first.is_text && !first.is_complete);

        let last = read_file(text(&path), Some(4), Some(5)).unwrap();
        assert!(last.is_complete && !last.is_text);
        assert_eq!(last.next_offset, 6);
    }

    #[test]
    fn a_nul_byte_means_the_file_is_not_text() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("a.bin");
        fs::write(&path, b"abc\0def").unwrap();
        assert!(!read_file(text(&path), None, None).unwrap().is_text);
    }

    #[test]
    fn reading_without_a_limit_returns_the_whole_file() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("a.txt");
        fs::write(&path, "héllo").unwrap();

        let file = read_file(text(&path), None, None).unwrap();
        assert_eq!(file.content, "héllo");
        assert!(file.is_complete && file.is_text);
        assert_eq!(file.next_offset, 6);

        fs::write(&path, "").unwrap();
        let empty = read_file(text(&path), Some(0), Some(512)).unwrap();
        assert!(empty.is_complete && empty.is_text);
    }

    // --- read_binary_file ---

    #[test]
    fn a_media_file_over_the_cap_is_refused() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("big.mov");
        let file = fs::File::create(&path).unwrap();
        file.set_len(MAX_PREVIEW_BYTES + 1).unwrap();

        let error = read_binary_file(text(&path)).err().unwrap();
        assert!(error.contains("too large"), "{error}");
    }

    #[test]
    fn a_media_file_at_the_cap_is_read_whole() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("a.png");
        fs::write(&path, [0u8, 159, 146, 150]).unwrap();
        assert_eq!(read_up_to(&path, 4).unwrap(), [0, 159, 146, 150]);
        assert!(read_up_to(&path, 3).is_err());
    }

    // --- list_workspace_files ---

    fn relative_paths(entries: &[FileTreeEntry]) -> Vec<&str> {
        entries.iter().map(|e| e.relative_path.as_str()).collect()
    }

    #[test]
    fn a_cut_listing_keeps_the_entries_near_the_root() {
        let dir = tempdir().unwrap();
        fs::create_dir_all(dir.path().join("a/deep")).unwrap();
        for name in ["a/1", "a/2", "a/deep/3", "z.txt"] {
            fs::write(dir.path().join(name), "").unwrap();
        }

        let entries = collect_file_entries(dir.path(), 4).unwrap();
        assert_eq!(relative_paths(&entries), ["a", "z.txt", "a/1", "a/2"]);
        assert_eq!(collect_file_entries(dir.path(), 100).unwrap().len(), 6);
    }

    #[test]
    fn listing_skips_heavy_folders_and_puts_parents_first() {
        let dir = tempdir().unwrap();
        for name in ["node_modules", "src"] {
            fs::create_dir(dir.path().join(name)).unwrap();
            fs::write(dir.path().join(name).join("x.ts"), "").unwrap();
        }

        let entries = list_workspace_files(text(dir.path())).unwrap();
        assert_eq!(relative_paths(&entries), ["src", "src/x.ts"]);
        assert!(entries[0].is_dir && !entries[1].is_dir);
    }

    #[cfg(unix)]
    #[test]
    fn an_unreadable_folder_does_not_empty_the_listing() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir().unwrap();
        let locked = dir.path().join("locked");
        fs::create_dir(&locked).unwrap();
        fs::write(dir.path().join("z.txt"), "").unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();

        let entries = list_workspace_files(text(dir.path()));
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(relative_paths(&entries.unwrap()), ["locked", "z.txt"]);
    }

    #[test]
    fn listing_a_missing_root_is_an_error() {
        let dir = tempdir().unwrap();
        assert!(list_workspace_files(text(&dir.path().join("gone"))).is_err());
    }

    // --- write_file ---

    fn names_in(dir: &TempDir) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn saving_replaces_the_file_instead_of_emptying_it_first() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("a.txt");
        fs::write(&path, "old").unwrap();
        let mut old = fs::File::open(&path).unwrap();

        write_file(text(&path), "new".into()).unwrap();

        assert_eq!(fs::read_to_string(&path).unwrap(), "new");
        // A file that is open keeps its content only if it was never truncated.
        let mut content = String::new();
        old.read_to_string(&mut content).unwrap();
        assert_eq!(content, "old");
        assert_eq!(names_in(&dir), ["a.txt"]);
    }

    #[cfg(unix)]
    #[test]
    fn saving_keeps_the_other_names_of_a_file_in_step() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("a.txt");
        let linked = dir.path().join("linked.txt");
        fs::write(&path, "old").unwrap();
        fs::hard_link(&path, &linked).unwrap();

        write_file(text(&path), "new".into()).unwrap();

        assert_eq!(fs::read_to_string(&linked).unwrap(), "new");
    }

    #[test]
    fn saving_creates_a_missing_file() {
        let dir = tempdir().unwrap();
        write_file(text(&dir.path().join("new.txt")), "hi".into()).unwrap();
        assert_eq!(
            fs::read_to_string(dir.path().join("new.txt")).unwrap(),
            "hi"
        );
        assert_eq!(names_in(&dir), ["new.txt"]);
    }

    #[cfg(unix)]
    #[test]
    fn saving_keeps_permissions_and_symlinks() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempdir().unwrap();
        let script = dir.path().join("run.sh");
        let link = dir.path().join("link.sh");
        fs::write(&script, "old").unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o750)).unwrap();
        symlink("run.sh", &link).unwrap();

        write_file(text(&link), "new".into()).unwrap();

        assert!(fs::symlink_metadata(&link).unwrap().is_symlink());
        assert_eq!(fs::read_to_string(&script).unwrap(), "new");
        let mode = fs::metadata(&script).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o750);
    }

    #[cfg(unix)]
    #[test]
    fn saving_through_a_dangling_symlink_creates_its_target() {
        use std::os::unix::fs::symlink;
        let dir = tempdir().unwrap();
        let link = dir.path().join("link.txt");
        symlink("target.txt", &link).unwrap();

        write_file(text(&link), "new".into()).unwrap();

        assert!(fs::symlink_metadata(&link).unwrap().is_symlink());
        assert_eq!(
            fs::read_to_string(dir.path().join("target.txt")).unwrap(),
            "new"
        );
    }

    #[cfg(unix)]
    #[test]
    fn saving_works_in_a_folder_that_is_not_writable() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir().unwrap();
        let path = dir.path().join("a.txt");
        fs::write(&path, "old").unwrap();
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o555)).unwrap();

        let saved = write_file(text(&path), "new".into());
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o755)).unwrap();

        saved.unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "new");
    }

    #[test]
    fn a_failed_save_leaves_nothing_behind() {
        let dir = tempdir().unwrap();
        let folder = dir.path().join("folder");
        fs::create_dir(&folder).unwrap();
        assert!(write_file(text(&folder), "x".into()).is_err());
        assert_eq!(names_in(&dir), ["folder"]);
    }

    // --- file watching ---

    #[test]
    fn a_file_stays_watched_until_its_last_viewer_closes() {
        let dir = tempdir().unwrap();
        let folder = dir.path().canonicalize().unwrap();
        let path = dir.path().join("a.txt");
        fs::write(&path, "").unwrap();
        let path = text(&path);
        let changed = [folder.join("a.txt")];
        let mut counts = WatchCounts::default();

        assert_eq!(counts.add(&path).unwrap(), Some(folder.clone()));
        assert_eq!(counts.add(&path).unwrap(), None);
        assert_eq!(counts.remove(&path), None);
        assert_eq!(counts.affected_by(&changed), [path.as_str()]);

        assert_eq!(counts.remove(&path), Some(folder));
        assert!(counts.affected_by(&changed).is_empty());
        assert_eq!(counts.remove(&path), None);
    }

    #[test]
    fn a_folder_stays_watched_until_its_last_file_closes() {
        let dir = tempdir().unwrap();
        let folder = dir.path().canonicalize().unwrap();
        let first = text(&dir.path().join("a.txt"));
        let second = text(&dir.path().join("b.txt"));
        let mut counts = WatchCounts::default();

        assert_eq!(counts.add(&first).unwrap(), Some(folder.clone()));
        assert_eq!(counts.add(&second).unwrap(), None);
        assert_eq!(counts.remove(&first), None);
        assert_eq!(
            counts.affected_by(&[folder.join("b.txt")]),
            [second.as_str()]
        );
        assert!(counts.affected_by(&[folder.join("a.txt")]).is_empty());
        assert_eq!(counts.remove(&second), Some(folder));
    }

    #[test]
    fn a_replaced_file_is_still_watched() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("a.txt");
        fs::write(&path, "one").unwrap();
        let (sender, changes) = mpsc::channel();
        let mut watcher = FileWatcher::new(move |path| {
            let _ = sender.send(path);
        })
        .unwrap();
        watcher.watch(&text(&path)).unwrap();

        for content in ["two", "three"] {
            let temp = dir.path().join("a.tmp");
            fs::write(&temp, content).unwrap();
            fs::rename(&temp, &path).unwrap();
            let changed = changes.recv_timeout(Duration::from_secs(10)).unwrap();
            assert_eq!(changed, text(&path));
            // Let the other events of this change pass.
            while changes.recv_timeout(Duration::from_millis(500)).is_ok() {}
        }
    }

    #[test]
    fn a_deleted_folder_can_be_watched_again() {
        let dir = tempdir().unwrap();
        let folder = dir.path().join("src");
        let path = text(&folder.join("a.txt"));
        let mut watcher = FileWatcher::new(|_| {}).unwrap();

        fs::create_dir(&folder).unwrap();
        watcher.watch(&path).unwrap();
        fs::remove_dir(&folder).unwrap();
        watcher.unwatch(&path).unwrap();
        assert!(watcher.watch(&path).is_err());

        fs::create_dir(&folder).unwrap();
        watcher.watch(&path).unwrap();
        assert_eq!(watcher.counts.lock().unwrap().files[&path].viewers, 1);
    }

    // --- git ---

    fn git(dir: &Path, args: &[&str]) {
        let output = Command::new("git")
            .current_dir(dir)
            .args(["-c", "user.name=Test", "-c", "user.email=test@example.com"])
            .args(["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"])
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn repo_with(files: &[(&str, &str)]) -> TempDir {
        let dir = tempdir().unwrap();
        git(dir.path(), &["init", "-q"]);
        for (name, content) in files {
            put(dir.path(), name, content);
        }
        if !files.is_empty() {
            git(dir.path(), &["add", "-A"]);
            git(dir.path(), &["commit", "-q", "-m", "first"]);
        }
        dir
    }

    fn put(dir: &Path, name: &str, content: &str) {
        let path = dir.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }

    fn statuses(dir: &Path) -> Vec<(String, String)> {
        let mut statuses: Vec<_> = git_status(text(dir)).unwrap().into_iter().collect();
        statuses.sort();
        statuses
    }

    fn pairs(expected: &[(&str, &str)]) -> Vec<(String, String)> {
        expected
            .iter()
            .map(|(path, status)| (path.to_string(), status.to_string()))
            .collect()
    }

    #[test]
    fn porcelain_records_keep_odd_names_and_drop_old_ones() {
        let output = b"R  new name\0old name\0 M a -> b\0C  copy\0source\0?? caf\xC3\xA9\0 D x\0";
        assert_eq!(
            parse_porcelain_z(output),
            [
                (b"new name".as_slice(), "renamed"),
                (b"a -> b".as_slice(), "modified"),
                ("café".as_bytes(), "new"),
                (b"x".as_slice(), "deleted"),
            ]
        );
        assert!(parse_porcelain_z(b"").is_empty());
    }

    #[test]
    fn git_status_finds_names_with_spaces_and_accents() {
        let repo = repo_with(&[("my file.txt", "one\n"), ("before.txt", "some text\n")]);
        put(repo.path(), "my file.txt", "two\n");
        put(repo.path(), "src dir/café.ts", "");
        git(repo.path(), &["mv", "before.txt", "after it.txt"]);

        assert_eq!(
            statuses(repo.path()),
            pairs(&[
                ("after it.txt", "renamed"),
                ("my file.txt", "modified"),
                ("src dir/café.ts", "new"),
            ])
        );
    }

    #[test]
    fn git_status_of_a_subfolder_uses_paths_inside_it() {
        let repo = repo_with(&[("pkg/a.txt", "one\n"), ("top.txt", "one\n")]);
        put(repo.path(), "pkg/a.txt", "two\n");
        put(repo.path(), "pkg/sub/b.txt", "");
        put(repo.path(), "top.txt", "two\n");

        assert_eq!(
            statuses(&repo.path().join("pkg")),
            pairs(&[("a.txt", "modified"), ("sub/b.txt", "new")])
        );
    }

    #[test]
    fn git_status_of_a_subfolder_still_finds_nested_repositories() {
        let outer = repo_with(&[("top.txt", "one\n")]);
        let projects = outer.path().join("projects");
        let nested = projects.join("app");
        fs::create_dir_all(&nested).unwrap();
        git(&nested, &["init", "-q"]);
        put(&nested, "a.txt", "");
        put(&projects, "note.txt", "");

        let found = statuses(&projects);
        for path in ["app/a.txt", "note.txt"] {
            assert!(
                found.contains(&(path.to_string(), "new".to_string())),
                "{found:?}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_repository_cannot_make_git_run_its_programs() {
        let repo = repo_with(&[("a.txt", "one\n")]);
        let marker = repo.path().join("ran");
        let program = format!("touch '{}'; false", marker.display());
        put(repo.path(), ".gitattributes", "*.txt diff=evil\n");
        put(repo.path(), "a.txt", "two\n");
        for key in [
            "core.fsmonitor",
            "diff.external",
            "diff.evil.command",
            "diff.evil.textconv",
        ] {
            git(repo.path(), &["config", key, &program]);
        }

        git_status(text(repo.path())).unwrap();
        assert!(!marker.exists(), "git status ran a program");
        let diff = workspace_diff(repo.path()).unwrap().diff;
        assert!(!marker.exists(), "git diff ran a program");
        assert!(diff.contains("+two"));
    }

    #[test]
    fn git_status_outside_a_repository_is_an_error() {
        let dir = tempdir().unwrap();
        assert!(git_status(text(dir.path())).is_err());
    }

    #[test]
    fn git_status_does_not_write_the_index() {
        let repo = repo_with(&[("a.txt", "one\n")]);
        // A changed time alone makes a plain `git status` lock and rewrite the index.
        fs::File::options()
            .write(true)
            .open(repo.path().join("a.txt"))
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(3600))
            .unwrap();
        let index = repo.path().join(".git/index");
        let before = fs::read(&index).unwrap();

        assert!(statuses(repo.path()).is_empty());
        workspace_diff(repo.path()).unwrap();

        assert!(fs::read(&index).unwrap() == before);
    }

    #[test]
    fn the_diff_has_unstaged_staged_and_untracked_changes() {
        let repo = repo_with(&[("edited.txt", "one\n"), ("staged.txt", "one\n")]);
        put(repo.path(), "edited.txt", "edited\n");
        put(repo.path(), "staged.txt", "staged\n");
        git(repo.path(), &["add", "staged.txt"]);
        put(repo.path(), "new dir/café.txt", "first\nsecond");
        put(repo.path(), ".gitignore", "ignored.txt\n");
        put(repo.path(), "ignored.txt", "ignored\n");

        // The whole repository is covered from any folder in it.
        for folder in [repo.path().to_path_buf(), repo.path().join("new dir")] {
            let result = workspace_diff(&folder).unwrap();
            assert!(!result.truncated);
            for line in [
                "+edited",
                "+staged",
                "+++ b/new dir/café.txt",
                "@@ -0,0 +1,2 @@",
                "+first",
                "+second",
                "\\ No newline at end of file",
            ] {
                assert!(
                    result.diff.lines().any(|l| l == line),
                    "missing {line:?} in {}",
                    result.diff
                );
            }
            assert!(!result.diff.contains("+ignored\n"));
        }
    }

    #[test]
    fn the_diff_works_without_a_first_commit() {
        let repo = repo_with(&[]);
        put(repo.path(), "staged.txt", "staged\n");
        git(repo.path(), &["add", "staged.txt"]);
        put(repo.path(), "untracked.txt", "untracked\n");

        let result = workspace_diff(repo.path()).unwrap();
        assert!(result.diff.contains("+staged\n"), "{}", result.diff);
        assert!(result.diff.contains("+untracked\n"), "{}", result.diff);
    }

    #[test]
    fn a_clean_repository_has_an_empty_diff() {
        let repo = repo_with(&[("a.txt", "one\n")]);
        let result = workspace_diff(repo.path()).unwrap();
        assert_eq!((result.diff.as_str(), result.truncated), ("", false));
        assert!(workspace_diff(tempdir().unwrap().path()).is_err());
    }

    #[test]
    fn untracked_binary_and_large_files_are_named_without_their_content() {
        let repo = repo_with(&[]);
        put(repo.path(), "a.bin", "\0binary");
        put(
            repo.path(),
            "large.txt",
            &"x".repeat(MAX_UNTRACKED_FILE_BYTES as usize + 1),
        );

        let result = workspace_diff(repo.path()).unwrap();
        assert_eq!(
            result.diff,
            "diff --git a/a.bin b/a.bin\nnew file mode 100644\n\
             Binary files /dev/null and b/a.bin differ\n\
             diff --git a/large.txt b/large.txt\nnew file mode 100644\n\
             File not shown (0.3 MB)\n"
        );
    }

    #[test]
    fn a_large_diff_is_cut_at_the_end_of_a_line() {
        let line = "0123456789\n";
        let repo = repo_with(&[("tracked.txt", "")]);
        put(repo.path(), "untracked.txt", &line.repeat(1000));
        let untracked_only = diff_up_to(repo.path(), 2000).unwrap();
        put(repo.path(), "tracked.txt", &line.repeat(100_000));
        let tracked = diff_up_to(repo.path(), 2000).unwrap();

        for result in [untracked_only, tracked] {
            assert!(result.truncated);
            assert!(result.diff.len() <= 2000 && result.diff.len() > 1900);
            assert!(result.diff.ends_with("+0123456789\n"));
        }
    }
}
