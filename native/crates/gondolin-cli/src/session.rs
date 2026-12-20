//! A registered session: a started [`Vm`] plus its registry entry and IPC
//! socket (`ensureSessionIpc`), so `list`/`attach`/`exec --sock`/`snapshot`
//! from either CLI reach it.

use std::sync::Arc;

use tokio::sync::mpsc;

use crate::configure::Prepared;
use crate::registry::{self, IpcContext, IpcServer};
use crate::vm::Vm;

pub struct Session {
    pub vm: Arc<Vm>,
    pub id: String,
    /// the session IPC socket (absent when the session is not attachable)
    pub socket_path: Option<String>,
    ipc: Option<IpcServer>,
    snapshot_done: tokio::sync::Mutex<mpsc::UnboundedReceiver<Result<(), String>>>,
    /// a snapshot request is being served (the VM stops underneath the
    /// command); cleared when it fails
    snapshotting: Arc<std::sync::atomic::AtomicU8>,
    /// the session's own stop began: no snapshot is admitted any more
    stop_requested: std::sync::atomic::AtomicBool,
}

/// `Session::snapshotting`: no snapshot is being served
const SNAPSHOT_IDLE: u8 = 0;
/// `Session::snapshotting`: a snapshot request is being served
const SNAPSHOT_BUSY: u8 = 1;
/// `Session::snapshotting`: the session's own stop began, none is admitted
const SNAPSHOT_REFUSED: u8 = 2;

impl Session {
    /// Starts the VM and registers it.
    pub async fn start(prepared: Prepared, label: String) -> Result<Session, String> {
        Session::start_until(prepared, label, std::future::pending::<String>()).await
    }

    /// [`Session::start`], given up when `cancel` resolves before the VM is
    /// up (see [`Vm::start_until`]).
    pub async fn start_until(
        prepared: Prepared,
        label: String,
        cancel: impl std::future::Future<Output = String>,
    ) -> Result<Session, String> {
        // the start timeout bounds the registry cleanup below too
        let timeout = crate::vm::start_timeout();
        let deadline = tokio::time::Instant::now() + timeout;
        let bounded = async move {
            use gondolind::util::{Either, select2};
            match select2(Box::pin(cancel), Box::pin(tokio::time::sleep_until(deadline))).await {
                Either::Left(why) => why,
                Either::Right(()) => format!(
                    "vm startup timed out after {}ms while waiting for guest readiness",
                    timeout.as_millis()
                ),
            }
        };
        let mut cancel = Box::pin(bounded);
        let vm = Vm::start_until(prepared, &mut cancel).await?;
        let id = crate::util::uuid_v4();
        // still part of the start (a registry with many entries takes a
        // while): a cancel or the start timeout ends it before anything is
        // published
        if let gondolind::util::Either::Right(why) =
            gondolind::util::select2(Box::pin(registry::gc()), cancel.as_mut()).await
        {
            vm.close().await;
            return Err(why);
        }
        // published once its socket listens (a concurrent gc takes a
        // session with metadata and no listening socket for a dead one)
        let info = registry::session_info(&id, Some(label));
        let (done_tx, snapshot_done) = mpsc::unbounded_channel();
        let snapshotting = Arc::new(std::sync::atomic::AtomicU8::new(SNAPSHOT_IDLE));
        let snapshot: registry::SnapshotFn = {
            let vm = vm.clone();
            let snapshotting = snapshotting.clone();
            Arc::new(move |path: String| {
                let vm = vm.clone();
                let snapshotting = snapshotting.clone();
                Box::pin(async move {
                    // one at a time: a second request is refused without
                    // touching the first (its flag, its answer); none once
                    // the session's own stop began
                    if let Err(now) = snapshotting.compare_exchange(
                        SNAPSHOT_IDLE,
                        SNAPSHOT_BUSY,
                        std::sync::atomic::Ordering::SeqCst,
                        std::sync::atomic::Ordering::SeqCst,
                    ) {
                        return Err(registry::SnapshotError {
                            message: if now == SNAPSHOT_REFUSED {
                                "cannot snapshot: the session is stopping".into()
                            } else {
                                "a checkpoint of this vm is already in progress".into()
                            },
                            recovery_path: None,
                            admitted: false,
                        });
                    }
                    // a failure keeps the flag until its answer was
                    // delivered ([`Session::snapshotted`]): no other
                    // snapshot is admitted before, so each reported outcome
                    // is that of the one admitted
                    vm.checkpoint(&path).await.map_err(|e| registry::SnapshotError {
                        message: e.message,
                        recovery_path: e.recovery_path,
                        admitted: true,
                    })
                })
            })
        };
        let next_client = {
            let vm = vm.clone();
            Arc::new(move || vm.client_id())
        };
        let ipc = IpcServer::start(
            std::path::Path::new(&info.socket_path),
            IpcContext {
                engine: vm.engine.clone(),
                next_client,
                snapshot: Some(snapshot),
                snapshot_done: done_tx,
                max_stdin_bytes: vm.prepared.configure["limits"]["max_stdin_bytes"]
                    .as_u64()
                    .map_or(64 * 1024, |n| n as usize),
                default_env: vm.prepared.env.clone(),
            },
        );
        // like the Node CLI, a session without IPC still runs (it just
        // cannot be attached to)
        let ipc = match ipc {
            Ok(ipc) => {
                if let Err(e) = registry::publish(&info) {
                    ipc.close();
                    registry::unregister(&id);
                    vm.close().await;
                    return Err(e);
                }
                Some(ipc)
            }
            Err(e) => {
                say!("warning: session {id} is not attachable: {e}");
                registry::unregister(&id);
                None
            }
        };
        Ok(Session {
            vm,
            id,
            socket_path: ipc.is_some().then(|| info.socket_path.clone()),
            ipc,
            snapshot_done: tokio::sync::Mutex::new(snapshot_done),
            snapshotting,
            stop_requested: std::sync::atomic::AtomicBool::new(false),
        })
    }

    /// Resolves once an admitted snapshot request was answered: `Ok` when
    /// it was written (it stopped this session), its error when it failed.
    /// A failed one's answer is out: another snapshot may be admitted now
    /// (none once the session's stop began).
    pub async fn snapshotted(&self) -> Result<(), String> {
        use std::sync::atomic::Ordering::SeqCst;
        match self.snapshot_done.lock().await.recv().await {
            Some(Err(e)) => {
                let next =
                    if self.stop_requested.load(SeqCst) { SNAPSHOT_REFUSED } else { SNAPSHOT_IDLE };
                let _ = self.snapshotting.compare_exchange(SNAPSHOT_BUSY, next, SeqCst, SeqCst);
                Err(e)
            }
            Some(Ok(())) => Ok(()),
            None => std::future::pending().await,
        }
    }

    /// Runs a command's main future. When a snapshot stops the VM meanwhile,
    /// waits for the snapshot to be answered and returns `None`; termination
    /// signals return their exit code. A failed snapshot changes nothing.
    pub async fn run<F: std::future::Future<Output = i32>>(&self, main: F) -> Option<i32> {
        use gondolind::util::{Either, select2};
        let mut main = std::pin::pin!(main);
        let mut termination = std::pin::pin!(crate::commands::termination());
        let code = loop {
            match select2(main.as_mut(), select2(termination.as_mut(), self.snapshotted())).await {
                Either::Left(code) => break code,
                Either::Right(Either::Left(code)) => return Some(code),
                Either::Right(Either::Right(Ok(()))) => return None,
                Either::Right(Either::Right(Err(_))) => continue,
            }
        };
        if self.is_snapshotting() {
            let wait = async {
                while self.snapshotted().await.is_err() {
                    if !self.is_snapshotting() {
                        return false;
                    }
                }
                true
            };
            if tokio::time::timeout(std::time::Duration::from_secs(120), wait)
                .await
                .unwrap_or(false)
            {
                return None;
            }
        }
        Some(code)
    }

    /// Whether a snapshot request is being served.
    pub fn is_snapshotting(&self) -> bool {
        self.snapshotting.load(std::sync::atomic::Ordering::SeqCst) == SNAPSHOT_BUSY
    }

    /// Refuses snapshot requests from now on, unless one is being served:
    /// `false` then (the caller waits for it, and calls this again if it
    /// failed before the VM stopped).
    pub fn refuse_snapshots(&self) -> bool {
        use std::sync::atomic::Ordering::SeqCst;
        // a snapshot being served goes to REFUSED once answered
        self.stop_requested.store(true, SeqCst);
        self.snapshotting
            .compare_exchange(SNAPSHOT_IDLE, SNAPSHOT_REFUSED, SeqCst, SeqCst)
            .map_or_else(|now| now == SNAPSHOT_REFUSED, |_| true)
    }

    /// Stops the VM and unregisters.
    pub async fn close(mut self) {
        if let Some(ipc) = self.ipc.take() {
            ipc.close();
        }
        registry::unregister(&self.id);
        self.vm.close().await;
    }
}

/// `sessionLabel`: the command line.
pub fn label() -> String {
    std::env::args().collect::<Vec<_>>().join(" ")
}
