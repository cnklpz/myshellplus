//! In-memory log of commands an MCP agent ran, shown in the per-host "Agent" tab. Lives in the
//! core so a frontend reload can replay it; it is not persisted (the audit log is).

use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::Emitter;

use crate::state::Ctx;
use crate::util::now_ms;

const MAX_ENTRIES: usize = 300;
/// Per stream; output beyond this is cut in the log only (the agent still gets the full result).
const MAX_OUTPUT: usize = 64 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentExec {
    pub id: u64,
    pub host_id: String,
    pub command: String,
    pub started: i64,
    /// None while running
    pub finished: Option<i64>,
    pub exit_code: Option<u32>,
    pub stdout: String,
    pub stderr: String,
    pub error: Option<String>,
    pub truncated: bool,
}

/// How a command ended, as reported to `finish`.
pub struct Outcome {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: Option<u32>,
    pub error: Option<String>,
    pub truncated: bool,
}

#[derive(Default)]
pub struct AgentLog {
    seq: AtomicU64,
    entries: Mutex<VecDeque<AgentExec>>,
}

fn cap(mut s: String, cut: &mut bool) -> String {
    if s.len() > MAX_OUTPUT {
        let mut end = MAX_OUTPUT;
        while !s.is_char_boundary(end) {
            end -= 1;
        }
        s.truncate(end);
        *cut = true;
    }
    s
}

impl AgentLog {
    pub fn list(&self, host_id: &str) -> Vec<AgentExec> {
        self.entries.lock().iter().filter(|e| e.host_id == host_id).cloned().collect()
    }

    /// Drops the host's finished entries. Running ones stay: their `finish` must still find them,
    /// or the tab would never learn they ended.
    pub fn clear(&self, host_id: &str) {
        self.entries.lock().retain(|e| e.host_id != host_id || e.finished.is_none());
    }
}

/// A logged command still running. Dropping it without `finish` (the MCP request was cancelled)
/// marks the entry as interrupted so the tab never shows it running forever.
pub struct Running {
    ctx: Arc<Ctx>,
    id: u64,
    done: bool,
}

impl Running {
    pub fn finish(mut self, o: Outcome) {
        self.done = true;
        finish(&self.ctx, self.id, o);
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        if !self.done {
            let o = Outcome { stdout: String::new(), stderr: String::new(), exit_code: None, error: Some("已中断".into()), truncated: false };
            finish(&self.ctx, self.id, o);
        }
    }
}

/// Record a command that is about to run.
pub fn start(ctx: &Arc<Ctx>, host_id: &str, command: &str) -> Running {
    let id = ctx.agent_log.seq.fetch_add(1, Ordering::Relaxed) + 1;
    let e = AgentExec {
        id,
        host_id: host_id.to_string(),
        command: command.to_string(),
        started: now_ms(),
        finished: None,
        exit_code: None,
        stdout: String::new(),
        stderr: String::new(),
        error: None,
        truncated: false,
    };
    {
        let mut q = ctx.agent_log.entries.lock();
        if q.len() >= MAX_ENTRIES {
            q.pop_front();
        }
        q.push_back(e.clone());
    }
    let _ = ctx.app.emit("agent-exec", &e);
    Running { ctx: ctx.clone(), id, done: false }
}

fn finish(ctx: &Ctx, id: u64, o: Outcome) {
    let mut truncated = o.truncated;
    let stdout = cap(o.stdout, &mut truncated);
    let stderr = cap(o.stderr, &mut truncated);
    let done = {
        let mut q = ctx.agent_log.entries.lock();
        let Some(e) = q.iter_mut().find(|e| e.id == id) else { return };
        e.finished = Some(now_ms());
        e.exit_code = o.exit_code;
        e.stdout = stdout;
        e.stderr = stderr;
        e.error = o.error;
        e.truncated = truncated;
        e.clone()
    };
    let _ = ctx.app.emit("agent-exec", &done);
}
