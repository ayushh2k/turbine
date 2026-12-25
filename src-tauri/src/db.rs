use rusqlite::{Connection, ErrorCode, Result as SqliteResult};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

/// Result of database initialization.
pub struct DbInitResult {
    pub connection: Connection,
    /// True if an unusable database was set aside and replaced with an empty one.
    pub was_recreated: bool,
    /// Keep this for as long as the app runs.
    pub instance_lock: InstanceLock,
}

/// Shows other Turbine processes with the same data that this one is running. The system
/// releases it when the process ends, however it ends.
pub struct InstanceLock(#[allow(dead_code)] Option<Mutex<Connection>>);

/// Returns None when another process holds the lock. SQLite does the locking on an empty
/// file next to the database, because that works the same on every platform.
fn take_instance_lock(db_path: &Path) -> Option<Connection> {
    if db_path == Path::new(":memory:") {
        return None;
    }
    let lock = Connection::open(db_path.with_extension("lock")).ok()?;
    lock.busy_timeout(Duration::ZERO).ok()?;
    lock.execute_batch("BEGIN EXCLUSIVE").ok()?;
    Some(lock)
}

/// Creates all required tables in the database.
fn create_tables(conn: &Connection) -> SqliteResult<()> {
    let is_new = !table_exists(conn, "agent_presets")?;
    create_core_tables(conn)?;
    if is_new {
        // Only once, so presets the user deletes stay deleted.
        conn.execute_batch(
            "
            INSERT INTO agent_presets (id, name, role, cli_command_template) VALUES
            ('default_claude', 'Claude Code', 'Builder', 'claude -p \"{{task.title}}. {{task.description}}\"'),
            ('default_gemini', 'Gemini CLI', 'Builder', 'gemini -p \"{{task.title}}. {{task.description}}\"'),
            ('default_codex', 'Codex', 'Builder', 'codex \"{{task.title}}. {{task.description}}\"');
            ",
        )?;
    }
    Ok(())
}

fn table_exists(conn: &Connection, name: &str) -> SqliteResult<bool> {
    conn.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1")?
        .exists([name])
}

fn create_core_tables(conn: &Connection) -> SqliteResult<()> {
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS workspaces (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            tab_color TEXT,
            tab_order INTEGER NOT NULL DEFAULT 0,
            layout_json TEXT NOT NULL,
            is_active INTEGER NOT NULL DEFAULT 0,
            board_columns_json TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS panes (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            pane_type TEXT NOT NULL,
            working_directory TEXT,
            startup_command TEXT,
            auto_launch INTEGER NOT NULL DEFAULT 0,
            env_vars_json TEXT,
            label TEXT,
            title TEXT,
            task_id TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS keybindings (
            action TEXT PRIMARY KEY,
            binding TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS themes (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            theme_json TEXT NOT NULL,
            is_builtin INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS tasks (
            id TEXT PRIMARY KEY,
            project_path TEXT NOT NULL,
            title TEXT NOT NULL,
            description TEXT,
            status TEXT NOT NULL DEFAULT 'todo',
            linked_files_json TEXT NOT NULL DEFAULT '[]',
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE INDEX IF NOT EXISTS idx_tasks_project_path ON tasks(project_path);

        CREATE TABLE IF NOT EXISTS agent_presets (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            role TEXT NOT NULL,
            cli_command_template TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS swarm_runs (
            id TEXT PRIMARY KEY,
            task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
            project_path TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'Initializing',
            current_role TEXT,
            prompt TEXT,
            started_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS swarm_agents (
            id TEXT PRIMARY KEY,
            swarm_run_id TEXT NOT NULL REFERENCES swarm_runs(id) ON DELETE CASCADE,
            preset_id TEXT REFERENCES agent_presets(id) ON DELETE SET NULL,
            pane_id TEXT NOT NULL,
            role TEXT NOT NULL,
            command TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            exit_code INTEGER,
            output_summary TEXT,
            started_at TEXT,
            completed_at TEXT
        );

        CREATE TABLE IF NOT EXISTS workflow_steps (
            id TEXT PRIMARY KEY,
            swarm_run_id TEXT NOT NULL REFERENCES swarm_runs(id) ON DELETE CASCADE,
            step_order INTEGER NOT NULL,
            preset_id TEXT NOT NULL REFERENCES agent_presets(id) ON DELETE CASCADE,
            prompt_override TEXT,
            depends_on_json TEXT NOT NULL DEFAULT '[]',
            status TEXT NOT NULL DEFAULT 'pending',
            agent_id TEXT REFERENCES swarm_agents(id) ON DELETE SET NULL
        );

        CREATE TABLE IF NOT EXISTS mailbox_messages (
            id TEXT PRIMARY KEY,
            swarm_run_id TEXT NOT NULL REFERENCES swarm_runs(id) ON DELETE CASCADE,
            sender_role TEXT NOT NULL,
            content TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        ",
    )
}

/// Creates the log dashboard tables (log_sources and filter_presets).
fn create_log_dashboard_tables(conn: &Connection) -> SqliteResult<()> {
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS log_sources (
            id TEXT PRIMARY KEY,
            pane_id TEXT NOT NULL,
            source_type TEXT NOT NULL CHECK(source_type IN (
                'local_file', 'docker_container', 'ssh_remote',
                'kubernetes_pod', 'systemd_journal', 'custom_command'
            )),
            display_name TEXT NOT NULL,
            color TEXT,
            params_json TEXT NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE INDEX IF NOT EXISTS idx_log_sources_pane ON log_sources(pane_id);

        CREATE TABLE IF NOT EXISTS filter_presets (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL,
            name TEXT NOT NULL,
            regex_pattern TEXT,
            levels_json TEXT NOT NULL DEFAULT '[]',
            sources_json TEXT NOT NULL DEFAULT '[]',
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE INDEX IF NOT EXISTS idx_filter_presets_workspace ON filter_presets(workspace_id);
        ",
    )
}

/// Runs lightweight migrations for schema changes on existing databases.
fn run_migrations(conn: &Connection) -> SqliteResult<()> {
    // Migration 1: Add board_columns_json to workspaces if missing
    let has_col: bool = conn
        .prepare("SELECT COUNT(*) FROM pragma_table_info('workspaces') WHERE name = 'board_columns_json'")?
        .query_row([], |row| row.get::<_, i64>(0))
        .map(|c| c > 0)
        .unwrap_or(false);

    if !has_col {
        conn.execute_batch("ALTER TABLE workspaces ADD COLUMN board_columns_json TEXT;")?;
    }

    // Migration 2: Make swarm_runs.task_id nullable (recreate table)
    let task_id_notnull: bool = conn
        .prepare("SELECT \"notnull\" FROM pragma_table_info('swarm_runs') WHERE name = 'task_id'")?
        .query_row([], |row| row.get::<_, i64>(0))
        .map(|v| v != 0)
        .unwrap_or(false);

    if task_id_notnull {
        conn.execute_batch(
            "
            DROP TABLE IF EXISTS swarm_runs_new;
            CREATE TABLE swarm_runs_new (
                id TEXT PRIMARY KEY,
                task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
                project_path TEXT NOT NULL,
                status TEXT NOT NULL CHECK(status IN ('Initializing', 'Running', 'Reviewing', 'Completed', 'Failed')),
                current_role TEXT,
                started_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            INSERT INTO swarm_runs_new SELECT * FROM swarm_runs;
            DROP TABLE swarm_runs;
            ALTER TABLE swarm_runs_new RENAME TO swarm_runs;
            "
        )?;
    }

    // Migration 3: Remove CHECK constraint on tasks.status (recreate table)
    // Check if the old CHECK constraint exists by looking at the table SQL
    let table_sql: String = conn
        .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='tasks'")?
        .query_row([], |row| row.get::<_, String>(0))
        .unwrap_or_default();

    if table_sql.contains("CHECK") {
        conn.execute_batch(
            "
            DROP TABLE IF EXISTS tasks_new;
            CREATE TABLE tasks_new (
                id TEXT PRIMARY KEY,
                project_path TEXT NOT NULL,
                title TEXT NOT NULL,
                description TEXT,
                status TEXT NOT NULL DEFAULT 'todo',
                linked_files_json TEXT NOT NULL DEFAULT '[]',
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            INSERT INTO tasks_new SELECT * FROM tasks;
            DROP TABLE tasks;
            ALTER TABLE tasks_new RENAME TO tasks;
            CREATE INDEX IF NOT EXISTS idx_tasks_project_path ON tasks(project_path);
            ",
        )?;
    }

    // Migration 4: Remove CHECK constraint on agent_presets.role (allow custom roles)
    let presets_sql: String = conn
        .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='agent_presets'")?
        .query_row([], |row| row.get::<_, String>(0))
        .unwrap_or_default();

    if presets_sql.contains("CHECK") {
        conn.execute_batch(
            "
            DROP TABLE IF EXISTS agent_presets_new;
            CREATE TABLE agent_presets_new (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                role TEXT NOT NULL,
                cli_command_template TEXT NOT NULL
            );
            INSERT INTO agent_presets_new SELECT * FROM agent_presets;
            DROP TABLE agent_presets;
            ALTER TABLE agent_presets_new RENAME TO agent_presets;
            ",
        )?;
    }

    // Migration 5: Add prompt column to swarm_runs and remove CHECK constraint on status
    let swarm_sql: String = conn
        .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='swarm_runs'")?
        .query_row([], |row| row.get::<_, String>(0))
        .unwrap_or_default();

    let needs_prompt = !swarm_sql.contains("prompt");
    let needs_check_removal = swarm_sql.contains("CHECK");

    if needs_prompt || needs_check_removal {
        conn.execute_batch(
            "
            DROP TABLE IF EXISTS swarm_runs_v2;
            CREATE TABLE swarm_runs_v2 (
                id TEXT PRIMARY KEY,
                task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
                project_path TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'Initializing',
                current_role TEXT,
                prompt TEXT,
                started_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            INSERT INTO swarm_runs_v2 (id, task_id, project_path, status, current_role, started_at, updated_at)
                SELECT id, task_id, project_path, status, current_role, started_at, updated_at FROM swarm_runs;
            DROP TABLE swarm_runs;
            ALTER TABLE swarm_runs_v2 RENAME TO swarm_runs;
            "
        )?;
    }

    // Migration 6: Create swarm_agents table if missing
    let has_swarm_agents: bool = conn
        .prepare("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='swarm_agents'")?
        .query_row([], |row| row.get::<_, i64>(0))
        .map(|c| c > 0)
        .unwrap_or(false);

    if !has_swarm_agents {
        conn.execute_batch(
            "
            CREATE TABLE swarm_agents (
                id TEXT PRIMARY KEY,
                swarm_run_id TEXT NOT NULL REFERENCES swarm_runs(id) ON DELETE CASCADE,
                preset_id TEXT REFERENCES agent_presets(id) ON DELETE SET NULL,
                pane_id TEXT NOT NULL,
                role TEXT NOT NULL,
                command TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending',
                exit_code INTEGER,
                output_summary TEXT,
                started_at TEXT,
                completed_at TEXT
            );
            ",
        )?;
    }

    // Migration 7: Create workflow_steps table if missing
    let has_workflow_steps: bool = conn
        .prepare("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='workflow_steps'")?
        .query_row([], |row| row.get::<_, i64>(0))
        .map(|c| c > 0)
        .unwrap_or(false);

    if !has_workflow_steps {
        conn.execute_batch(
            "
            CREATE TABLE workflow_steps (
                id TEXT PRIMARY KEY,
                swarm_run_id TEXT NOT NULL REFERENCES swarm_runs(id) ON DELETE CASCADE,
                step_order INTEGER NOT NULL,
                preset_id TEXT NOT NULL REFERENCES agent_presets(id) ON DELETE CASCADE,
                prompt_override TEXT,
                depends_on_json TEXT NOT NULL DEFAULT '[]',
                status TEXT NOT NULL DEFAULT 'pending',
                agent_id TEXT REFERENCES swarm_agents(id) ON DELETE SET NULL
            );
            ",
        )?;
    }

    // Migration 8: Add label, title, task_id columns to panes if missing
    let has_label: bool = conn
        .prepare("SELECT COUNT(*) FROM pragma_table_info('panes') WHERE name = 'label'")?
        .query_row([], |row| row.get::<_, i64>(0))
        .map(|c| c > 0)
        .unwrap_or(false);

    if !has_label {
        conn.execute_batch(
            "
            ALTER TABLE panes ADD COLUMN label TEXT;
            ALTER TABLE panes ADD COLUMN title TEXT;
            ALTER TABLE panes ADD COLUMN task_id TEXT;
            ",
        )?;
    }

    // Migration 9: Remove CHECK constraint on panes.pane_type (recreate table).
    // The old constraint rejects newer pane types (e.g. log_dashboard), which
    // made save_workspace fail silently and panes resurrect with stale types
    // after a restart.
    let panes_sql: String = conn
        .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='panes'")?
        .query_row([], |row| row.get::<_, String>(0))
        .unwrap_or_default();

    if panes_sql.contains("CHECK") {
        conn.execute_batch(
            "
            DROP TABLE IF EXISTS panes_new;
            CREATE TABLE panes_new (
                id TEXT PRIMARY KEY,
                workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
                pane_type TEXT NOT NULL,
                working_directory TEXT,
                startup_command TEXT,
                auto_launch INTEGER NOT NULL DEFAULT 0,
                env_vars_json TEXT,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                label TEXT,
                title TEXT,
                task_id TEXT
            );
            INSERT INTO panes_new (id, workspace_id, pane_type, working_directory, startup_command, auto_launch, env_vars_json, created_at, label, title, task_id)
                SELECT id, workspace_id, pane_type, working_directory, startup_command, auto_launch, env_vars_json, created_at, label, title, task_id FROM panes;
            DROP TABLE panes;
            ALTER TABLE panes_new RENAME TO panes;
            CREATE INDEX IF NOT EXISTS idx_panes_workspace ON panes(workspace_id);
            "
        )?;
    }

    Ok(())
}

/// Creates missing tables and applies migrations, all or nothing.
fn prepare(conn: &mut Connection, only_instance: bool) -> SqliteResult<()> {
    // Migrations rebuild tables. With foreign keys on, dropping the old copy would
    // delete or unlink every row in other tables that refers to it. The pragma has
    // no effect inside a transaction, so it brackets this one.
    conn.pragma_update(None, "foreign_keys", false)?;
    let tx = conn.transaction()?;
    create_tables(&tx)?;
    create_log_dashboard_tables(&tx)?;
    run_migrations(&tx)?;
    if only_instance {
        fail_interrupted_runs(&tx)?;
    }
    tx.commit()?;
    conn.pragma_update(None, "foreign_keys", true)
}

/// Agents end with the app, so a run still marked active at startup was cut off. A paused
/// run that waited between two steps lost nothing and can still be resumed.
fn fail_interrupted_runs(conn: &Connection) -> SqliteResult<()> {
    conn.execute_batch(
        "
        CREATE TEMP TABLE cut_runs AS SELECT id FROM swarm_runs
            WHERE status NOT IN ('Completed', 'Failed', 'Paused')
               OR id IN (SELECT swarm_run_id FROM swarm_agents WHERE status IN ('pending', 'running'));
        UPDATE swarm_agents SET status = 'cancelled', completed_at = datetime('now')
            WHERE status IN ('pending', 'running');
        UPDATE workflow_steps SET status = CASE status WHEN 'running' THEN 'failed' ELSE 'skipped' END
            WHERE status IN ('pending', 'running') AND swarm_run_id IN (SELECT id FROM cut_runs);
        UPDATE swarm_runs SET status = 'Failed', current_role = NULL, updated_at = datetime('now')
            WHERE id IN (SELECT id FROM cut_runs);
        DROP TABLE cut_runs;
        ",
    )
}

fn open(db_path: &Path, only_instance: bool) -> SqliteResult<Connection> {
    let mut conn = Connection::open(db_path)?;
    prepare(&mut conn, only_instance)?;
    Ok(conn)
}

/// The file may be fine and only out of reach right now: another instance is using
/// it, the disk is full, or it cannot be written.
fn is_environment_problem(error: &rusqlite::Error) -> bool {
    matches!(
        error.sqlite_error_code(),
        Some(
            ErrorCode::DatabaseBusy
                | ErrorCode::DatabaseLocked
                | ErrorCode::DiskFull
                | ErrorCode::ReadOnly
                | ErrorCode::PermissionDenied
                | ErrorCode::CannotOpen
                | ErrorCode::SystemIoFailure
                | ErrorCode::OutOfMemory
        )
    )
}

/// Opens or creates the SQLite database at the given path.
///
/// A database that cannot be used is renamed to `<name>.broken-<n>` and replaced with
/// an empty one, so the app starts and the old data can still be recovered. Problems
/// with the environment are returned as errors and leave the file alone.
pub fn init_db(db_path: &Path) -> Result<DbInitResult, String> {
    let lock = take_instance_lock(db_path);
    let only_instance = lock.is_some();
    let instance_lock = InstanceLock(lock.map(Mutex::new));

    match open(db_path, only_instance) {
        Ok(connection) => Ok(DbInitResult {
            connection,
            was_recreated: false,
            instance_lock,
        }),
        Err(e) if is_environment_problem(&e) => Err(format!("Failed to open database: {e}")),
        Err(e) => {
            let backup = set_aside(db_path)
                .map_err(|io| format!("Database is unusable ({e}) and cannot be moved: {io}"))?;
            eprintln!("Database is unusable ({e}), moved to {}", backup.display());
            let connection = open(db_path, only_instance)
                .map_err(|e| format!("Failed to create fresh database: {e}"))?;
            Ok(DbInitResult {
                connection,
                was_recreated: true,
                instance_lock,
            })
        }
    }
}

/// Renames the database, with its journal files, to the first free backup name.
fn set_aside(db_path: &Path) -> std::io::Result<PathBuf> {
    let with_suffix = |path: &Path, suffix: &str| {
        let mut name = path.as_os_str().to_owned();
        name.push(suffix);
        PathBuf::from(name)
    };
    let mut attempt = 1;
    let backup = loop {
        let candidate = with_suffix(db_path, &format!(".broken-{attempt}"));
        if !candidate.exists() {
            break candidate;
        }
        attempt += 1;
    };
    std::fs::rename(db_path, &backup)?;
    for suffix in ["-journal", "-wal", "-shm"] {
        let journal = with_suffix(db_path, suffix);
        if journal.exists() {
            std::fs::rename(&journal, with_suffix(&backup, suffix))?;
        }
    }
    Ok(backup)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_init_db_creates_tables() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("test.db");

        let result = init_db(&db_path).unwrap();
        assert!(!result.was_recreated);

        // Verify tables exist by querying them
        let count: i64 = result
            .connection
            .query_row("SELECT COUNT(*) FROM workspaces", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 0);

        let count: i64 = result
            .connection
            .query_row("SELECT COUNT(*) FROM panes", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 0);

        let count: i64 = result
            .connection
            .query_row("SELECT COUNT(*) FROM settings", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 0);

        let count: i64 = result
            .connection
            .query_row("SELECT COUNT(*) FROM keybindings", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 0);

        let count: i64 = result
            .connection
            .query_row("SELECT COUNT(*) FROM themes", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 0);
    }

    #[test]
    fn test_init_db_recreates_on_corrupt() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("corrupt.db");

        // Write garbage to simulate corruption
        std::fs::write(&db_path, b"this is not a valid sqlite database").unwrap();

        let result = init_db(&db_path).unwrap();
        assert!(result.was_recreated);

        // Should still work
        let count: i64 = result
            .connection
            .query_row("SELECT COUNT(*) FROM workspaces", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 0);
    }

    #[test]
    fn test_init_db_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("test.db");

        // First init
        let r1 = init_db(&db_path).unwrap();
        assert!(!r1.was_recreated);
        drop(r1);

        // Second init on same file should succeed without recreating
        let r2 = init_db(&db_path).unwrap();
        assert!(!r2.was_recreated);
    }

    fn count(conn: &Connection, table: &str) -> i64 {
        conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .unwrap()
    }

    fn workspace(id: &str, pane_ids: &[&str]) -> WorkspaceConfig {
        WorkspaceConfig {
            id: id.into(),
            name: id.into(),
            tab_color: None,
            tab_order: 0,
            layout_json: "{}".into(),
            is_active: false,
            board_columns_json: None,
            panes: pane_ids
                .iter()
                .map(|pane_id| PaneConfig {
                    id: (*pane_id).into(),
                    workspace_id: id.into(),
                    pane_type: "terminal".into(),
                    working_directory: Some("/tmp".into()),
                    startup_command: None,
                    auto_launch: false,
                    env_vars: Default::default(),
                    label: None,
                    title: None,
                    task_id: None,
                })
                .collect(),
        }
    }

    fn pane_ids(conn: &Connection, workspace_id: &str) -> Vec<String> {
        read_workspaces(conn)
            .unwrap()
            .into_iter()
            .filter(|w| w.id == workspace_id)
            .flat_map(|w| w.panes.into_iter().map(|p| p.id))
            .collect()
    }

    /// The schema from before v0.1.0: CHECK constraints and a required swarm_runs.task_id.
    const FIRST_SCHEMA: &str = "
        PRAGMA foreign_keys = ON;
        CREATE TABLE workspaces (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, tab_color TEXT,
            tab_order INTEGER NOT NULL DEFAULT 0, layout_json TEXT NOT NULL,
            is_active INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE panes (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            pane_type TEXT NOT NULL CHECK(pane_type IN ('terminal', 'code_viewer')),
            working_directory TEXT, startup_command TEXT,
            auto_launch INTEGER NOT NULL DEFAULT 0, env_vars_json TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE tasks (
            id TEXT PRIMARY KEY, project_path TEXT NOT NULL, title TEXT NOT NULL,
            description TEXT, status TEXT NOT NULL CHECK(status IN ('todo', 'done')),
            linked_files_json TEXT NOT NULL DEFAULT '[]',
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE agent_presets (
            id TEXT PRIMARY KEY, name TEXT NOT NULL,
            role TEXT NOT NULL CHECK(role IN ('Builder', 'Reviewer')),
            cli_command_template TEXT NOT NULL
        );
        CREATE TABLE swarm_runs (
            id TEXT PRIMARY KEY,
            task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
            project_path TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('Running', 'Completed')),
            current_role TEXT,
            started_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE mailbox_messages (
            id TEXT PRIMARY KEY,
            swarm_run_id TEXT NOT NULL REFERENCES swarm_runs(id) ON DELETE CASCADE,
            sender_role TEXT NOT NULL, content TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO workspaces (id, name, layout_json) VALUES ('w', 'Work', '{}');
        INSERT INTO panes (id, workspace_id, pane_type) VALUES ('p', 'w', 'terminal');
        INSERT INTO tasks (id, project_path, title, status) VALUES ('t', '/repo', 'Task', 'todo');
        INSERT INTO agent_presets VALUES ('mine', 'Mine', 'Builder', 'echo');
        INSERT INTO swarm_runs (id, task_id, project_path, status) VALUES ('r', 't', '/repo', 'Completed');
        INSERT INTO mailbox_messages (id, swarm_run_id, sender_role, content) VALUES ('m', 'r', 'Builder', 'hi');
    ";

    #[test]
    fn migrating_the_first_schema_keeps_every_row_and_link() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("old.db");
        let old = Connection::open(&db_path).unwrap();
        old.execute_batch(FIRST_SCHEMA).unwrap();
        // Left behind by a version that crashed half way through a migration.
        old.execute_batch("CREATE TABLE panes_new (id TEXT)")
            .unwrap();
        drop(old);

        let result = init_db(&db_path).unwrap();

        assert!(!result.was_recreated);
        let conn = result.connection;
        assert_eq!(count(&conn, "mailbox_messages"), 1);
        let task_id: Option<String> = conn
            .query_row("SELECT task_id FROM swarm_runs", [], |row| row.get(0))
            .unwrap();
        assert_eq!(task_id.as_deref(), Some("t"));
        assert_eq!(pane_ids(&conn, "w"), ["p"]);
        let broken_links = conn
            .prepare("PRAGMA foreign_key_check")
            .unwrap()
            .exists([])
            .unwrap();
        assert!(!broken_links);
        let enforced: bool = conn
            .pragma_query_value(None, "foreign_keys", |row| row.get(0))
            .unwrap();
        assert!(enforced);
        conn.execute(
            "UPDATE panes SET pane_type = 'log_dashboard' WHERE id = 'p'",
            [],
        )
        .expect("old pane type constraint is gone");
    }

    #[test]
    fn a_failed_migration_changes_nothing_and_the_data_is_set_aside() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("turbine.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(FIRST_SCHEMA).unwrap();
        conn.execute_batch("ALTER TABLE panes DROP COLUMN env_vars_json")
            .unwrap();
        drop(conn);

        let result = init_db(&db_path).unwrap();

        assert!(result.was_recreated);
        assert_eq!(count(&result.connection, "workspaces"), 0);
        let backup = Connection::open(dir.path().join("turbine.db.broken-1")).unwrap();
        assert_eq!(count(&backup, "workspaces"), 1);
        assert_eq!(count(&backup, "mailbox_messages"), 1);
        let sql: String = backup
            .query_row(
                "SELECT sql FROM sqlite_master WHERE name = 'tasks'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(
            sql.contains("CHECK"),
            "migrations before the failing one were kept"
        );
    }

    #[test]
    fn unusable_databases_never_overwrite_an_earlier_backup() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("turbine.db");
        for content in ["first broken file", "second broken file"] {
            std::fs::write(&db_path, content).unwrap();
            assert!(init_db(&db_path).unwrap().was_recreated);
        }
        let backup =
            |n: u8| std::fs::read_to_string(dir.path().join(format!("turbine.db.broken-{n}")));
        assert_eq!(backup(1).unwrap(), "first broken file");
        assert_eq!(backup(2).unwrap(), "second broken file");
    }

    #[test]
    fn a_locked_database_is_an_error_and_stays_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("turbine.db");
        let conn = init_db(&db_path).unwrap().connection;
        conn.execute_batch("INSERT INTO settings VALUES ('theme', 'x'); BEGIN EXCLUSIVE;")
            .unwrap();

        assert!(init_db(&db_path).is_err());

        conn.execute_batch("COMMIT").unwrap();
        assert_eq!(count(&conn, "settings"), 1);
        assert!(!dir.path().join("turbine.db.broken-1").exists());
    }

    #[test]
    fn deleted_default_presets_stay_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("test.db");
        let conn = init_db(&db_path).unwrap().connection;
        assert_eq!(count(&conn, "agent_presets"), 3);
        conn.execute("DELETE FROM agent_presets WHERE id = 'default_gemini'", [])
            .unwrap();
        drop(conn);

        let conn = init_db(&db_path).unwrap().connection;
        assert_eq!(count(&conn, "agent_presets"), 2);
    }

    #[test]
    fn runs_cut_off_by_closing_the_app_are_failed_at_the_next_start() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("test.db");
        let conn = init_db(&db_path).unwrap().connection;
        conn.execute_batch(
            "
            INSERT INTO swarm_runs (id, project_path, status) VALUES
                ('cut', '/r', 'Running'), ('paused', '/r', 'Paused'), ('done', '/r', 'Completed');
            INSERT INTO swarm_agents (id, swarm_run_id, pane_id, role, command, status) VALUES
                ('a1', 'cut', 'p1', 'Builder', 'x', 'completed'), ('a2', 'cut', 'p2', 'Builder', 'x', 'running');
            INSERT INTO workflow_steps (id, swarm_run_id, step_order, preset_id, status) VALUES
                ('s1', 'cut', 0, 'default_claude', 'completed'),
                ('s2', 'cut', 1, 'default_claude', 'running'),
                ('s3', 'cut', 2, 'default_claude', 'pending'),
                ('s4', 'paused', 0, 'default_claude', 'pending');
            ",
        )
        .unwrap();
        drop(conn);

        let conn = init_db(&db_path).unwrap().connection;
        let statuses = |table: &str| -> Vec<String> {
            conn.prepare(&format!("SELECT status FROM {table} ORDER BY id"))
                .unwrap()
                .query_map([], |row| row.get(0))
                .unwrap()
                .collect::<SqliteResult<_>>()
                .unwrap()
        };
        assert_eq!(statuses("swarm_runs"), ["Failed", "Completed", "Paused"]);
        assert_eq!(statuses("swarm_agents"), ["completed", "cancelled"]);
        assert_eq!(
            statuses("workflow_steps"),
            ["completed", "failed", "skipped", "pending"]
        );
    }

    #[test]
    fn a_second_instance_leaves_the_runs_of_the_first_one_alone() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("test.db");
        let first = init_db(&db_path).unwrap();
        first
            .connection
            .execute_batch(
                "INSERT INTO swarm_runs (id, project_path, status) VALUES ('r', '/r', 'Running')",
            )
            .unwrap();
        let status = |conn: &Connection| -> String {
            conn.query_row("SELECT status FROM swarm_runs", [], |row| row.get(0))
                .unwrap()
        };

        let second = init_db(&db_path).unwrap();
        assert_eq!(status(&second.connection), "Running");

        drop((first, second));
        assert_eq!(status(&init_db(&db_path).unwrap().connection), "Failed");
    }

    #[test]
    fn a_pane_moved_to_another_workspace_can_be_saved_in_either_order() {
        for new_workspace_first in [true, false] {
            let mut conn = init_db(Path::new(":memory:")).unwrap().connection;
            store_workspace(&mut conn, &workspace("old", &["a", "b"])).unwrap();

            let mut saves = [workspace("new", &["b"]), workspace("old", &["a"])];
            if !new_workspace_first {
                saves.reverse();
            }
            for save in &saves {
                store_workspace(&mut conn, save).unwrap();
            }

            assert_eq!(pane_ids(&conn, "old"), ["a"]);
            assert_eq!(pane_ids(&conn, "new"), ["b"]);
        }
    }

    #[test]
    fn a_workspace_that_fails_to_save_keeps_its_previous_state() {
        let mut conn = init_db(Path::new(":memory:")).unwrap().connection;
        store_workspace(&mut conn, &workspace("w", &["a", "b"])).unwrap();
        conn.execute_batch(
            "CREATE TRIGGER refuse BEFORE INSERT ON panes WHEN NEW.id = 'bad'
             BEGIN SELECT RAISE(ABORT, 'refused'); END;",
        )
        .unwrap();

        let mut changed = workspace("w", &["a", "bad"]);
        changed.name = "renamed".into();
        assert!(store_workspace(&mut conn, &changed).is_err());

        assert_eq!(pane_ids(&conn, "w"), ["a", "b"]);
        assert_eq!(read_workspaces(&conn).unwrap()[0].name, "w");
    }

    // -----------------------------------------------------------------------
    // Property-based tests (proptest)
    // -----------------------------------------------------------------------

    use crate::commands::{
        read_settings, read_themes, read_workspaces, store_settings, store_theme, store_workspace,
    };
    use crate::types::{AppSettings, CustomThemeRecord, PaneConfig, WorkspaceConfig};
    use proptest::prelude::*;
    use std::collections::HashMap;

    const PANE_TYPES: &[&str] = &[
        "home",
        "terminal",
        "code_viewer",
        "media_viewer",
        "task_board",
        "diff_viewer",
        "swarm_panel",
        "log_dashboard",
    ];

    /// Helper: create a fresh in-memory database with all tables.
    fn fresh_db() -> rusqlite::Connection {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("prop.db");
        let result = init_db(&db_path).unwrap();
        // We need to keep the tempdir alive, but since Connection owns the
        // file handle we can leak the dir (tests are short-lived).
        std::mem::forget(dir);
        result.connection
    }

    // -- Proptest strategies ------------------------------------------------

    /// Strategy for a non-empty alphanumeric string (safe for SQL TEXT).
    fn arb_safe_string() -> impl Strategy<Value = String> {
        "[a-zA-Z0-9_]{1,30}"
    }

    /// Strategy for optional safe string.
    fn arb_opt_string() -> impl Strategy<Value = Option<String>> {
        prop::option::of(arb_safe_string())
    }

    /// Strategy for a valid pane_type.
    fn arb_pane_type() -> impl Strategy<Value = String> {
        prop::sample::select(PANE_TYPES).prop_map(|s| s.to_string())
    }

    /// Strategy for a small HashMap<String, String> (env vars).
    fn arb_env_vars() -> impl Strategy<Value = HashMap<String, String>> {
        prop::collection::hash_map(arb_safe_string(), arb_safe_string(), 0..5)
    }

    /// Strategy for a PaneConfig tied to a given workspace_id.
    fn arb_pane_config(workspace_id: String) -> impl Strategy<Value = PaneConfig> {
        (
            arb_safe_string(), // id
            arb_pane_type(),   // pane_type
            arb_opt_string(),  // working_directory
            arb_opt_string(),  // startup_command
            any::<bool>(),     // auto_launch
            arb_env_vars(),    // env_vars
            arb_opt_string(),  // label
            arb_opt_string(),  // title
            arb_opt_string(),  // task_id
        )
            .prop_map(
                move |(id, pane_type, wd, cmd, auto_launch, env_vars, label, title, task_id)| {
                    PaneConfig {
                        id,
                        workspace_id: workspace_id.clone(),
                        pane_type,
                        working_directory: wd,
                        startup_command: cmd,
                        auto_launch,
                        env_vars,
                        label,
                        title,
                        task_id,
                    }
                },
            )
    }

    /// Strategy for a WorkspaceConfig with 0..8 panes.
    fn arb_workspace() -> impl Strategy<Value = WorkspaceConfig> {
        arb_safe_string().prop_flat_map(|ws_id| {
            (
                Just(ws_id.clone()),
                arb_safe_string(), // name
                arb_opt_string(),  // tab_color
                0..100i32,         // tab_order
                arb_safe_string(), // layout_json (opaque JSON blob)
                any::<bool>(),     // is_active
                arb_opt_string(),  // board_columns_json
                prop::collection::vec(arb_pane_config(ws_id), 0..8),
            )
                .prop_map(
                    |(
                        id,
                        name,
                        tab_color,
                        tab_order,
                        layout_json,
                        is_active,
                        board_columns_json,
                        mut panes,
                    )| {
                        // Ensure pane IDs are unique (proptest may generate duplicates)
                        let mut seen = std::collections::HashSet::new();
                        for (i, pane) in panes.iter_mut().enumerate() {
                            if !seen.insert(pane.id.clone()) {
                                pane.id = format!("{}_{}", pane.id, i);
                            }
                        }
                        WorkspaceConfig {
                            id,
                            name,
                            tab_color,
                            tab_order,
                            layout_json,
                            is_active,
                            board_columns_json,
                            panes,
                        }
                    },
                )
        })
    }

    /// Strategy for an AppSettings.
    fn arb_settings() -> impl Strategy<Value = AppSettings> {
        (
            arb_safe_string(),                                                      // theme
            arb_opt_string(),                                                       // default_shell
            0..10000u64,  // agent_launch_delay
            1..100000u32, // terminal_scrollback_lines
            prop::collection::hash_map(arb_safe_string(), arb_safe_string(), 0..5), // custom_keybindings
            any::<bool>(), // auto_update_enabled
        )
            .prop_map(
                |(theme, default_shell, delay, scrollback, keybindings, auto_update_enabled)| {
                    AppSettings {
                        theme,
                        default_shell,
                        agent_launch_delay: delay,
                        terminal_scrollback_lines: scrollback,
                        custom_keybindings: keybindings,
                        auto_update_enabled,
                    }
                },
            )
    }

    /// Strategy for a CustomThemeRecord with a valid JSON object as theme_json.
    fn arb_theme() -> impl Strategy<Value = CustomThemeRecord> {
        (
            arb_safe_string(), // id
            arb_safe_string(), // name
            // Generate a random JSON object with a few keys
            prop::collection::hash_map(arb_safe_string(), arb_safe_string(), 1..8),
        )
            .prop_map(|(id, name, map)| {
                let theme_json = serde_json::to_string(&map).unwrap();
                CustomThemeRecord {
                    id,
                    name,
                    theme_json,
                }
            })
    }

    // -- Property tests -----------------------------------------------------

    proptest! {
        /// Property 1: Workspace persistence round-trip.
        /// Save a random WorkspaceConfig via SQL, load it back, and verify all
        /// fields (including every pane and its env_vars) are identical.
        #[test]
        fn prop_workspace_roundtrip(ws in arb_workspace()) {
            let mut conn = fresh_db();
            store_workspace(&mut conn, &ws).unwrap();

            let loaded = read_workspaces(&conn).unwrap();
            prop_assert_eq!(loaded.len(), 1);

            let got = &loaded[0];
            prop_assert_eq!(&got.id, &ws.id);
            prop_assert_eq!(&got.name, &ws.name);
            prop_assert_eq!(&got.tab_color, &ws.tab_color);
            prop_assert_eq!(got.tab_order, ws.tab_order);
            prop_assert_eq!(&got.layout_json, &ws.layout_json);
            prop_assert_eq!(got.is_active, ws.is_active);
            prop_assert_eq!(&got.board_columns_json, &ws.board_columns_json);
            prop_assert_eq!(got.panes.len(), ws.panes.len());

            // Sort panes by id for deterministic comparison (SQL order may vary)
            let mut expected_panes = ws.panes.clone();
            expected_panes.sort_by(|a, b| a.id.cmp(&b.id));
            let mut actual_panes = got.panes.clone();
            actual_panes.sort_by(|a, b| a.id.cmp(&b.id));

            for (exp, act) in expected_panes.iter().zip(actual_panes.iter()) {
                prop_assert_eq!(&act.id, &exp.id);
                prop_assert_eq!(&act.workspace_id, &exp.workspace_id);
                prop_assert_eq!(&act.pane_type, &exp.pane_type);
                prop_assert_eq!(&act.working_directory, &exp.working_directory);
                prop_assert_eq!(&act.startup_command, &exp.startup_command);
                prop_assert_eq!(act.auto_launch, exp.auto_launch);
                prop_assert_eq!(&act.env_vars, &exp.env_vars);
            }
        }

        /// Property 26: Theme JSON round-trip.
        /// Save a random custom theme, load it back, verify all fields match.
        #[test]
        fn prop_theme_roundtrip(theme in arb_theme()) {
            let conn = fresh_db();
            store_theme(&conn, &theme).unwrap();

            let loaded = read_themes(&conn).unwrap();
            prop_assert_eq!(loaded.len(), 1);

            let got = &loaded[0];
            prop_assert_eq!(&got.id, &theme.id);
            prop_assert_eq!(&got.name, &theme.name);
            prop_assert_eq!(&got.theme_json, &theme.theme_json);

            // Also verify the JSON round-trips through serde_json
            let original: serde_json::Value =
                serde_json::from_str(&theme.theme_json).unwrap();
            let loaded_val: serde_json::Value =
                serde_json::from_str(&got.theme_json).unwrap();
            prop_assert_eq!(original, loaded_val);
        }

        /// Property: Settings round-trip.
        /// Save random AppSettings, load them back, verify equivalence.
        /// Note: empty default_shell is stored as "" which loads back as None.
        #[test]
        fn prop_settings_roundtrip(settings in arb_settings()) {
            let mut conn = fresh_db();
            store_settings(&mut conn, settings.clone()).unwrap();

            let got = read_settings(&conn).unwrap();

            prop_assert_eq!(&got.theme, &settings.theme);
            // An empty default_shell saves as "" and loads as None (filter)
            let expected_shell = settings.default_shell.as_ref().filter(|s| !s.is_empty()).cloned();
            prop_assert_eq!(&got.default_shell, &expected_shell);
            prop_assert_eq!(got.agent_launch_delay, settings.agent_launch_delay);
            prop_assert_eq!(
                got.terminal_scrollback_lines,
                settings.terminal_scrollback_lines
            );
            prop_assert_eq!(&got.custom_keybindings, &settings.custom_keybindings);
            prop_assert_eq!(got.auto_update_enabled, settings.auto_update_enabled);
        }

        /// Property: Migration idempotence.
        /// Running init_db twice on the same file produces no errors and
        /// preserves data inserted between the two calls.
        #[test]
        fn prop_migration_idempotence(ws in arb_workspace()) {
            let dir = tempfile::tempdir().unwrap();
            let db_path = dir.path().join("idem.db");

            // First init + insert data
            let mut r1 = init_db(&db_path).unwrap();
            prop_assert!(!r1.was_recreated);
            store_workspace(&mut r1.connection, &ws).unwrap();
            drop(r1);

            // Second init on the same file
            let r2 = init_db(&db_path).unwrap();
            prop_assert!(!r2.was_recreated);

            // Data must still be present
            let loaded = read_workspaces(&r2.connection).unwrap();
            prop_assert_eq!(loaded.len(), 1);
            prop_assert_eq!(&loaded[0].id, &ws.id);
            prop_assert_eq!(&loaded[0].name, &ws.name);
            prop_assert_eq!(loaded[0].panes.len(), ws.panes.len());
        }

        /// Property: Workspace delete cascade.
        /// Creating a workspace with panes then deleting the workspace must
        /// also remove all associated panes (ON DELETE CASCADE).
        #[test]
        fn prop_workspace_delete_cascade(ws in arb_workspace()) {
            let mut conn = fresh_db();
            store_workspace(&mut conn, &ws).unwrap();

            // Verify panes exist
            let pane_count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM panes WHERE workspace_id = ?1",
                    rusqlite::params![ws.id],
                    |row| row.get(0),
                )
                .unwrap();
            prop_assert_eq!(pane_count as usize, ws.panes.len());

            // Delete workspace
            conn.execute(
                "DELETE FROM workspaces WHERE id = ?1",
                rusqlite::params![ws.id],
            )
            .unwrap();

            // Workspace gone
            let ws_count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM workspaces WHERE id = ?1",
                    rusqlite::params![ws.id],
                    |row| row.get(0),
                )
                .unwrap();
            prop_assert_eq!(ws_count, 0);

            // Panes must also be gone (CASCADE)
            let remaining: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM panes WHERE workspace_id = ?1",
                    rusqlite::params![ws.id],
                    |row| row.get(0),
                )
                .unwrap();
            prop_assert_eq!(remaining, 0);
        }
    }
}
