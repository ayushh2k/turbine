//! Swarm orchestration engine.
//!
//! Records what happened to a run's agents, decides which workflow steps can still
//! run, starts the ones that are ready and finishes the run when none are left.
//! Runs without steps (a single agent) go through the same path.

use rusqlite::{Connection, OptionalExtension};
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use tauri::State;

use crate::pty_manager::PtyManager;
use crate::types::{SwarmAgent, WorkflowStep};

type DbState = Mutex<Connection>;

fn is_live(status: &str) -> bool {
    matches!(status, "pending" | "running")
}

/// Without an exit code nobody knows how the agent ended, so it is not a success.
fn status_for_exit(exit_code: Option<i32>) -> &'static str {
    match exit_code {
        Some(0) => "completed",
        Some(_) => "failed",
        None => "cancelled",
    }
}

fn dependencies(step: &WorkflowStep) -> Vec<String> {
    serde_json::from_str(&step.depends_on_json).unwrap_or_default()
}

fn load_steps(conn: &Connection, run_id: &str) -> Result<Vec<WorkflowStep>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, swarm_run_id, step_order, preset_id, prompt_override, depends_on_json, status, agent_id
             FROM workflow_steps WHERE swarm_run_id = ?1 ORDER BY step_order ASC",
        )
        .map_err(|e| e.to_string())?;

    let steps = stmt
        .query_map(rusqlite::params![run_id], |row| {
            Ok(WorkflowStep {
                id: row.get(0)?,
                swarm_run_id: row.get(1)?,
                step_order: row.get(2)?,
                preset_id: row.get(3)?,
                prompt_override: row.get(4)?,
                depends_on_json: row.get(5)?,
                status: row.get(6)?,
                agent_id: row.get(7)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(steps)
}

/// Find workflow steps that are ready to execute:
/// - status == "pending"
/// - all dependencies are in "completed" status
fn evaluate_ready_steps(conn: &Connection, run_id: &str) -> Result<Vec<WorkflowStep>, String> {
    let steps = load_steps(conn, run_id)?;
    let completed: HashSet<String> = steps
        .iter()
        .filter(|step| step.status == "completed")
        .map(|step| step.id.clone())
        .collect();

    Ok(steps
        .into_iter()
        .filter(|step| step.status == "pending")
        .filter(|step| dependencies(step).iter().all(|dep| completed.contains(dep)))
        .collect())
}

/// Mark pending steps as skipped when something they depend on can never complete,
/// then the steps that depend on those, until nothing changes.
fn skip_blocked_steps(conn: &Connection, steps: &mut [WorkflowStep]) -> Result<(), String> {
    loop {
        let hopeful: HashSet<String> = steps
            .iter()
            .filter(|step| is_live(&step.status) || step.status == "completed")
            .map(|step| step.id.clone())
            .collect();

        let mut changed = false;
        for step in steps.iter_mut().filter(|step| step.status == "pending") {
            if dependencies(step).iter().all(|dep| hopeful.contains(dep)) {
                continue;
            }
            conn.execute(
                "UPDATE workflow_steps SET status = 'skipped' WHERE id = ?1",
                rusqlite::params![step.id],
            )
            .map_err(|e| e.to_string())?;
            step.status = "skipped".to_string();
            changed = true;
        }
        if !changed {
            return Ok(());
        }
    }
}

/// The agent statuses that decide a run without steps. An agent that was restarted
/// is represented by its replacement, which has the same preset.
fn deciding_agent_statuses(conn: &Connection, run_id: &str) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT a.status FROM swarm_agents a
             WHERE a.swarm_run_id = ?1
               AND (a.status IN ('pending', 'running') OR NOT EXISTS (
                   SELECT 1 FROM swarm_agents b
                   WHERE b.swarm_run_id = a.swarm_run_id
                     AND b.preset_id = a.preset_id
                     AND b.rowid > a.rowid))",
        )
        .map_err(|e| e.to_string())?;
    let statuses = stmt
        .query_map(rusqlite::params![run_id], |row| row.get(0))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<String>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(statuses)
}

/// Bring a run in line with its steps after any of them changed: skip what can no
/// longer run, then finish the run if nothing is left to do.
fn settle_run(conn: &Connection, run_id: &str) -> Result<(), String> {
    let mut steps = load_steps(conn, run_id)?;
    skip_blocked_steps(conn, &mut steps)?;

    let statuses: Vec<String> = if steps.is_empty() {
        deciding_agent_statuses(conn, run_id)?
    } else {
        steps.into_iter().map(|step| step.status).collect()
    };
    if statuses.is_empty() || statuses.iter().any(|status| is_live(status)) {
        return Ok(());
    }

    let final_status = if statuses.iter().all(|status| status == "completed") {
        "Completed"
    } else {
        "Failed"
    };
    conn.execute(
        "UPDATE swarm_runs SET status = ?1, current_role = NULL, updated_at = datetime('now')
         WHERE id = ?2 AND status <> ?1",
        rusqlite::params![final_status, run_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Record how an agent ended, for the agent and for the step it worked on.
fn finish_agent(
    conn: &Connection,
    agent_id: &str,
    status: &str,
    exit_code: Option<i32>,
    output_summary: Option<&str>,
) -> Result<(), String> {
    conn.execute(
        "UPDATE swarm_agents
         SET status = ?1, exit_code = ?2, output_summary = ?3, completed_at = datetime('now')
         WHERE id = ?4",
        rusqlite::params![status, exit_code, output_summary, agent_id],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "UPDATE workflow_steps SET status = ?1 WHERE agent_id = ?2",
        rusqlite::params![status, agent_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Record a new running agent, link it to its workflow step if it has one, and show
/// the run as running. A paused run stays paused.
pub fn start_agent(
    conn: &Connection,
    run_id: &str,
    preset_id: Option<&str>,
    role: &str,
    command: &str,
    step_id: Option<&str>,
) -> Result<SwarmAgent, String> {
    let agent_id = uuid::Uuid::new_v4().to_string();
    // The agent id keeps a restarted step from landing in the pane of its first try.
    let pane_id = format!(
        "swarm-{}-{}-{}",
        &run_id[..8.min(run_id.len())],
        role.to_lowercase(),
        &agent_id[..8]
    );

    conn.execute(
        "INSERT INTO swarm_agents (id, swarm_run_id, preset_id, pane_id, role, command, status, started_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'running', datetime('now'))",
        rusqlite::params![agent_id, run_id, preset_id, pane_id, role, command],
    )
    .map_err(|e| e.to_string())?;

    if let Some(step_id) = step_id {
        conn.execute(
            "UPDATE workflow_steps SET status = 'running', agent_id = ?1 WHERE id = ?2",
            rusqlite::params![agent_id, step_id],
        )
        .map_err(|e| e.to_string())?;
    }

    conn.execute(
        "UPDATE swarm_runs
         SET status = CASE status WHEN 'Paused' THEN status ELSE 'Running' END,
             current_role = ?1, updated_at = datetime('now')
         WHERE id = ?2",
        rusqlite::params![role, run_id],
    )
    .map_err(|e| e.to_string())?;

    Ok(SwarmAgent {
        id: agent_id,
        swarm_run_id: run_id.to_string(),
        preset_id: preset_id.map(str::to_string),
        pane_id,
        role: role.to_string(),
        command: command.to_string(),
        status: "running".to_string(),
        exit_code: None,
        output_summary: None,
        started_at: None, // DB uses datetime('now')
        completed_at: None,
    })
}

/// The output of whichever dependency of a step finished last.
fn previous_output(conn: &Connection, step: &WorkflowStep) -> Result<String, String> {
    let deps = serde_json::to_string(&dependencies(step)).map_err(|e| e.to_string())?;
    let output: Option<Option<String>> = conn
        .query_row(
            "SELECT a.output_summary FROM workflow_steps s
             JOIN swarm_agents a ON a.id = s.agent_id
             WHERE s.id IN (SELECT value FROM json_each(?1))
             ORDER BY a.completed_at DESC, a.rowid DESC
             LIMIT 1",
            rusqlite::params![deps],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(output.flatten().unwrap_or_default())
}

/// Start an agent for every step that is ready, unless the run is paused or over.
fn launch_ready_steps(conn: &Connection, run_id: &str) -> Result<Vec<SwarmAgent>, String> {
    let run: Option<(String, Option<String>, String)> = conn
        .query_row(
            "SELECT status, prompt, project_path FROM swarm_runs WHERE id = ?1",
            rusqlite::params![run_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((status, run_prompt, run_cwd)) = run else {
        return Ok(vec![]);
    };
    if !matches!(status.as_str(), "Running" | "Initializing") {
        return Ok(vec![]);
    }

    let mut agents = Vec::new();
    for step in evaluate_ready_steps(conn, run_id)? {
        let (preset_template, preset_role): (String, String) = conn
            .query_row(
                "SELECT cli_command_template, role FROM agent_presets WHERE id = ?1",
                rusqlite::params![step.preset_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|e| format!("Preset {} not found: {}", step.preset_id, e))?;

        // Resolve template
        let prompt_str = step
            .prompt_override
            .as_deref()
            .or(run_prompt.as_deref())
            .unwrap_or("");
        let prev_output = previous_output(conn, &step)?;

        let mut vars = HashMap::new();
        vars.insert("prompt", prompt_str);
        vars.insert("cwd", run_cwd.as_str());
        vars.insert("previous_output", prev_output.as_str());
        vars.insert("task.title", prompt_str);
        vars.insert("task.description", "");

        let resolved_command = crate::shell_template::fill(&preset_template, &vars);

        agents.push(start_agent(
            conn,
            run_id,
            Some(&step.preset_id),
            &preset_role,
            &resolved_command,
            Some(&step.id),
        )?);
    }

    Ok(agents)
}

/// Record that an agent exited, then start the steps that were waiting for it.
///
/// An agent that is no longer running keeps its status: whoever ended it recorded it.
pub fn advance_run(
    conn: &mut Connection,
    run_id: &str,
    pane_id: &str,
    exit_code: Option<i32>,
    output_summary: Option<&str>,
) -> Result<Vec<SwarmAgent>, String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let agent_id: Option<String> = tx
        .query_row(
            "SELECT id FROM swarm_agents
             WHERE swarm_run_id = ?1 AND pane_id = ?2 AND status IN ('pending', 'running')",
            rusqlite::params![run_id, pane_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(agent_id) = agent_id {
        let status = status_for_exit(exit_code);
        finish_agent(&tx, &agent_id, status, exit_code, output_summary)?;
    }
    settle_run(&tx, run_id)?;
    tx.commit().map_err(|e| e.to_string())?;

    // Separate, so that a step that fails to start does not undo the record above.
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let agents = launch_ready_steps(&tx, run_id)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(agents)
}

/// Take a run out of pause and start the steps that became ready in the meantime.
pub fn resume_run(conn: &mut Connection, run_id: &str) -> Result<Vec<SwarmAgent>, String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let resumed = tx
        .execute(
            "UPDATE swarm_runs SET status = 'Running', updated_at = datetime('now')
             WHERE id = ?1 AND status = 'Paused'",
            rusqlite::params![run_id],
        )
        .map_err(|e| e.to_string())?;
    if resumed == 0 {
        return Ok(vec![]);
    }
    settle_run(&tx, run_id)?;
    let agents = launch_ready_steps(&tx, run_id)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(agents)
}

/// Id and pane of every agent of a run that has not ended.
fn live_agents(conn: &Connection, run_id: &str) -> Result<Vec<(String, String)>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, pane_id FROM swarm_agents
             WHERE swarm_run_id = ?1 AND status IN ('pending', 'running')",
        )
        .map_err(|e| e.to_string())?;
    let agents = stmt
        .query_map(rusqlite::params![run_id], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(agents)
}

/// End a run: its running agents become cancelled and its waiting steps skipped.
/// Returns the panes whose processes the caller has to end.
pub fn cancel_run(conn: &mut Connection, run_id: &str) -> Result<Vec<String>, String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let live_agents = live_agents(&tx, run_id)?;
    for (agent_id, _) in &live_agents {
        finish_agent(&tx, agent_id, "cancelled", None, None)?;
    }
    tx.execute(
        "UPDATE workflow_steps SET status = 'skipped'
         WHERE swarm_run_id = ?1 AND status IN ('pending', 'running')",
        rusqlite::params![run_id],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE swarm_runs SET status = 'Failed', current_role = NULL, updated_at = datetime('now')
         WHERE id = ?1 AND status <> 'Completed'",
        rusqlite::params![run_id],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(live_agents
        .into_iter()
        .map(|(_, pane_id)| pane_id)
        .collect())
}

/// Cancel one agent, with the step it works on and whatever depends on that step.
/// Returns the pane whose process the caller has to end.
pub fn stop_agent(conn: &mut Connection, agent_id: &str) -> Result<String, String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let (run_id, pane_id, status): (String, String, String) = tx
        .query_row(
            "SELECT swarm_run_id, pane_id, status FROM swarm_agents WHERE id = ?1",
            rusqlite::params![agent_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .map_err(|e| format!("Agent not found: {e}"))?;
    if is_live(&status) {
        finish_agent(&tx, agent_id, "cancelled", None, None)?;
        settle_run(&tx, &run_id)?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(pane_id)
}

/// Replace an agent with a new one that runs the same command on the same step, and
/// give the steps that were skipped because of it another chance.
/// Returns the old agent's pane, whose process the caller has to end, and the new agent.
pub fn restart_agent(
    conn: &mut Connection,
    agent_id: &str,
) -> Result<(String, SwarmAgent), String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let old = tx
        .query_row(
            "SELECT id, swarm_run_id, preset_id, pane_id, role, command, status, exit_code,
                    output_summary, started_at, completed_at
             FROM swarm_agents WHERE id = ?1",
            rusqlite::params![agent_id],
            |row| {
                Ok(SwarmAgent {
                    id: row.get(0)?,
                    swarm_run_id: row.get(1)?,
                    preset_id: row.get(2)?,
                    pane_id: row.get(3)?,
                    role: row.get(4)?,
                    command: row.get(5)?,
                    status: row.get(6)?,
                    exit_code: row.get(7)?,
                    output_summary: row.get(8)?,
                    started_at: row.get(9)?,
                    completed_at: row.get(10)?,
                })
            },
        )
        .map_err(|e| format!("Agent not found: {e}"))?;
    if is_live(&old.status) {
        finish_agent(&tx, &old.id, "cancelled", None, None)?;
    }

    let step_id: Option<String> = tx
        .query_row(
            "SELECT id FROM workflow_steps WHERE agent_id = ?1",
            rusqlite::params![old.id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let agent = start_agent(
        &tx,
        &old.swarm_run_id,
        old.preset_id.as_deref(),
        &old.role,
        &old.command,
        step_id.as_deref(),
    )?;
    if step_id.is_some() {
        tx.execute(
            "UPDATE workflow_steps SET status = 'pending'
             WHERE swarm_run_id = ?1 AND status = 'skipped'",
            rusqlite::params![old.swarm_run_id],
        )
        .map_err(|e| e.to_string())?;
    }
    settle_run(&tx, &old.swarm_run_id)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok((old.pane_id, agent))
}

/// Insert or update the steps of a run. Fails without saving anything when an id is
/// already taken by a step of another run.
pub fn save_steps(conn: &mut Connection, steps: &[WorkflowStep]) -> Result<(), String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    for step in steps {
        let saved = tx
            .execute(
                "INSERT INTO workflow_steps (id, swarm_run_id, step_order, preset_id, prompt_override, depends_on_json, status, agent_id)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(id) DO UPDATE SET
                    step_order = excluded.step_order,
                    preset_id = excluded.preset_id,
                    prompt_override = excluded.prompt_override,
                    depends_on_json = excluded.depends_on_json,
                    status = excluded.status,
                    agent_id = excluded.agent_id
                 WHERE workflow_steps.swarm_run_id = excluded.swarm_run_id",
                rusqlite::params![
                    step.id,
                    step.swarm_run_id,
                    step.step_order,
                    step.preset_id,
                    step.prompt_override,
                    step.depends_on_json,
                    step.status,
                    step.agent_id
                ],
            )
            .map_err(|e| e.to_string())?;
        if saved == 0 {
            return Err(format!("Step {} belongs to another run", step.id));
        }
    }
    tx.commit().map_err(|e| e.to_string())
}

/// Delete an agent preset. Refused while an unfinished run has a step that uses it,
/// because the step is deleted along with the preset.
pub fn delete_preset(conn: &Connection, preset_id: &str) -> Result<(), String> {
    let in_use: bool = conn
        .query_row(
            "SELECT EXISTS (
                 SELECT 1 FROM workflow_steps s JOIN swarm_runs r ON r.id = s.swarm_run_id
                 WHERE s.preset_id = ?1 AND r.status NOT IN ('Completed', 'Failed'))",
            rusqlite::params![preset_id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if in_use {
        return Err(
            "An unfinished workflow uses this agent. Cancel or delete that run first.".to_string(),
        );
    }
    conn.execute(
        "DELETE FROM agent_presets WHERE id = ?1",
        rusqlite::params![preset_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Record a finished agent and spawn agents for the steps that are now ready, or
/// complete the run if none are left.
///
/// Called from the frontend after processing a `pty_exit` event for a swarm agent.
#[tauri::command]
pub fn swarm_advance_run(
    run_id: String,
    completed_agent_pane_id: String,
    exit_code: Option<i32>,
    output_summary: Option<String>,
    db: State<'_, DbState>,
) -> Result<Vec<SwarmAgent>, String> {
    let mut conn = db.lock().map_err(|e| e.to_string())?;
    advance_run(
        &mut conn,
        &run_id,
        &completed_agent_pane_id,
        exit_code,
        output_summary.as_deref(),
    )
}

/// Resume a paused run and return the agents that were started.
#[tauri::command]
pub fn swarm_resume_run(run_id: String, db: State<'_, DbState>) -> Result<Vec<SwarmAgent>, String> {
    let mut conn = db.lock().map_err(|e| e.to_string())?;
    resume_run(&mut conn, &run_id)
}

/// Cancel a run and end the processes of its agents.
#[tauri::command]
pub fn swarm_cancel_run(
    run_id: String,
    db: State<'_, DbState>,
    pty_state: State<'_, PtyManager>,
) -> Result<(), String> {
    let pane_ids = {
        let mut conn = db.lock().map_err(|e| e.to_string())?;
        cancel_run(&mut conn, &run_id)?
    };
    for pane_id in &pane_ids {
        pty_state.kill_by_pane_id(pane_id)?;
    }
    Ok(())
}

/// End an agent if it still runs and return the one that replaces it.
#[tauri::command]
pub fn swarm_restart_agent(
    agent_id: String,
    db: State<'_, DbState>,
    pty_state: State<'_, PtyManager>,
) -> Result<SwarmAgent, String> {
    let (old_pane_id, agent) = {
        let mut conn = db.lock().map_err(|e| e.to_string())?;
        restart_agent(&mut conn, &agent_id)?
    };
    pty_state.kill_by_pane_id(&old_pane_id)?;
    Ok(agent)
}

#[cfg(test)]
mod tests {
    use super::*;

    const RUN: &str = "run-0001";

    /// A database with the app's real schema and one run that has just been created.
    fn db() -> (tempfile::TempDir, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let conn = crate::db::init_db(&dir.path().join("test.db"))
            .unwrap()
            .connection;
        add_run(&conn, RUN);
        (dir, conn)
    }

    fn add_run(conn: &Connection, run_id: &str) {
        conn.execute(
            "INSERT INTO swarm_runs (id, project_path, status, prompt)
             VALUES (?1, '/project', 'Initializing', 'shared prompt')",
            rusqlite::params![run_id],
        )
        .unwrap();
    }

    fn add_preset(conn: &Connection, id: &str, template: &str) {
        conn.execute(
            "INSERT INTO agent_presets (id, name, role, cli_command_template)
             VALUES (?1, ?1, 'Builder', ?2)",
            rusqlite::params![id, template],
        )
        .unwrap();
    }

    fn step_id(order: usize) -> String {
        format!("{RUN}:step-{order}")
    }

    fn step(run_id: &str, order: usize, deps: &[usize]) -> WorkflowStep {
        let id = |i: usize| format!("{run_id}:step-{i}");
        let deps: Vec<String> = deps.iter().map(|&dep| id(dep)).collect();
        WorkflowStep {
            id: id(order),
            swarm_run_id: run_id.to_string(),
            step_order: order as i32,
            preset_id: "default_claude".to_string(),
            prompt_override: None,
            depends_on_json: serde_json::to_string(&deps).unwrap(),
            status: "pending".to_string(),
            agent_id: None,
        }
    }

    /// Saves one step per entry, each given as the positions of its dependencies, and
    /// starts the ones that need nothing.
    fn start_workflow(conn: &mut Connection, steps: &[&[usize]]) -> Vec<SwarmAgent> {
        let steps: Vec<WorkflowStep> = steps
            .iter()
            .enumerate()
            .map(|(order, deps)| step(RUN, order, deps))
            .collect();
        save_steps(conn, &steps).unwrap();
        launch_ready_steps(conn, RUN).unwrap()
    }

    fn start_single_agent(conn: &Connection) -> SwarmAgent {
        start_agent(conn, RUN, Some("default_claude"), "Builder", "work", None).unwrap()
    }

    fn exit(conn: &mut Connection, agent: &SwarmAgent, code: Option<i32>) -> Vec<SwarmAgent> {
        advance_run(conn, RUN, &agent.pane_id, code, None).unwrap()
    }

    fn set_run_status(conn: &Connection, status: &str) {
        conn.execute(
            "UPDATE swarm_runs SET status = ?1 WHERE id = ?2",
            rusqlite::params![status, RUN],
        )
        .unwrap();
    }

    fn run_status(conn: &Connection) -> String {
        conn.query_row(
            "SELECT status FROM swarm_runs WHERE id = ?1",
            rusqlite::params![RUN],
            |row| row.get(0),
        )
        .unwrap()
    }

    fn agent_status(conn: &Connection, agent: &SwarmAgent) -> String {
        conn.query_row(
            "SELECT status FROM swarm_agents WHERE id = ?1",
            rusqlite::params![agent.id],
            |row| row.get(0),
        )
        .unwrap()
    }

    fn step_statuses(conn: &Connection, run_id: &str) -> Vec<String> {
        load_steps(conn, run_id)
            .unwrap()
            .into_iter()
            .map(|step| step.status)
            .collect()
    }

    fn agent_count(conn: &Connection) -> i64 {
        conn.query_row("SELECT COUNT(*) FROM swarm_agents", [], |row| row.get(0))
            .unwrap()
    }

    #[test]
    fn a_chain_runs_step_by_step_until_it_is_completed() {
        let (_dir, mut conn) = db();
        let first = start_workflow(&mut conn, &[&[], &[0]]);
        assert_eq!(first.len(), 1);
        assert_eq!(run_status(&conn), "Running");
        assert_eq!(step_statuses(&conn, RUN), ["running", "pending"]);

        let second = exit(&mut conn, &first[0], Some(0));
        assert_eq!(second.len(), 1);
        assert_eq!(agent_status(&conn, &first[0]), "completed");
        assert_eq!(step_statuses(&conn, RUN), ["completed", "running"]);
        assert_eq!(run_status(&conn), "Running");

        assert!(exit(&mut conn, &second[0], Some(0)).is_empty());
        assert_eq!(step_statuses(&conn, RUN), ["completed", "completed"]);
        assert_eq!(run_status(&conn), "Completed");
    }

    #[test]
    fn parallel_steps_start_together_and_the_next_step_waits_for_both() {
        let (_dir, mut conn) = db();
        let agents = start_workflow(&mut conn, &[&[], &[], &[0, 1]]);
        assert_eq!(agents.len(), 2);

        assert!(exit(&mut conn, &agents[1], Some(0)).is_empty());
        assert_eq!(exit(&mut conn, &agents[0], Some(0)).len(), 1);
        assert_eq!(
            step_statuses(&conn, RUN),
            ["completed", "completed", "running"]
        );
    }

    #[test]
    fn a_failed_step_skips_everything_after_it_and_fails_the_run() {
        let (_dir, mut conn) = db();
        // Step 1 depends on the last step, so one pass in step order is not enough.
        let agents = start_workflow(&mut conn, &[&[], &[3], &[0], &[2]]);

        assert!(exit(&mut conn, &agents[0], Some(1)).is_empty());

        assert_eq!(
            step_statuses(&conn, RUN),
            ["failed", "skipped", "skipped", "skipped"]
        );
        assert_eq!(run_status(&conn), "Failed");
    }

    #[test]
    fn an_independent_branch_runs_to_its_end_after_a_failure() {
        let (_dir, mut conn) = db();
        let agents = start_workflow(&mut conn, &[&[], &[], &[0], &[1]]);

        assert!(exit(&mut conn, &agents[0], Some(1)).is_empty());
        assert_eq!(
            step_statuses(&conn, RUN),
            ["failed", "running", "skipped", "pending"]
        );
        assert_eq!(run_status(&conn), "Running");

        let last = exit(&mut conn, &agents[1], Some(0));
        assert_eq!(last.len(), 1);
        exit(&mut conn, &last[0], Some(0));
        assert_eq!(
            step_statuses(&conn, RUN),
            ["failed", "completed", "skipped", "completed"]
        );
        assert_eq!(run_status(&conn), "Failed");
    }

    #[test]
    fn a_missing_exit_code_is_not_a_success() {
        let (_dir, mut conn) = db();
        let agents = start_workflow(&mut conn, &[&[], &[0]]);

        assert!(exit(&mut conn, &agents[0], None).is_empty());

        assert_eq!(agent_status(&conn, &agents[0]), "cancelled");
        assert_eq!(step_statuses(&conn, RUN), ["cancelled", "skipped"]);
        assert_eq!(run_status(&conn), "Failed");
    }

    #[test]
    fn a_step_whose_dependency_is_gone_is_skipped() {
        let (_dir, mut conn) = db();
        let agents = start_workflow(&mut conn, &[&[], &[7]]);
        exit(&mut conn, &agents[0], Some(0));
        assert_eq!(step_statuses(&conn, RUN), ["completed", "skipped"]);
        assert_eq!(run_status(&conn), "Failed");
    }

    #[cfg(unix)]
    fn shell(command: &str) -> String {
        let out = std::process::Command::new("/bin/sh")
            .args(["-c", command])
            .output()
            .unwrap();
        String::from_utf8(out.stdout).unwrap()
    }

    #[cfg(unix)]
    #[test]
    fn a_step_gets_the_prompt_the_directory_and_the_output_before_it() {
        let (_dir, mut conn) = db();
        add_preset(
            &conn,
            "echo",
            "printf %s \"[{{prompt}}][{{cwd}}][{{previous_output}}]\"",
        );
        let mut first = step(RUN, 0, &[]);
        first.preset_id = "echo".to_string();
        let mut second = step(RUN, 1, &[0]);
        second.preset_id = "echo".to_string();
        second.prompt_override = Some("own prompt".to_string());
        save_steps(&mut conn, &[first, second]).unwrap();

        let agents = launch_ready_steps(&conn, RUN).unwrap();
        assert_eq!(shell(&agents[0].command), "[shared prompt][/project][]");

        set_run_status(&conn, "Paused");
        advance_run(
            &mut conn,
            RUN,
            &agents[0].pane_id,
            Some(0),
            Some("$(echo RAN)"),
        )
        .unwrap();
        let next = resume_run(&mut conn, RUN).unwrap();
        assert_eq!(
            shell(&next[0].command),
            "[own prompt][/project][$(echo RAN)]"
        );
    }

    #[test]
    fn a_paused_run_records_the_step_and_starts_the_next_one_on_resume() {
        let (_dir, mut conn) = db();
        let agents = start_workflow(&mut conn, &[&[], &[0]]);
        set_run_status(&conn, "Paused");

        assert!(exit(&mut conn, &agents[0], Some(0)).is_empty());
        assert_eq!(step_statuses(&conn, RUN), ["completed", "pending"]);
        assert_eq!(run_status(&conn), "Paused");

        let resumed = resume_run(&mut conn, RUN).unwrap();
        assert_eq!(resumed.len(), 1);
        assert_eq!(step_statuses(&conn, RUN), ["completed", "running"]);
        assert_eq!(run_status(&conn), "Running");

        assert!(resume_run(&mut conn, RUN).unwrap().is_empty());
        assert_eq!(agent_count(&conn), 2);
    }

    #[test]
    fn a_paused_run_ends_when_its_last_step_does() {
        let (_dir, mut conn) = db();
        let agents = start_workflow(&mut conn, &[&[]]);
        set_run_status(&conn, "Paused");
        exit(&mut conn, &agents[0], Some(0));
        assert_eq!(run_status(&conn), "Completed");
    }

    #[test]
    fn a_run_that_is_over_starts_nothing() {
        for status in ["Failed", "Completed"] {
            let (_dir, mut conn) = db();
            save_steps(&mut conn, &[step(RUN, 0, &[])]).unwrap();
            set_run_status(&conn, status);
            assert!(launch_ready_steps(&conn, RUN).unwrap().is_empty());
            assert!(resume_run(&mut conn, RUN).unwrap().is_empty());
            assert_eq!(run_status(&conn), status);
        }
    }

    #[test]
    fn cancelling_a_run_ends_its_agents_and_skips_the_rest() {
        let (_dir, mut conn) = db();
        let agents = start_workflow(&mut conn, &[&[], &[], &[0, 1]]);
        exit(&mut conn, &agents[0], Some(0));

        let panes = cancel_run(&mut conn, RUN).unwrap();

        assert_eq!(panes, [agents[1].pane_id.as_str()]);
        assert_eq!(agent_status(&conn, &agents[0]), "completed");
        assert_eq!(agent_status(&conn, &agents[1]), "cancelled");
        assert_eq!(
            step_statuses(&conn, RUN),
            ["completed", "cancelled", "skipped"]
        );
        assert_eq!(run_status(&conn), "Failed");
    }

    #[test]
    fn a_late_exit_changes_nothing_after_a_cancel() {
        let (_dir, mut conn) = db();
        let agents = start_workflow(&mut conn, &[&[], &[0]]);
        cancel_run(&mut conn, RUN).unwrap();

        assert!(exit(&mut conn, &agents[0], Some(0)).is_empty());

        assert_eq!(agent_status(&conn, &agents[0]), "cancelled");
        assert_eq!(step_statuses(&conn, RUN), ["cancelled", "skipped"]);
        assert_eq!(run_status(&conn), "Failed");
    }

    #[test]
    fn stopping_an_agent_settles_its_step_and_run() {
        let (_dir, mut conn) = db();
        let agents = start_workflow(&mut conn, &[&[], &[0]]);

        assert_eq!(
            stop_agent(&mut conn, &agents[0].id).unwrap(),
            agents[0].pane_id
        );

        assert_eq!(agent_status(&conn, &agents[0]), "cancelled");
        assert_eq!(step_statuses(&conn, RUN), ["cancelled", "skipped"]);
        assert_eq!(run_status(&conn), "Failed");
    }

    #[test]
    fn stopping_an_agent_that_has_finished_keeps_its_result() {
        let (_dir, mut conn) = db();
        let agents = start_workflow(&mut conn, &[&[]]);
        exit(&mut conn, &agents[0], Some(0));
        stop_agent(&mut conn, &agents[0].id).unwrap();
        assert_eq!(agent_status(&conn, &agents[0]), "completed");
        assert_eq!(run_status(&conn), "Completed");
    }

    #[test]
    fn stopping_an_unknown_agent_is_an_error() {
        let (_dir, mut conn) = db();
        assert!(stop_agent(&mut conn, "nobody").is_err());
    }

    #[test]
    fn a_run_without_steps_ends_with_its_agent() {
        for (code, expected) in [
            (Some(0), "Completed"),
            (Some(2), "Failed"),
            (None, "Failed"),
        ] {
            let (_dir, mut conn) = db();
            let agent = start_single_agent(&conn);
            exit(&mut conn, &agent, code);
            assert_eq!(run_status(&conn), expected);
        }
    }

    #[test]
    fn restarting_a_failed_step_reopens_the_steps_after_it() {
        let (_dir, mut conn) = db();
        let agents = start_workflow(&mut conn, &[&[], &[0]]);
        exit(&mut conn, &agents[0], Some(1));
        assert_eq!(run_status(&conn), "Failed");

        let (old_pane, retry) = restart_agent(&mut conn, &agents[0].id).unwrap();

        assert_eq!(old_pane, agents[0].pane_id);
        assert_ne!(retry.pane_id, agents[0].pane_id);
        assert_eq!(retry.command, agents[0].command);
        assert_eq!(agent_status(&conn, &agents[0]), "failed");
        assert_eq!(step_statuses(&conn, RUN), ["running", "pending"]);
        assert_eq!(run_status(&conn), "Running");

        let next = exit(&mut conn, &retry, Some(0));
        exit(&mut conn, &next[0], Some(0));
        assert_eq!(run_status(&conn), "Completed");
    }

    #[test]
    fn restarting_a_running_agent_cancels_it_and_keeps_the_run_going() {
        let (_dir, mut conn) = db();
        let agent = start_single_agent(&conn);

        let (_, retry) = restart_agent(&mut conn, &agent.id).unwrap();

        assert_eq!(agent_status(&conn, &agent), "cancelled");
        assert_eq!(run_status(&conn), "Running");
        exit(&mut conn, &retry, Some(0));
        assert_eq!(run_status(&conn), "Completed");
    }

    #[test]
    fn a_restart_does_not_reopen_steps_blocked_by_another_failure() {
        let (_dir, mut conn) = db();
        let agents = start_workflow(&mut conn, &[&[], &[], &[0], &[1]]);
        exit(&mut conn, &agents[0], Some(1));
        exit(&mut conn, &agents[1], Some(1));
        restart_agent(&mut conn, &agents[0].id).unwrap();
        assert_eq!(
            step_statuses(&conn, RUN),
            ["running", "failed", "pending", "skipped"]
        );
    }

    #[test]
    fn advancing_a_run_that_was_deleted_starts_nothing() {
        let (_dir, mut conn) = db();
        let agents = start_workflow(&mut conn, &[&[], &[0]]);
        conn.execute("DELETE FROM swarm_runs", []).unwrap();
        assert!(exit(&mut conn, &agents[0], Some(0)).is_empty());
    }

    #[test]
    fn two_runs_keep_their_own_steps() {
        let (_dir, mut conn) = db();
        add_run(&conn, "run-0002");
        start_workflow(&mut conn, &[&[], &[0], &[1]]);
        let other = [step("run-0002", 0, &[]), step("run-0002", 1, &[0])];
        save_steps(&mut conn, &other).unwrap();
        assert_eq!(step_statuses(&conn, RUN), ["running", "pending", "pending"]);
        assert_eq!(step_statuses(&conn, "run-0002"), ["pending", "pending"]);
    }

    #[test]
    fn a_step_cannot_be_taken_over_by_another_run() {
        let (_dir, mut conn) = db();
        add_run(&conn, "run-0002");
        start_workflow(&mut conn, &[&[]]);
        let mut thief = step("run-0002", 0, &[]);
        thief.id = step_id(0);

        let steps = [step("run-0002", 1, &[]), thief];
        assert!(save_steps(&mut conn, &steps).is_err());

        assert_eq!(step_statuses(&conn, RUN), ["running"]);
        assert!(step_statuses(&conn, "run-0002").is_empty());
    }

    #[test]
    fn saving_a_step_again_updates_it() {
        let (_dir, mut conn) = db();
        let mut only = step(RUN, 0, &[]);
        save_steps(&mut conn, std::slice::from_ref(&only)).unwrap();
        only.status = "completed".to_string();
        save_steps(&mut conn, &[only]).unwrap();
        assert_eq!(step_statuses(&conn, RUN), ["completed"]);
    }

    #[test]
    fn a_preset_of_an_unfinished_run_cannot_be_deleted() {
        let (_dir, mut conn) = db();
        add_preset(&conn, "mine", "work");
        let mut last = step(RUN, 1, &[0]);
        last.preset_id = "mine".to_string();
        save_steps(&mut conn, &[step(RUN, 0, &[]), last]).unwrap();

        let error = delete_preset(&conn, "mine").unwrap_err();
        assert!(error.contains("Cancel or delete that run first"));
        assert_eq!(step_statuses(&conn, RUN), ["pending", "pending"]);

        cancel_run(&mut conn, RUN).unwrap();
        delete_preset(&conn, "mine").unwrap();
        let left: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM agent_presets WHERE id = 'mine'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(left, 0);
    }
}
