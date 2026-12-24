//! Closing the main window ends every session, tunnel and transfer, so the UI asks first when any
//! of them is running. The window must stay closable when the UI is broken: a second close request
//! while the question is open goes through, and so does the first one if the UI stopped responding.

use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::state::{Ctx, CtxRef};

static ASKED: AtomicBool = AtomicBool::new(false);

/// What would be cut off by quitting.
#[derive(Clone, Serialize)]
struct Running {
    terminals: usize,
    tunnels: usize,
    transfers: usize,
}

impl Running {
    fn of(ctx: &Ctx) -> Self {
        Self {
            terminals: ctx.terms.list().iter().filter(|t| t.alive).count(),
            tunnels: ctx.tunnels.status().iter().filter(|t| t.running).count(),
            transfers: ctx.transfers.list().iter().filter(|t| t.active()).count(),
        }
    }

    fn any(&self) -> bool {
        self.terminals + self.tunnels + self.transfers > 0
    }
}

/// True when the close must wait for the user's answer ("close-requested" was sent to the UI).
pub fn hold(app: &AppHandle) -> bool {
    let Some(ctx) = app.try_state::<CtxRef>() else { return false };
    let running = Running::of(ctx.inner());
    if !running.any() || crate::watchdog::is_stale() || ASKED.swap(true, Ordering::Relaxed) {
        return false;
    }
    // Closed from the taskbar while minimized: the question has to be visible.
    #[cfg(desktop)]
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
    let _ = app.emit("close-requested", running);
    true
}

/// The user chose to stay, or the page asking the question was reloaded.
pub fn reset() {
    ASKED.store(false, Ordering::Relaxed);
}
