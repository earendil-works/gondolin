//! Exec handling: admission limits, queueing while a file operation runs,
//! stdin queueing against guest-granted credit, pty resize and output window
//! forwarding with retries when the guest channel is full.

use std::collections::{HashMap, HashSet, VecDeque};

use crate::ordmap::{OrderedMap, OrderedSet};
use gondolin_proto::exec::{self as px, ClientId, Stream};

use crate::fields::{self, Fields};
use crate::guestmsg::{ExecRequest, ExecSignal, ExecWindow, PtyResize, StdinData};
use crate::idle::Continuation;
use crate::session::Session;

/// A queued stdin chunk (data not yet sent to the guest).
#[derive(Debug)]
pub(crate) struct StdinChunk {
    data: Vec<u8>,
    /// bytes of `data` already sent
    offset: usize,
    eof: bool,
}

impl StdinChunk {
    fn remaining(&self) -> &[u8] {
        &self.data[self.offset..]
    }
}

/// An exec waiting for a file operation to finish.
#[derive(Debug)]
pub(crate) struct QueuedExec {
    pub client: ClientId,
    pub id: u32,
    pub request: ExecRequest,
}

/// Upper bound of one coalesced `exec_output` frame in `bytes`.
pub(crate) const OUTPUT_COALESCE_BYTES: usize = 64 * 1024;

/// Guest output waiting to be sent as one `exec_output`.
#[derive(Debug)]
pub(crate) struct PendingOutput {
    client: ClientId,
    id: u32,
    stream: Stream,
    data: Vec<u8>,
}

/// A started exec whose client went away.
#[derive(Debug, Default)]
pub(crate) struct Orphan {
    /// token of its kill timer (an id can be reused by a later orphan)
    pub token: u64,
    /// output credit it may still get back, in `bytes` (see
    /// [`ORPHAN_DRAIN_BUDGET`] and [`ORPHAN_KILL_TAIL`])
    pub budget: u64,
    /// SIGKILL sent
    pub killed: bool,
    /// the hang-up was sent (or decided: it waits for the guest's features)
    pub hung_up: bool,
    /// it was hung up as on a guest that cannot signal because the guest
    /// had not announced its features in time: a late announcement hangs it
    /// up again properly
    pub hung_up_unannounced: bool,
    pub stdin: bool,
    /// credit owed once its budget is used up (guests without
    /// `exec_hangup`), handed back at [`ORPHAN_SLOW_DRAIN_BYTES`] per
    /// [`ORPHAN_SLOW_DRAIN_EVERY`], in `bytes` per stream
    pub owed: (u64, u64),
    /// the timer handing back owed credit is running
    pub slow_drain: bool,
}

/// What the guest can do with a hung-up exec (its announced features).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HangupSupport {
    /// not announced yet (the guest of this boot has not spoken)
    Unknown,
    /// `exec_hangup`: sandboxd hangs up and keeps the exec until its group is empty
    Hangup,
    /// `exec_signal` only: stdin end and SIGHUP from here
    Signal,
    /// neither: only the stdin end
    None,
}

/// Exec bookkeeping (field names follow `SandboxServer`).
#[derive(Debug, Default)]
pub(crate) struct ExecState {
    /// accepted execs and the client owning them
    pub inflight: OrderedMap<u32, ClientId>,
    /// admission tokens while a resume is pending
    pub pending_admissions: HashMap<u32, u64>,
    next_admission: u64,
    /// execs accepted but not started because a file operation runs
    pub exec_queue: VecDeque<QueuedExec>,
    /// execs whose `exec_request` was sent to sandboxd
    pub started_execs: OrderedSet<u32>,
    pub stdin_allowed: HashSet<u32>,
    pub queued_stdin: OrderedMap<u32, VecDeque<StdinChunk>>,
    /// queued stdin per exec in `bytes`
    pub queued_stdin_bytes: HashMap<u32, u64>,
    /// queued stdin across execs in `bytes`
    pub queued_stdin_total: u64,
    /// stdin credit granted by the guest in `bytes`
    pub stdin_credits: HashMap<u32, u64>,
    pub queued_pty_resize: OrderedMap<u32, (u32, u32)>,
    /// signals not yet sent (the guest channel was full, or the guest has
    /// not announced its features yet), in order per exec
    pub queued_signals: OrderedMap<u32, VecDeque<u32>>,
    /// started execs whose client went away (being hung up)
    pub orphans: OrderedMap<u32, Orphan>,
    pub next_orphan_token: u64,
    /// hung-up execs whose stdin end is not sent yet
    pub orphan_eofs: OrderedSet<u32>,
    /// hung-up execs whose `exec_hangup` is not sent yet
    pub orphan_hangups: OrderedSet<u32>,
    /// execs with a pty (a hang-up sends them no end of input)
    pub pty_execs: HashSet<u32>,
    /// output credit not yet forwarded (stdout, stderr) in `bytes`
    pub pending_windows: OrderedMap<u32, (u64, u64)>,
    pub window_flush_scheduled: bool,
    pub io_flush_scheduled: bool,
    /// coalesced guest output not yet sent
    pub pending_output: Option<PendingOutput>,
}

impl ExecState {
    fn clear_queued_stdin(&mut self, id: u32) {
        if let Some(bytes) = self.queued_stdin_bytes.remove(&id) {
            self.queued_stdin_total = self.queued_stdin_total.saturating_sub(bytes);
        }
        self.queued_stdin.shift_remove(&id);
    }

    /// Drops all per-exec state of `id` except `started_execs`.
    pub(crate) fn forget(&mut self, id: u32) {
        self.inflight.shift_remove(&id);
        self.pending_admissions.remove(&id);
        self.stdin_allowed.remove(&id);
        self.stdin_credits.remove(&id);
        self.pending_windows.shift_remove(&id);
        self.clear_queued_stdin(id);
        self.queued_pty_resize.shift_remove(&id);
        self.queued_signals.shift_remove(&id);
        self.pty_execs.remove(&id);
    }

    /// Queues `signal` for `id` after those already waiting (bounded: past
    /// [`MAX_QUEUED_SIGNALS`] a new one is dropped, except a SIGKILL, which
    /// takes the last place).
    fn queue_signal(&mut self, id: u32, signal: u32) -> bool {
        let queue = self.queued_signals.entry_or_insert_with(id, VecDeque::new);
        if queue.len() < MAX_QUEUED_SIGNALS {
            queue.push_back(signal);
            true
        } else if signal == KILL_SIGNAL
            && let Some(last) = queue.back_mut()
        {
            *last = KILL_SIGNAL;
            true
        } else {
            false
        }
    }

    /// The guest reported the end of started exec `id`.
    pub(crate) fn ended(&mut self, id: u32) {
        self.started_execs.shift_remove(&id);
        self.orphans.shift_remove(&id);
        self.orphan_eofs.shift_remove(&id);
        self.orphan_hangups.shift_remove(&id);
        self.pty_execs.remove(&id);
    }

    /// `failInflight` part: forget everything.
    pub(crate) fn clear_all(&mut self) {
        self.orphans.clear();
        self.orphan_eofs.clear();
        self.orphan_hangups.clear();
        self.pty_execs.clear();
        self.inflight.clear();
        self.pending_admissions.clear();
        self.started_execs.clear();
        self.stdin_allowed.clear();
        self.stdin_credits.clear();
        self.pending_windows.clear();
        self.exec_queue.clear();
        self.queued_stdin.clear();
        self.queued_stdin_bytes.clear();
        self.queued_stdin_total = 0;
        self.queued_pty_resize.clear();
        self.queued_signals.clear();
    }

    /// `execPressure`: started execs plus accepted-but-not-started ones.
    fn pressure(&self) -> usize {
        self.started_execs.len()
            + self.inflight.keys().filter(|id| !self.started_execs.contains(*id)).count()
    }
}

/// Linux `SIGHUP`: what a command gets first when its client goes away
const HANGUP_SIGNAL: u32 = 1;
/// Linux `SIGKILL`: what a hung-up command gets when it has not ended after
/// [`ORPHAN_KILL_GRACE`]
const KILL_SIGNAL: u32 = 9;
/// Time a hung-up command gets to end before SIGKILL
pub(crate) const ORPHAN_KILL_GRACE: std::time::Duration = std::time::Duration::from_millis(1500);
/// Output credit a hung-up command gets per stream at once, in `bytes`
/// (more as its output is dropped)
const ORPHAN_DRAIN_BYTES: u64 = 1024 * 1024;
/// Output credit handed to a hung-up command until its SIGKILL, in `bytes`
/// (both streams together, the first grant included): a writer that does
/// not end (it escaped the process group, or the guest cannot signal)
/// blocks again instead of streaming forever
const ORPHAN_DRAIN_BUDGET: u64 = 16 * 1024 * 1024;
/// Output credit after the SIGKILL on guests without `exec_hangup`, in
/// `bytes`: their sandboxd keeps reading the pipes after the kill, so what
/// is still buffered there (or written by a process that escaped the
/// group) must be read for the exec to end; with `exec_hangup` sandboxd
/// closes the pipes at the SIGKILL instead
const ORPHAN_KILL_TAIL: u64 = 16 * 1024 * 1024;
/// Most signals waiting per exec
const MAX_QUEUED_SIGNALS: usize = 32;
/// Output credit handed back per stream and period once a hung-up
/// command's budget is used up on a guest without `exec_hangup`, in `bytes`
const ORPHAN_SLOW_DRAIN_BYTES: u64 = 1024 * 1024;
/// The period of that slow drain
const ORPHAN_SLOW_DRAIN_EVERY: std::time::Duration = std::time::Duration::from_secs(1);

fn clamp_u32(v: u64) -> u32 {
    u32::try_from(v).unwrap_or(u32::MAX)
}

/// A uint32 field that may be absent (`validWindow`).
fn optional_window(f: &Fields<'_>, key: &str) -> Result<Option<u32>, ()> {
    match f.get(key) {
        None => Ok(None),
        Some(v) => fields::request_id(Some(v)).map(Some).ok_or(()),
    }
}

impl Session {
    /// `disconnectClient`: forget the client's execs and queued exec starts.
    /// A started command loses its only reader and writer with the client, so
    /// it is hung up like a command whose terminal went away: its stdin is
    /// closed and its process group gets SIGHUP at once (a shell or a server
    /// like pi-env ends what it started), then SIGKILL after
    /// [`ORPHAN_KILL_GRACE`] if the guest has not reported its end. With the
    /// guest feature `exec_hangup` sandboxd also keeps the exec until its
    /// process group is empty, so a member that ignores SIGHUP ends at the
    /// SIGKILL. Before the guest of this boot announced its features the
    /// hang-up waits for them. Its output is drained (credit handed back, up
    /// to [`ORPHAN_DRAIN_BUDGET`]; after the SIGKILL none on guests with
    /// `exec_hangup`, [`ORPHAN_KILL_TAIL`] on others) so it can finish,
    /// and its id stays reserved until the guest reports its end.
    pub(crate) fn disconnect_client(&mut self, client: ClientId) {
        self.clients.shift_remove(&client);
        let owned: Vec<u32> =
            self.x.inflight.iter().filter(|(_, c)| **c == client).map(|(id, _)| *id).collect();
        for id in owned {
            let started = self.x.started_execs.contains(&id);
            let stdin = self.x.stdin_allowed.contains(&id) && !self.x.pty_execs.contains(&id);
            self.x.forget(id);
            if !started {
                continue;
            }
            if self.debug_enabled("exec") {
                self.emit_debug("exec", format!("exec id={id} lost its client: hanging it up"));
            }
            self.x.next_orphan_token += 1;
            let token = self.x.next_orphan_token;
            self.x.orphans.insert(
                id,
                Orphan {
                    token,
                    budget: ORPHAN_DRAIN_BUDGET - 2 * ORPHAN_DRAIN_BYTES,
                    stdin,
                    ..Orphan::default()
                },
            );
            // nobody reads its output any more: let it drain
            self.x.pending_windows.insert(id, (ORPHAN_DRAIN_BYTES, ORPHAN_DRAIN_BYTES));
            // its grace starts with the hang-up itself (later when the
            // guest has not announced its features yet)
            self.hang_up_orphan(id);
            self.x.io_flush_scheduled = true;
            self.x.window_flush_scheduled = true;
        }
        self.x.exec_queue.retain(|e| e.client != client);
    }

    /// What the guest of this boot can do with a hung-up exec.
    pub(crate) fn hangup_support(&self) -> HangupSupport {
        if !self.guest_features_known {
            HangupSupport::Unknown
        } else if self.guest_features.iter().any(|f| f == "exec_hangup") {
            HangupSupport::Hangup
        } else if self.guest_features.iter().any(|f| f == "exec_signal") {
            HangupSupport::Signal
        } else {
            HangupSupport::None
        }
    }

    /// Queues the hang-up of orphan `id` the way the guest supports (nothing
    /// yet while its features are unknown).
    fn hang_up_orphan(&mut self, id: u32) {
        let support = self.hangup_support();
        let unannounced = self.guest_features_fallback;
        let Some(orphan) = self.x.orphans.get_mut(&id) else { return };
        if orphan.hung_up || support == HangupSupport::Unknown {
            return;
        }
        orphan.hung_up = true;
        orphan.hung_up_unannounced = unannounced;
        let stdin = orphan.stdin;
        let token = orphan.token;
        if matches!(support, HangupSupport::Hangup | HangupSupport::Signal) {
            self.schedule_orphan_kill(id, token);
        }
        match support {
            HangupSupport::Hangup => {
                self.x.orphan_hangups.insert(id);
            }
            HangupSupport::Signal => {
                if stdin {
                    self.x.orphan_eofs.insert(id);
                }
                let _ = self.x.queue_signal(id, HANGUP_SIGNAL);
            }
            HangupSupport::None => {
                if stdin {
                    self.x.orphan_eofs.insert(id);
                }
            }
            HangupSupport::Unknown => {}
        }
        self.x.io_flush_scheduled = true;
    }

    /// The guest of this boot announced its features: hang up the orphans
    /// that waited for them, and send (or, on a guest that cannot signal,
    /// drop) the signals queued meanwhile.
    pub(crate) fn guest_features_announced(&mut self) {
        // hung up only as far as a guest without features could be, while
        // this one had not announced itself: again, as it can
        if !self.guest_features_fallback && self.hangup_support() != HangupSupport::None {
            let ids: Vec<u32> = self.x.orphans.iter().map(|(id, _)| *id).collect();
            for id in ids {
                if let Some(orphan) = self.x.orphans.get_mut(&id)
                    && orphan.hung_up_unannounced
                {
                    orphan.hung_up = false;
                    orphan.hung_up_unannounced = false;
                }
            }
        }
        let waiting: Vec<u32> =
            self.x.orphans.iter().filter(|(_, o)| !o.hung_up).map(|(id, _)| *id).collect();
        for id in waiting {
            self.hang_up_orphan(id);
        }
        let killed: Vec<u32> =
            self.x.orphans.iter().filter(|(_, o)| o.killed).map(|(id, _)| *id).collect();
        for id in killed {
            self.kill_credit(id);
        }
        if self.hangup_support() == HangupSupport::None && !self.x.queued_signals.is_empty() {
            self.x.queued_signals.clear();
            let message = "the guest image cannot signal commands (its sandboxd predates exec_signal; rebuild the image); signals sent before it started were dropped".to_string();
            gondolin_log::warn!("{message}");
        }
        self.x.io_flush_scheduled = true;
    }

    /// Fires [`Self::orphan_slow_drain`] for `id` after
    /// [`ORPHAN_SLOW_DRAIN_EVERY`] (inside a tokio runtime only).
    fn schedule_slow_drain(&self, id: u32, token: u64) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let events = self.events.clone();
        runtime.spawn(async move {
            tokio::time::sleep(ORPHAN_SLOW_DRAIN_EVERY).await;
            let _ = events
                .send(crate::session::Event::Timer(crate::session::Timer::OrphanDrain(id, token)));
        });
    }

    /// Hands back owed credit of orphan `id` (at most
    /// [`ORPHAN_SLOW_DRAIN_BYTES`] per stream), and comes again while more
    /// is owed.
    pub(crate) fn orphan_slow_drain(&mut self, id: u32, token: u64) {
        let Some(orphan) = self.x.orphans.get_mut(&id).filter(|o| o.token == token) else {
            return;
        };
        let out = orphan.owed.0.min(ORPHAN_SLOW_DRAIN_BYTES);
        let err = orphan.owed.1.min(ORPHAN_SLOW_DRAIN_BYTES);
        orphan.owed.0 -= out;
        orphan.owed.1 -= err;
        let more = orphan.owed != (0, 0);
        orphan.slow_drain = more;
        if out > 0 || err > 0 {
            let entry = self.x.pending_windows.entry_or_insert_with(id, || (0, 0));
            entry.0 = (entry.0 + out).min(u64::from(u32::MAX));
            entry.1 = (entry.1 + err).min(u64::from(u32::MAX));
            self.flush_windows();
        }
        if more {
            self.schedule_slow_drain(id, token);
        }
    }

    /// Fires [`Self::orphan_kill`] for `id` after [`ORPHAN_KILL_GRACE`]. Only
    /// inside a tokio runtime (unit tests without one call `orphan_kill`
    /// themselves).
    fn schedule_orphan_kill(&self, id: u32, token: u64) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let events = self.events.clone();
        runtime.spawn(async move {
            tokio::time::sleep(ORPHAN_KILL_GRACE).await;
            let _ = events
                .send(crate::session::Event::Timer(crate::session::Timer::OrphanKill(id, token)));
        });
    }

    /// The grace of a hung-up command ran out: SIGKILL to its process group
    /// unless it ended (or its id now belongs to another orphan). Before the
    /// guest announced its features the SIGKILL waits for them.
    pub(crate) fn orphan_kill(&mut self, id: u32, token: u64) {
        if self.x.orphans.get(&id).map(|o| o.token) != Some(token)
            || !self.x.started_execs.contains(&id)
        {
            return;
        }
        if self.hangup_support() == HangupSupport::None {
            return;
        }
        if self.debug_enabled("exec") {
            self.emit_debug("exec", format!("exec id={id} ignored its hang-up: killing it"));
        }
        if let Some(orphan) = self.x.orphans.get_mut(&id) {
            orphan.killed = true;
        }
        self.kill_credit(id);
        let _ = self.x.queue_signal(id, KILL_SIGNAL);
        self.flush_signal_for(id);
        // what still waits (behind its stdin end or hang-up) goes next round
        self.x.io_flush_scheduled = true;
    }

    /// The output credit of killed orphan `id` once the guest's features
    /// are known: none with `exec_hangup` (sandboxd closes the pipes at the
    /// SIGKILL), else a fresh tail granted at once (its sandboxd keeps
    /// reading; the budget may be used up, or the window tiny).
    fn kill_credit(&mut self, id: u32) {
        let support = self.hangup_support();
        if support == HangupSupport::Unknown {
            return;
        }
        let Some(orphan) = self.x.orphans.get_mut(&id).filter(|o| o.killed) else { return };
        if support == HangupSupport::Hangup {
            orphan.budget = 0;
            self.x.pending_windows.shift_remove(&id);
            return;
        }
        orphan.budget = ORPHAN_KILL_TAIL - 2 * ORPHAN_DRAIN_BYTES;
        let entry = self.x.pending_windows.entry_or_insert_with(id, || (0, 0));
        entry.0 = (entry.0 + ORPHAN_DRAIN_BYTES).min(u64::from(u32::MAX));
        entry.1 = (entry.1 + ORPHAN_DRAIN_BYTES).min(u64::from(u32::MAX));
        self.x.window_flush_scheduled = true;
    }

    fn flush_orphan_hangups(&mut self) {
        let ids: Vec<u32> = self.x.orphan_hangups.iter().copied().collect();
        for id in ids {
            if !self.x.started_execs.contains(&id) {
                self.x.orphan_hangups.shift_remove(&id);
                continue;
            }
            if !self.guest_send("exec_hangup", id, crate::guestmsg::ExecHangup {}) {
                return;
            }
            self.x.orphan_hangups.shift_remove(&id);
        }
    }

    fn flush_orphan_eofs(&mut self) {
        let ids: Vec<u32> = self.x.orphan_eofs.iter().copied().collect();
        for id in ids {
            if !self.x.started_execs.contains(&id) {
                self.x.orphan_eofs.shift_remove(&id);
                continue;
            }
            if !self.guest_send("stdin_data", id, StdinData { data: &[], eof: true }) {
                return;
            }
            self.x.orphan_eofs.shift_remove(&id);
        }
    }

    pub(crate) fn handle_exec(&mut self, client: ClientId, f: &Fields<'_>) {
        if self.debug_enabled("exec") {
            self.emit_debug("exec", describe_exec(f));
        }
        let Some(id) = fields::request_id(f.get("id")) else {
            self.client_error(client, None, "invalid_request", "exec requires uint32 id and cmd");
            return;
        };
        if self.x.inflight.contains_key(&id) || self.x.started_execs.contains(&id) {
            // not final: the id names the exec that is still running
            self.client_error(client, Some(id), "duplicate_id", "request id already in use");
            return;
        }
        let Some(cmd) = f.text("cmd").filter(|c| !c.is_empty()) else {
            self.client_exec_error(
                client,
                id,
                "invalid_request",
                "exec requires uint32 id and cmd",
            );
            return;
        };
        if cmd == "gondolind-test-panic" {
            crate::panics::test_panic(crate::panics::TestPanic::Session);
        }
        let (Ok(stdout_window), Ok(stderr_window)) =
            (optional_window(f, "stdout_window"), optional_window(f, "stderr_window"))
        else {
            self.client_exec_error(
                client,
                id,
                "invalid_request",
                "stdout_window/stderr_window must be uint32 byte counts (0 = default)",
            );
            return;
        };
        let list = |key: &str| match f.get_some(key) {
            None => Some(Vec::new()),
            Some(v) => fields::string_list(v),
        };
        let cwd = match f.get_some("cwd") {
            None => Some(None),
            Some(v) => v.as_text().map(|s| Some(s.to_string())),
        };
        let (Some(argv), Some(env), Some(cwd)) = (list("argv"), list("env"), cwd) else {
            self.client_exec_error(
                client,
                id,
                "invalid_request",
                "exec argv/env must be string arrays and cwd a string",
            );
            return;
        };
        let max = self.limits.max_queued_execs as usize;
        if self.x.pressure() >= max {
            self.client_exec_error(
                client,
                id,
                "queue_full",
                &format!("too many concurrent exec requests (limit {max})"),
            );
            return;
        }

        self.x.next_admission += 1;
        let token = self.x.next_admission;
        self.x.inflight.insert(id, client);
        self.x.pending_admissions.insert(id, token);
        let stdin = f.truthy("stdin");
        if stdin {
            self.x.stdin_allowed.insert(id);
            self.x.stdin_credits.insert(id, 0);
        }
        if f.truthy("pty") {
            self.x.pty_execs.insert(id);
        }
        let request = ExecRequest {
            cmd: cmd.to_string(),
            argv,
            env,
            cwd,
            stdin,
            pty: f.truthy("pty"),
            stdout_window,
            stderr_window,
        };
        self.resume_then(Continuation::ExecAdmission { client, id, token, request });
    }

    /// Continues `handleExec` after the VM was resumed.
    pub(crate) fn exec_admitted(
        &mut self,
        client: ClientId,
        id: u32,
        token: u64,
        request: ExecRequest,
    ) {
        let owns = self.x.pending_admissions.get(&id) == Some(&token);
        if !owns || self.x.inflight.get(&id) != Some(&client) {
            if owns {
                self.x.pending_admissions.remove(&id);
            }
            self.schedule_idle_pause();
            return;
        }
        self.x.pending_admissions.remove(&id);
        let entry = QueuedExec { client, id, request };
        // keep file operations mutually exclusive with exec start
        if self.f.active.is_some() {
            self.x.exec_queue.push_back(entry);
            return;
        }
        self.start_exec_now(entry);
    }

    /// The resume before an exec failed (`sandbox_resume_failed`).
    pub(crate) fn exec_admission_failed(
        &mut self,
        client: ClientId,
        id: u32,
        token: u64,
        error: &str,
    ) {
        let owns = self.x.pending_admissions.get(&id) == Some(&token);
        if owns {
            let owner = self.x.inflight.get(&id).copied();
            self.x.forget(id);
            if owner == Some(client) {
                self.client_exec_error(client, id, "sandbox_resume_failed", error);
            }
        }
        self.schedule_idle_pause();
    }

    fn start_exec_now(&mut self, entry: QueuedExec) {
        let id = entry.id;
        if !self.guest_send("exec_request", id, &entry.request) {
            self.x.forget(id);
            self.x.started_execs.shift_remove(&id);
            self.client_exec_error(entry.client, id, "queue_full", "virtio bridge queue exceeded");
            self.schedule_idle_pause();
            return;
        }
        self.x.started_execs.insert(id);
        self.flush_pty_resize_for(id);
        self.flush_stdin_for(id);
        self.flush_window_for(id);
        if self.x.queued_stdin.get(&id).is_some_and(|q| !q.is_empty())
            || self.x.queued_pty_resize.contains_key(&id)
        {
            self.x.io_flush_scheduled = true;
        }
    }

    /// `pumpExecQueue`: start execs that waited for a file operation.
    pub(crate) fn pump_exec_queue(&mut self) {
        if self.f.active.is_some() {
            return;
        }
        while let Some(next) = self.x.exec_queue.pop_front() {
            if !self.x.inflight.contains_key(&next.id) {
                // the client disconnected while the exec was queued
                self.x.started_execs.shift_remove(&next.id);
                self.x.forget(next.id);
                continue;
            }
            self.start_exec_now(next);
        }
    }

    pub(crate) fn handle_stdin(&mut self, client: ClientId, f: &Fields<'_>) {
        let data: &[u8] = f.bytes("data").unwrap_or(&[]);
        let eof = f.truthy("eof");
        if self.debug_enabled("exec") {
            let id = f.int("id").map(|i| i.to_string()).unwrap_or_default();
            self.emit_debug(
                "exec",
                format!("stdin id={id} bytes={}{}", data.len(), if eof { " eof" } else { "" }),
            );
        }
        let Some(id) = fields::request_id(f.get("id")) else {
            self.client_error(client, None, "invalid_request", "stdin requires a uint32 id");
            return;
        };
        if !self.x.inflight.contains_key(&id) {
            // final: it names no running exec
            self.client_exec_error(client, id, "unknown_id", "request id not found");
            return;
        }
        if !self.x.stdin_allowed.contains(&id) {
            self.client_error(
                client,
                Some(id),
                "stdin_disabled",
                "stdin was not enabled for this request",
            );
            return;
        }
        if f.get_some("data").is_some_and(|v| v.as_bytes().is_none()) {
            self.client_error(client, Some(id), "invalid_request", "stdin data must be bytes");
            return;
        }
        if data.len() as u64 > self.limits.max_stdin_bytes {
            self.client_error(
                client,
                Some(id),
                "payload_too_large",
                "stdin chunk exceeds size limit",
            );
            return;
        }
        if !self.x.started_execs.contains(&id) {
            self.queue_stdin_chunk(client, id, data, eof, true);
            return;
        }
        if data.is_empty() && !eof {
            return;
        }
        if !self.queue_stdin_chunk(client, id, data, eof, false) {
            return;
        }
        if !self.flush_stdin_for(id) {
            self.x.io_flush_scheduled = true;
        }
    }

    fn queue_stdin_chunk(
        &mut self,
        client: ClientId,
        id: u32,
        data: &[u8],
        eof: bool,
        cancel: bool,
    ) -> bool {
        let queued = self.x.queued_stdin_bytes.get(&id).copied().unwrap_or(0);
        let next = queued + data.len() as u64;
        let next_total = self.x.queued_stdin_total + data.len() as u64;
        let overflow = if next > self.limits.max_queued_stdin_bytes {
            Some(format!(
                "queued stdin exceeds limit ({} bytes)",
                self.limits.max_queued_stdin_bytes
            ))
        } else if next_total > self.limits.max_total_queued_stdin_bytes {
            Some(format!(
                "total queued stdin exceeds limit ({} bytes)",
                self.limits.max_total_queued_stdin_bytes
            ))
        } else {
            None
        };
        if let Some(message) = overflow {
            let cancelled = cancel && !self.x.started_execs.contains(&id);
            if cancelled {
                self.client_exec_error(client, id, "payload_too_large", &message);
            } else {
                // a started exec keeps running: the client keeps it
                self.client_error(client, Some(id), "payload_too_large", &message);
            }
            if cancelled {
                // cancel queued execs on stdin overflow to avoid running with partial stdin
                self.x.forget(id);
                self.x.started_execs.shift_remove(&id);
                self.x.exec_queue.retain(|e| e.id != id);
            }
            return false;
        }
        self.x.queued_stdin.entry_or_insert_with(id, Default::default).push_back(StdinChunk {
            data: data.to_vec(),
            offset: 0,
            eof,
        });
        self.x.queued_stdin_bytes.insert(id, next);
        self.x.queued_stdin_total = next_total;
        true
    }

    pub(crate) fn handle_pty_resize(&mut self, client: ClientId, f: &Fields<'_>) {
        if self.debug_enabled("exec") {
            self.emit_debug(
                "exec",
                format!(
                    "pty_resize id={} rows={} cols={}",
                    f.int("id").map(|i| i.to_string()).unwrap_or_default(),
                    f.number("rows").unwrap_or(f64::NAN),
                    f.number("cols").unwrap_or(f64::NAN)
                ),
            );
        }
        let Some(id) = fields::request_id(f.get("id")) else {
            self.client_error(client, None, "invalid_request", "pty_resize requires a uint32 id");
            return;
        };
        if !self.x.inflight.contains_key(&id) {
            // final: it names no running exec
            self.client_exec_error(client, id, "unknown_id", "request id not found");
            return;
        }
        let (Some(rows), Some(cols)) = (f.number("rows"), f.number("cols")) else {
            self.client_error(
                client,
                Some(id),
                "invalid_request",
                "pty_resize requires positive rows and cols",
            );
            return;
        };
        if rows < 1.0 || cols < 1.0 {
            self.client_error(
                client,
                Some(id),
                "invalid_request",
                "pty_resize requires positive rows and cols",
            );
            return;
        }
        let rows = clamp_u32(rows.trunc() as u64);
        let cols = clamp_u32(cols.trunc() as u64);
        if !self.x.started_execs.contains(&id) {
            self.x.queued_pty_resize.insert(id, (rows, cols));
            return;
        }
        if !self.guest_send("pty_resize", id, PtyResize { rows, cols }) {
            // retry once the guest channel drains
            self.x.queued_pty_resize.insert(id, (rows, cols));
            self.x.io_flush_scheduled = true;
        }
    }

    /// `exec_signal`: signal a running exec's process group in the guest, or
    /// drop an exec that has not started yet (answered like a command killed
    /// by the signal).
    pub(crate) fn handle_exec_signal(&mut self, client: ClientId, f: &Fields<'_>) {
        let Some(id) = fields::request_id(f.get("id")) else {
            self.client_error(client, None, "invalid_request", "exec_signal requires a uint32 id");
            return;
        };
        let signal = match fields::request_id(f.get("signal")) {
            Some(s @ 1..=64) => s,
            _ => {
                self.client_error(
                    client,
                    Some(id),
                    "invalid_request",
                    "exec_signal requires a signal number between 1 and 64",
                );
                return;
            }
        };
        match self.x.inflight.get(&id) {
            // the exec already finished, or it is not this client's
            None => return,
            Some(owner) if *owner != client => return,
            Some(_) => {}
        }
        if self.debug_enabled("exec") {
            self.emit_debug("exec", format!("exec_signal id={id} signal={signal}"));
        }
        if !self.x.started_execs.contains(&id) {
            // not sent to the guest yet: drop it
            self.x.exec_queue.retain(|e| e.id != id);
            self.x.forget(id);
            let code = 128 + signal as i32;
            let resp =
                px::ExecResponse { client, id, exit_code: code, signal: Some(signal as i32) };
            self.ctl.send(px::EXEC_RESPONSE, 0, &resp);
            self.schedule_idle_pause();
            return;
        }
        if self.hangup_support() == HangupSupport::Unknown {
            // the guest of this boot has not announced its features: send it
            // once it has (or drop it if it cannot signal), after any
            // signal already waiting
            if !self.x.queue_signal(id, signal) {
                self.refuse_signal(client, id);
            }
            return;
        }
        if !self.guest_features.iter().any(|f| f == "exec_signal") {
            let message = "the guest image cannot signal commands (its sandboxd predates exec_signal; rebuild the image); the command keeps running".to_string();
            gondolin_log::warn!("{message}");
            self.ctl.send(
                gondolin_proto::session::LOG,
                0,
                &gondolin_proto::session::Log { component: "exec".into(), message },
            );
            return;
        }
        if !self.x.queue_signal(id, signal) {
            self.refuse_signal(client, id);
            return;
        }
        if !self.flush_signal_for(id) {
            self.x.io_flush_scheduled = true;
        }
    }

    /// Too many signals of `id` wait already: this one is refused, visibly
    /// (not final: the command runs on).
    fn refuse_signal(&self, client: ClientId, id: u32) {
        self.client_error(
            client,
            Some(id),
            "signal_queue_full",
            &format!(
                "{MAX_QUEUED_SIGNALS} signals of this command wait already; the signal was dropped"
            ),
        );
    }

    /// Sends the signals waiting for `id`, in order; `false` when the guest
    /// channel filled up. An orphan's signals wait until its stdin end and
    /// its `exec_hangup` are sent (a SIGKILL first would leave sandboxd
    /// without the hang-up that makes it close the exec's pipes).
    fn flush_signal_for(&mut self, id: u32) -> bool {
        if !self.x.queued_signals.contains_key(&id) {
            return true;
        }
        if !self.guest_features_known {
            // kept until the guest announced its features
            return true;
        }
        if !self.x.started_execs.contains(&id) {
            self.x.queued_signals.shift_remove(&id);
            return true;
        }
        if self.x.orphan_hangups.contains(&id) || self.x.orphan_eofs.contains(&id) {
            return true;
        }
        while let Some(&signal) = self.x.queued_signals.get(&id).and_then(|q| q.front()) {
            if !self.guest_send("exec_signal", id, ExecSignal { signal }) {
                return false;
            }
            if let Some(queue) = self.x.queued_signals.get_mut(&id) {
                queue.pop_front();
            }
        }
        self.x.queued_signals.shift_remove(&id);
        true
    }

    fn flush_signals(&mut self) {
        let ids: Vec<u32> = self.x.queued_signals.keys().copied().collect();
        for id in ids {
            if !self.flush_signal_for(id) {
                return;
            }
        }
    }

    pub(crate) fn handle_exec_window(&mut self, client: ClientId, f: &Fields<'_>) {
        let Some(id) = fields::request_id(f.get("id")) else {
            self.client_error(client, None, "invalid_request", "exec_window requires a uint32 id");
            return;
        };
        match self.x.inflight.get(&id) {
            // the exec may have exited, or the credit is not from its owner
            None => return,
            Some(owner) if *owner != client => return,
            Some(_) => {}
        }
        let credit = |key: &str| -> Result<u64, ()> {
            match f.get(key) {
                None => Ok(0),
                Some(v) => match fields::request_id(Some(v)) {
                    Some(n) if n > 0 => Ok(u64::from(n)),
                    _ => Err(()),
                },
            }
        };
        let (Ok(out), Ok(err)) = (credit("stdout"), credit("stderr")) else {
            self.client_error(
                client,
                Some(id),
                "invalid_request",
                "exec_window requires positive integer credits",
            );
            return;
        };
        if out == 0 && err == 0 {
            return;
        }
        let entry = self.x.pending_windows.entry_or_insert_with(id, || (0, 0));
        entry.0 = (entry.0 + out).min(u64::from(u32::MAX));
        entry.1 = (entry.1 + err).min(u64::from(u32::MAX));
        self.flush_windows();
    }

    // ---- flushing --------------------------------------------------------

    /// Runs the flushes scheduled during the last event.
    pub(crate) fn run_scheduled_flushes(&mut self) {
        if std::mem::take(&mut self.x.window_flush_scheduled) {
            self.flush_windows();
        }
        if std::mem::take(&mut self.x.io_flush_scheduled) {
            // a hung-up command's stdin ends before its SIGHUP
            self.flush_orphan_eofs();
            self.flush_orphan_hangups();
            self.flush_signals();
            self.flush_pty_resizes();
            self.flush_stdin();
        }
    }

    fn flush_pty_resize_for(&mut self, id: u32) -> bool {
        let Some(&(rows, cols)) = self.x.queued_pty_resize.get(&id) else {
            return true;
        };
        if !self.x.inflight.contains_key(&id) {
            self.x.queued_pty_resize.shift_remove(&id);
            return true;
        }
        if !self.x.started_execs.contains(&id) {
            return true;
        }
        if !self.guest_send("pty_resize", id, PtyResize { rows, cols }) {
            return false;
        }
        self.x.queued_pty_resize.shift_remove(&id);
        true
    }

    fn flush_pty_resizes(&mut self) {
        let ids: Vec<u32> = self.x.queued_pty_resize.keys().copied().collect();
        for id in ids {
            if !self.flush_pty_resize_for(id) {
                return;
            }
        }
    }

    /// `flushQueuedStdinFor`: sends queued stdin within guest credit and channel
    /// capacity. Returns `true` when nothing is left queued.
    fn flush_stdin_for(&mut self, id: u32) -> bool {
        if self.x.queued_stdin.get(&id).is_none_or(|q| q.is_empty()) {
            return true;
        }
        if !self.x.inflight.contains_key(&id) {
            self.x.clear_queued_stdin(id);
            return true;
        }
        if !self.x.started_execs.contains(&id) {
            return true;
        }
        let mut credit = self.x.stdin_credits.get(&id).copied().unwrap_or(0);
        let mut remaining = self.x.queued_stdin_bytes.get(&id).copied().unwrap_or(0);
        let queued_before = remaining;
        let mut progressed = false;
        // take the queue out of the map without changing the map's order
        let mut queue = std::mem::take(self.x.queued_stdin.get_mut(&id).expect("queued stdin"));
        while let Some(chunk) = queue.front_mut() {
            if chunk.remaining().is_empty() {
                // EOF with an empty payload is allowed without credit
                if chunk.eof {
                    if !self.guest_send("stdin_data", id, StdinData { data: &[], eof: true }) {
                        break;
                    }
                    progressed = true;
                }
                queue.pop_front();
                continue;
            }
            if credit == 0 {
                break;
            }
            let len = chunk.remaining().len();
            let to_send = (len as u64).min(credit) as usize;
            let eof = chunk.eof && to_send == len;
            let part = &chunk.remaining()[..to_send];
            if !self.guest_send("stdin_data", id, StdinData { data: part, eof }) {
                break;
            }
            progressed = true;
            credit -= to_send as u64;
            self.x.stdin_credits.insert(id, credit);
            remaining = remaining.saturating_sub(to_send as u64);
            self.x.queued_stdin_total = self.x.queued_stdin_total.saturating_sub(to_send as u64);
            if to_send < len {
                chunk.offset += to_send;
                break;
            }
            queue.pop_front();
        }
        let empty = queue.is_empty();
        *self.x.queued_stdin.get_mut(&id).expect("queued stdin") = queue;
        if !progressed {
            return false;
        }
        let acked = queued_before.saturating_sub(remaining);
        if acked > 0
            && let Some(&client) = self.x.inflight.get(&id)
        {
            self.ctl.send(px::CLIENT_STDIN_ACK, 0, &px::StdinAck { client, id, bytes: acked });
        }
        if empty {
            self.x.queued_stdin.shift_remove(&id);
            self.x.queued_stdin_bytes.remove(&id);
            return true;
        }
        self.x.queued_stdin_bytes.insert(id, remaining);
        false
    }

    fn flush_stdin(&mut self) {
        let ids: Vec<u32> = self.x.queued_stdin.keys().copied().collect();
        for id in ids {
            if !self.flush_stdin_for(id) {
                return;
            }
        }
    }

    fn flush_window_for(&mut self, id: u32) -> bool {
        let Some(&(out, err)) = self.x.pending_windows.get(&id) else {
            return true;
        };
        if !self.x.inflight.contains_key(&id) && !self.x.orphans.contains_key(&id) {
            self.x.pending_windows.shift_remove(&id);
            return true;
        }
        if !self.x.started_execs.contains(&id) {
            return true;
        }
        let stdout = (out > 0).then(|| clamp_u32(out));
        let stderr = (err > 0).then(|| clamp_u32(err));
        if stdout.is_none() && stderr.is_none() {
            self.x.pending_windows.shift_remove(&id);
            return true;
        }
        if !self.guest_send("exec_window", id, ExecWindow { stdout, stderr }) {
            return false;
        }
        self.x.pending_windows.shift_remove(&id);
        true
    }

    fn flush_windows(&mut self) {
        let ids: Vec<u32> = self.x.pending_windows.keys().copied().collect();
        for id in ids {
            if !self.flush_window_for(id) {
                return;
            }
        }
    }

    // ---- guest messages ----------------------------------------------------

    /// Guest output is coalesced per exec and stream while frames arrive
    /// back to back (sandboxd sends at most 8 KiB per frame); the batch is
    /// sent at the end of the event round or before anything else is sent.
    pub(crate) fn guest_exec_output(&mut self, id: u32, p: &Fields<'_>) {
        let Some(data) = p.bytes("data") else { return };
        let stream =
            if p.text("stream") == Some("stdout") { Stream::Stdout } else { Stream::Stderr };
        let Some(&client) = self.x.inflight.get(&id) else {
            let slow = self.hangup_support() != HangupSupport::Hangup;
            if let Some(orphan) = self.x.orphans.get_mut(&id)
                && orphan.budget == 0
                && slow
            {
                // its budget is used up, but its sandboxd keeps reading (no
                // exec_hangup): the credit comes back slowly, so a writer
                // that escaped the group no longer streams at full speed
                // and the pipe still empties once it ends
                let n = data.len() as u64;
                match stream {
                    Stream::Stdout => orphan.owed.0 += n,
                    Stream::Stderr => orphan.owed.1 += n,
                }
                if !orphan.slow_drain {
                    orphan.slow_drain = true;
                    let token = orphan.token;
                    self.schedule_slow_drain(id, token);
                }
                return;
            }
            if let Some(orphan) = self.x.orphans.get_mut(&id)
                && orphan.budget > 0
            {
                // dropped: hand the credit back so a hung-up command can
                // drain its pipes and end (bounded: see ORPHAN_DRAIN_BUDGET)
                let n = (data.len() as u64).min(orphan.budget);
                orphan.budget -= n;
                let entry = self.x.pending_windows.entry_or_insert_with(id, || (0, 0));
                match stream {
                    Stream::Stdout => entry.0 = (entry.0 + n).min(u64::from(u32::MAX)),
                    Stream::Stderr => entry.1 = (entry.1 + n).min(u64::from(u32::MAX)),
                }
                self.x.window_flush_scheduled = true;
            }
            return;
        };
        if let Some(pending) = &mut self.x.pending_output
            && pending.client == client
            && pending.id == id
            && pending.stream == stream
            && pending.data.len() + data.len() <= OUTPUT_COALESCE_BYTES
        {
            pending.data.extend_from_slice(data);
            return;
        }
        self.flush_output();
        let mut buf = Vec::with_capacity(OUTPUT_COALESCE_BYTES.min(data.len().max(64 * 1024)));
        buf.extend_from_slice(data);
        self.x.pending_output = Some(PendingOutput { client, id, stream, data: buf });
    }

    /// Sends coalesced guest output.
    pub(crate) fn flush_output(&mut self) {
        let Some(pending) = self.x.pending_output.take() else { return };
        let out = px::ExecOutputRef {
            client: pending.client,
            id: pending.id,
            stream: pending.stream,
            data: &pending.data,
        };
        if !self.ctl.send(px::EXEC_OUTPUT, 0, &out) {
            self.x.inflight.shift_remove(&pending.id);
            self.x.stdin_allowed.remove(&pending.id);
            self.x.stdin_credits.remove(&pending.id);
        }
    }

    pub(crate) fn guest_exec_response(&mut self, id: u32, p: &Fields<'_>) {
        let exit_code = p.int("exit_code").and_then(|c| i32::try_from(c).ok());
        let signal = p.int("signal").and_then(|s| i32::try_from(s).ok());
        if self.debug_enabled("exec") {
            let sig = signal.map(|s| format!(" signal={s}")).unwrap_or_default();
            self.emit_debug(
                "exec",
                format!(
                    "exec done id={id} exit={}{sig}",
                    exit_code.map(|c| c.to_string()).unwrap_or_default()
                ),
            );
        }
        if let Some(&client) = self.x.inflight.get(&id) {
            let resp = px::ExecResponse { client, id, exit_code: exit_code.unwrap_or(1), signal };
            self.ctl.send(px::EXEC_RESPONSE, 0, &resp);
        }
        self.x.forget(id);
        self.x.ended(id);
        self.schedule_idle_pause();
    }

    pub(crate) fn guest_stdin_window(&mut self, id: u32, p: &Fields<'_>) {
        let Some(credits) = p.number("stdin") else { return };
        if credits <= 0.0 {
            return;
        }
        if !self.x.inflight.contains_key(&id) {
            return;
        }
        let prev = self.x.stdin_credits.get(&id).copied().unwrap_or(0);
        let next = (prev + credits.trunc() as u64).min(u64::from(u32::MAX));
        self.x.stdin_credits.insert(id, next);
        if !self.flush_stdin_for(id) {
            self.x.io_flush_scheduled = true;
        }
    }

    /// The exec part of the guest `error` handler; returns after routing the
    /// error to an exec or a file operation.
    pub(crate) fn guest_exec_or_file_error(&mut self, id: u32, code: &str, message: &str) {
        let client = self.x.inflight.get(&id).copied();
        let tracked = self.x.started_execs.contains(&id) || client.is_some();
        if tracked && matches!(code, "stdin_backpressure" | "stdin_chunk_too_large") {
            // advisory: the exec keeps running
            return;
        }
        if let Some(client) = client {
            self.client_exec_error(client, id, code, message);
            self.x.forget(id);
            self.x.ended(id);
        } else if self.f.ops.contains_key(&id) {
            self.reject_file_op(id, code, &format!("{code}: {message}"));
        } else if self.x.started_execs.contains(&id) {
            // orphaned exec (client disconnected)
            self.x.forget(id);
            self.x.ended(id);
        } else if id == 0
            && let Some(active) = self.f.active
        {
            self.reject_file_op(active, code, &format!("{code}: {message}"));
        }
    }
}

fn describe_exec(f: &Fields<'_>) -> String {
    let id = f.int("id").map(|i| i.to_string()).unwrap_or_default();
    let cmd = f.text("cmd").unwrap_or("");
    let cwd = f.text("cwd").map(|c| format!(" cwd={c}")).unwrap_or_default();
    let argv = f
        .get("argv")
        .and_then(fields::string_list)
        .filter(|a| !a.is_empty())
        .map(|a| format!(" argv={}", json_list(&a)))
        .unwrap_or_default();
    let env_keys: Vec<String> = f
        .get("env")
        .and_then(fields::string_list)
        .unwrap_or_default()
        .iter()
        .map(|e| e.split('=').next().unwrap_or("").to_string())
        .filter(|k| !k.is_empty())
        .collect();
    let env = if env_keys.is_empty() {
        String::new()
    } else {
        format!(" envKeys={}", json_list(&env_keys))
    };
    let stdin = if f.truthy("stdin") { " stdin" } else { "" };
    let pty = if f.truthy("pty") { " pty" } else { "" };
    format!("exec start id={id} cmd={cmd}{cwd}{argv}{env}{stdin}{pty}")
}

fn json_list(items: &[String]) -> String {
    gondolin_wire::json::to_string(&gondolin_wire::ToValue::to_value(items))
}
