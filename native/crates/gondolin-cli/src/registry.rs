//! The session registry shared with the Node CLI
//! (`host/src/session-registry.ts`): `<sessions>/<uuid>.json` metadata plus a
//! `<uuid>.sock` IPC socket.
//!
//! IPC framing: client → server `u32be length + JSON ClientMessage`; server →
//! client `u8 type + u32be length + payload` with type 0 = JSON
//! `ServerMessage`, type 1 = an output frame `[u8 stream (1 stdout, 2
//! stderr)][u32be id][data]`.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use gondolin_wire::Value as Json;
use gondolin_wire::{FromValue, ToValue};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::mpsc;

use crate::engine::{ClientEvent, Engine};
use gondolind::util::select2;

gondolin_wire::wire_struct! {
    /// Persisted session metadata (`SessionInfo`).
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct SessionInfo {
        pub id: String,
        pub pid: i64,
        pub socket_path: String as "socketPath",
        pub created_at: String as "createdAt",
        pub label: Option<String>,
        /// what the session's socket supports ([`SESSION_FEATURES`]; empty
        /// for owners from before this field)
        pub features: Vec<String> = Default::default(),
    }
}

/// What a session's IPC socket supports (`SESSION_FEATURES`): `stdin_ack`
/// messages for stdin, forwarded `exec_signal`, errors saying whether they
/// end the exec (`final`)
pub const SESSION_FEATURES: &[&str] = &["stdin_ack", "exec_signal", "final_errors"];

/// The features recorded in the metadata beside session socket `sock`
/// (`<uuid>.json`); `None` without metadata or features (older owners).
pub fn socket_features(sock: &str) -> Option<Vec<String>> {
    let meta = sock.strip_suffix(".sock")?;
    let text = std::fs::read_to_string(format!("{meta}.json")).ok()?;
    let value = gondolin_wire::json::parse(&text).ok()?;
    let info = SessionInfo::from_value(&value).ok()?;
    (!info.features.is_empty()).then_some(info.features)
}

/// A discovered session (`SessionEntry`).
#[derive(Debug, Clone)]
pub struct SessionEntry {
    pub info: SessionInfo,
    pub alive: bool,
}

/// `GONDOLIN_SESSIONS_DIR`, else `<cache>/gondolin/sessions`.
pub fn sessions_dir() -> PathBuf {
    std::env::var_os("GONDOLIN_SESSIONS_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| gondolin_assets::store::gondolin_cache_dir().join("sessions"))
}

fn ensure_dir() -> PathBuf {
    let dir = sessions_dir();
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn pid_alive(pid: i64) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else { return false };
    // SAFETY: signal 0 only checks for existence/permission.
    pid > 0 && unsafe { libc::kill(pid, 0) } == 0
}

async fn socket_alive(path: &str) -> bool {
    if !Path::new(path).exists() {
        return false;
    }
    matches!(
        tokio::time::timeout(Duration::from_millis(500), UnixStream::connect(path)).await,
        Ok(Ok(_))
    )
}

/// The metadata of a session of this process, not yet published.
pub fn session_info(id: &str, label: Option<String>) -> SessionInfo {
    let dir = ensure_dir();
    SessionInfo {
        id: id.into(),
        pid: std::process::id() as i64,
        socket_path: dir.join(format!("{id}.sock")).display().to_string(),
        created_at: crate::checkpoint::iso_now(),
        label,
        features: SESSION_FEATURES.iter().map(|f| f.to_string()).collect(),
    }
}

/// Publishes a session's metadata atomically (a temporary file renamed
/// into place): a concurrent `gc` never reads half of it. Its socket must
/// listen already.
pub fn publish(info: &SessionInfo) -> Result<(), String> {
    let dir = ensure_dir();
    let mut json = gondolin_wire::json::to_string_pretty(&info.to_value());
    json.push('\n');
    let tmp = dir.join(format!(".{}.json.tmp-{}", info.id, std::process::id()));
    let res = std::fs::write(&tmp, json)
        .and_then(|()| std::fs::rename(&tmp, dir.join(format!("{}.json", info.id))));
    if res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    res.map_err(|e| format!("cannot register session: {e}"))
}

/// Registers a live session (`registerSession`).
pub fn register(id: &str, label: Option<String>) -> Result<SessionInfo, String> {
    let info = session_info(id, label);
    publish(&info)?;
    Ok(info)
}

/// Removes a session's files (`unregisterSession`).
pub fn unregister(id: &str) {
    let dir = sessions_dir();
    let _ = std::fs::remove_file(dir.join(format!("{id}.json")));
    let _ = std::fs::remove_file(dir.join(format!("{id}.sock")));
}

fn read_infos() -> Vec<(String, Option<SessionInfo>)> {
    let dir = ensure_dir();
    let Ok(rd) = std::fs::read_dir(&dir) else { return Vec::new() };
    let mut out = Vec::new();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let Some(stem) = name.strip_suffix(".json") else { continue };
        let info = std::fs::read_to_string(e.path())
            .ok()
            .and_then(|s| gondolin_wire::json::parse(&s).ok())
            .and_then(|v| SessionInfo::from_value(&v).ok())
            .filter(|i| !i.id.is_empty() && !i.socket_path.is_empty());
        out.push((stem.to_string(), info));
    }
    out
}

/// Known sessions, newest first (`listSessions`).
pub async fn list() -> Vec<SessionEntry> {
    let mut out = Vec::new();
    for (_, info) in read_infos() {
        let Some(info) = info else { continue };
        let alive = pid_alive(info.pid) && socket_alive(&info.socket_path).await;
        out.push(SessionEntry { info, alive });
    }
    out.sort_by_key(|e| {
        std::cmp::Reverse(crate::checkpoint::parse_iso_millis(&e.info.created_at).unwrap_or(0))
    });
    out
}

/// Removes stale sessions and orphan sockets (`gcSessions`).
pub async fn gc() -> usize {
    let dir = ensure_dir();
    // one listing for the metadata and the sockets
    let names: Vec<String> = std::fs::read_dir(&dir)
        .map(|rd| rd.flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect())
        .unwrap_or_default();
    let mut removed = 0;
    for name in &names {
        if let Some(stem) = name.strip_suffix(".json") {
            if is_stale_entry(&dir, stem).await && is_stale_entry(&dir, stem).await {
                unregister(stem);
                removed += 1;
            }
        } else if let Some(id) = name.strip_suffix(".sock")
            && !names.contains(&format!("{id}.json"))
        {
            // a socket without metadata: a session still publishing it
            // listens already (or is about to: bound, not yet listening, so
            // a young one stays); only an old dead socket goes
            let sock = dir.join(name);
            let young = std::fs::symlink_metadata(&sock)
                .and_then(|m| m.modified())
                .is_ok_and(|t| t.elapsed().map_or(true, |age| age < REGISTRY_GRACE));
            if !young
                && !socket_alive(&sock.display().to_string()).await
                && !dir.join(format!("{id}.json")).exists()
            {
                let _ = std::fs::remove_file(&sock);
                removed += 1;
            }
        }
    }
    removed
}

/// How long a session's metadata may look stale while it is being set up
/// (an owner older than this version writes it before its socket listens)
const REGISTRY_GRACE: Duration = Duration::from_secs(10);

/// Whether the metadata `<stem>.json` names a session that is gone (its
/// owner died, or its socket does not answer), read again for each call:
/// `gc` asks twice before removing anything, so an entry replaced or
/// published meanwhile stays.
async fn is_stale_entry(dir: &Path, stem: &str) -> bool {
    let path = dir.join(format!("{stem}.json"));
    let young = std::fs::metadata(&path)
        .and_then(|m| m.modified())
        .is_ok_and(|t| t.elapsed().is_ok_and(|age| age < REGISTRY_GRACE));
    let info = std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| gondolin_wire::json::parse(&s).ok())
        .and_then(|v| SessionInfo::from_value(&v).ok())
        .filter(|i| !i.id.is_empty() && !i.socket_path.is_empty());
    match info {
        // gone meanwhile (removed by its owner): nothing to remove
        None if !path.exists() => false,
        None => !young,
        Some(info) if !pid_alive(info.pid) => true,
        Some(info) => !young && !socket_alive(&info.socket_path).await,
    }
}

/// Finds a session by id or unique prefix (`findSession`).
pub async fn find(query: &str) -> Result<Option<SessionEntry>, String> {
    let sessions = list().await;
    let needle = query.to_lowercase();
    if let Some(e) = sessions.iter().find(|s| s.info.id == needle) {
        return Ok(Some(e.clone()));
    }
    let matches: Vec<&SessionEntry> =
        sessions.iter().filter(|s| s.info.id.starts_with(&needle)).collect();
    match matches.len() {
        0 => Ok(None),
        1 => Ok(Some(matches[0].clone())),
        n => Err(format!(
            "ambiguous session prefix '{query}' matches {n} sessions:\n{}",
            matches.iter().map(|s| format!("  {}", s.info.id)).collect::<Vec<_>>().join("\n")
        )),
    }
}

// ---------------------------------------------------------------- framing

/// Writes a server frame (`sendFramed`).
pub async fn write_server_frame<W: AsyncWrite + Unpin>(
    w: &mut W,
    kind: u8,
    payload: &[u8],
) -> std::io::Result<()> {
    let mut buf = Vec::with_capacity(5 + payload.len());
    buf.push(kind);
    buf.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    buf.extend_from_slice(payload);
    w.write_all(&buf).await
}

/// Reads a server frame: `(type, payload)`; `None` at EOF.
pub async fn read_server_frame<R: AsyncRead + Unpin>(
    r: &mut R,
) -> std::io::Result<Option<(u8, Vec<u8>)>> {
    let mut head = [0u8; 5];
    match r.read_exact(&mut head).await {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_be_bytes(head[1..].try_into().unwrap()) as usize;
    if len > MAX_IPC_FRAME {
        return Err(std::io::Error::other("ipc frame too large"));
    }
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf).await?;
    Ok(Some((head[0], buf)))
}

/// Largest IPC frame accepted in `bytes`
const MAX_IPC_FRAME: usize = 16 * 1024 * 1024;

/// Writes a client frame (`u32be length + JSON`).
pub async fn write_client_frame<W: AsyncWrite + Unpin>(
    w: &mut W,
    msg: &Json,
) -> std::io::Result<()> {
    let payload = gondolin_wire::json::to_string(msg).into_bytes();
    let mut buf = Vec::with_capacity(4 + payload.len());
    buf.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    buf.extend_from_slice(&payload);
    w.write_all(&buf).await
}

async fn read_client_frame<R: AsyncRead + Unpin>(r: &mut R) -> std::io::Result<Option<Vec<u8>>> {
    let mut head = [0u8; 4];
    match r.read_exact(&mut head).await {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_be_bytes(head) as usize;
    if len > MAX_IPC_FRAME {
        return Err(std::io::Error::other("ipc frame too large"));
    }
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf).await?;
    Ok(Some(buf))
}

/// `encodeOutputFrame`
pub fn output_frame(id: u32, stdout: bool, data: &[u8]) -> Vec<u8> {
    let mut f = Vec::with_capacity(5 + data.len());
    f.push(if stdout { 1 } else { 2 });
    f.extend_from_slice(&id.to_be_bytes());
    f.extend_from_slice(data);
    f
}

/// `decodeOutputFrame`: `(id, stdout, data)`
pub fn parse_output_frame(f: &[u8]) -> Option<(u32, bool, &[u8])> {
    if f.len() < 5 {
        return None;
    }
    let stdout = match f[0] {
        1 => true,
        2 => false,
        _ => return None,
    };
    Some((u32::from_be_bytes(f[1..5].try_into().ok()?), stdout, &f[5..]))
}

// ---------------------------------------------------------------- server

/// Handles a `snapshot` IPC request: returns `(path, name)`; the session is
/// stopped afterwards by the owner.
pub type SnapshotFn = Arc<
    dyn Fn(String) -> futures_lite::BoxedFuture<Result<(String, String), SnapshotError>>
        + Send
        + Sync,
>;

/// A snapshot request that failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotError {
    pub message: String,
    /// where the VM's own disk was left (`recovery_path` in the answer)
    pub recovery_path: Option<String>,
    /// it was admitted (else refused, another snapshot of the session
    /// runs: its answer must not end the wait for that one)
    pub admitted: bool,
}

/// Shared id allocation of IPC clients.
struct Ids {
    /// internal exec ids in use (allocated from `0xffffffff` down)
    allocated: HashSet<u32>,
    next: u32,
}

const INTERNAL_ID_FLOOR: u32 = 0x8000_0000;

impl Ids {
    fn allocate(&mut self) -> Option<u32> {
        for _ in 0..=u32::MAX / 2 {
            if self.next < INTERNAL_ID_FLOOR {
                self.next = u32::MAX;
            }
            let candidate = self.next;
            self.next = self.next.wrapping_sub(1);
            if self.allocated.insert(candidate) {
                return Some(candidate);
            }
        }
        None
    }
}

/// The session IPC server (`SessionIpcServer`).
pub struct IpcServer {
    path: PathBuf,
    task: tokio::task::JoinHandle<()>,
}

/// What the IPC server needs from the VM.
pub struct IpcContext {
    pub engine: Arc<Engine>,
    /// allocates daemon client ids
    pub next_client: Arc<dyn Fn() -> u32 + Send + Sync>,
    pub snapshot: Option<SnapshotFn>,
    /// notified after an admitted snapshot request was answered (or its
    /// client was gone): `Ok` for a written snapshot (the session stopped),
    /// the error of a failed one
    pub snapshot_done: mpsc::UnboundedSender<Result<(), String>>,
    /// the session's stdin chunk limit in `bytes` (`max_stdin_bytes`):
    /// larger client messages are split
    pub max_stdin_bytes: usize,
    /// the session's default environment (`KEY=VALUE`), merged in front of
    /// each command's own like `vm.exec()` does
    pub default_env: Vec<String>,
}

/// `data` in chunks of at most `limit` bytes, each with whether it is the
/// last (one empty chunk for empty data).
pub fn stdin_chunks(data: &[u8], limit: usize) -> Vec<(&[u8], bool)> {
    if data.len() <= limit || limit == 0 {
        return vec![(data, true)];
    }
    let n = data.len().div_ceil(limit);
    data.chunks(limit).enumerate().map(|(i, c)| (c, i + 1 == n)).collect()
}

impl IpcServer {
    /// Listens on `path` (replacing a stale socket).
    pub fn start(path: &Path, ctx: IpcContext) -> Result<IpcServer, String> {
        let _ = std::fs::remove_file(path);
        let listener = UnixListener::bind(path)
            .map_err(|e| format!("cannot listen on {}: {e}", path.display()))?;
        let ctx = Arc::new(ctx);
        let ids = Arc::new(Mutex::new(Ids { allocated: HashSet::new(), next: u32::MAX }));
        let task = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let (ctx, ids) = (ctx.clone(), ids.clone());
                tokio::spawn(async move { serve_connection(stream, ctx, ids).await });
            }
        });
        Ok(IpcServer { path: path.to_path_buf(), task })
    }

    pub fn close(self) {
        self.task.abort();
        let _ = std::fs::remove_file(&self.path);
    }
}

fn error_json(code: &str, message: &str, id: Option<u32>) -> Json {
    let mut v = gondolin_wire::value!({ "type": "error", "code": code, "message": message });
    if let Some(id) = id {
        v["id"] = id.into();
    }
    v
}

/// An error of this server about request `id`, saying whether it ends that
/// request (`final`), as the daemon's errors do.
fn request_error(code: &str, message: &str, id: u32, terminal: bool) -> Json {
    let mut v = error_json(code, message, Some(id));
    v.insert("final", terminal);
    v
}

/// external → internal and internal → external exec ids
type IdMap = (HashMap<u32, u32>, HashMap<u32, u32>);

/// How long a snapshot's answer may wait for its client to read it (behind
/// output it has not read) before it counts as delivered and the connection
/// is dropped: a stalled client never holds up the stop, nor keeps its
/// commands after a refusal
pub const SNAPSHOT_ANSWER_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// A snapshot answer not delivered yet (`Some`), with an admitted
/// snapshot's outcome to report to `snapshot_done` once (`Some(Some(_))`; a
/// refusal reports nothing): when its answer was written, or its connection
/// failed or timed out
type SnapshotOutcome = Arc<Mutex<Option<Option<Result<(), String>>>>>;

fn report_snapshot(outcome: &SnapshotOutcome, done: &mpsc::UnboundedSender<Result<(), String>>) {
    if let Some(Some(result)) = outcome.lock().unwrap().take() {
        let _ = done.send(result);
    }
}

async fn serve_connection(stream: UnixStream, ctx: Arc<IpcContext>, ids: Arc<Mutex<Ids>>) {
    let (mut rd, wr) = stream.into_split();
    // all writes go through one task (ordering)
    // the third field: the answer to an admitted snapshot request (how it
    // went)
    type Outgoing = (u8, Vec<u8>, Option<SnapshotOutcome>);
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Outgoing>();
    let snapshot_done = ctx.snapshot_done.clone();
    // set when a snapshot's answer timed out: the connection ends
    let (cut_tx, cut_rx) = tokio::sync::watch::channel(false);
    let mut reader_cut = cut_rx.clone();
    let writer = {
        let snapshot_done = snapshot_done.clone();
        tokio::spawn(async move {
            let mut wr = wr;
            let write_all = async {
                while let Some((kind, payload, snapshot)) = out_rx.recv().await {
                    if write_server_frame(&mut wr, kind, &payload).await.is_err() {
                        if let Some(outcome) = snapshot {
                            report_snapshot(&outcome, &snapshot_done);
                        }
                        break;
                    }
                    if let Some(outcome) = snapshot {
                        let _ = wr.flush().await;
                        report_snapshot(&outcome, &snapshot_done);
                    }
                }
            };
            let mut cut_rx = cut_rx;
            let cut = async move {
                let _ = cut_rx.wait_for(|cut| *cut).await;
            };
            let _ = select2(Box::pin(write_all), Box::pin(cut)).await;
            // answers still queued are reported, not lost
            out_rx.close();
            while let Some((_, _, snapshot)) = out_rx.recv().await {
                if let Some(outcome) = snapshot {
                    report_snapshot(&outcome, &snapshot_done);
                }
            }
        })
    };
    let send_json = {
        let out = out_tx.clone();
        move |v: Json| {
            let _ = out.send((0, gondolin_wire::json::to_string(&v).into_bytes(), None));
        }
    };
    // external <-> internal exec ids
    let map: Arc<Mutex<IdMap>> = Arc::default();
    // ids of this connection's snapshots not answered yet
    let snapshot_ids: Arc<Mutex<HashSet<u32>>> = Arc::default();
    let mut client: Option<u32> = None;
    let mut pump: Option<tokio::task::JoinHandle<()>> = None;

    let release = |map: &Mutex<IdMap>, internal: u32| {
        let mut m = map.lock().unwrap();
        if let Some(ext) = m.1.remove(&internal) {
            m.0.remove(&ext);
        }
        ids.lock().unwrap().allocated.remove(&internal);
    };

    loop {
        // a snapshot answer that timed out ends the connection: its
        // commands are hung up like any disconnected client's
        let read = select2(
            Box::pin(read_client_frame(&mut rd)),
            Box::pin(async {
                let _ = reader_cut.wait_for(|cut| *cut).await;
            }),
        )
        .await;
        let frame = match read {
            gondolind::util::Either::Left(Ok(Some(f))) => f,
            _ => break,
        };
        let Ok(msg) = std::str::from_utf8(&frame)
            .map_err(|_| ())
            .and_then(|t| gondolin_wire::json::parse(t).map_err(|_| ()))
        else {
            send_json(error_json("invalid_request", "invalid framed JSON message", None));
            continue;
        };
        let t = msg["type"].as_str().unwrap_or("");
        let ext_id = msg["id"].as_u64().and_then(|v| u32::try_from(v).ok());
        match t {
            "boot" => {}
            "exec" => {
                let Some(ext) = ext_id else {
                    send_json(error_json("invalid_request", "exec requires a uint32 id", None));
                    continue;
                };
                if map.lock().unwrap().0.contains_key(&ext)
                    || snapshot_ids.lock().unwrap().contains(&ext)
                {
                    // not final: the id names a command that still runs
                    send_json(request_error(
                        "duplicate_id",
                        "request id already in use",
                        ext,
                        false,
                    ));
                    continue;
                }
                let Some(internal) = ids.lock().unwrap().allocate() else {
                    send_json(request_error(
                        "queue_full",
                        "no available internal request ids",
                        ext,
                        true,
                    ));
                    continue;
                };
                {
                    let mut m = map.lock().unwrap();
                    m.0.insert(ext, internal);
                    m.1.insert(internal, ext);
                }
                let c = match client {
                    Some(c) => c,
                    None => {
                        let c = (ctx.next_client)();
                        let mut events = ctx.engine.register_client(c);
                        ctx.engine
                            .send("client_open", &gondolin_proto::exec::ClientRef { client: c })
                            .await;
                        let (map2, ids2, out2) = (map.clone(), ids.clone(), out_tx.clone());
                        pump = Some(tokio::spawn(async move {
                            let send = |v: Json| {
                                let _ = out2.send((
                                    0,
                                    gondolin_wire::json::to_string(&v).into_bytes(),
                                    None,
                                ));
                            };
                            let release = |internal: u32| {
                                let mut m = map2.lock().unwrap();
                                if let Some(ext) = m.1.remove(&internal) {
                                    m.0.remove(&ext);
                                }
                                ids2.lock().unwrap().allocated.remove(&internal);
                            };
                            while let Some(ev) = events.recv().await {
                                let external = |id: u32| map2.lock().unwrap().1.get(&id).copied();
                                match ev {
                                    ClientEvent::Output { id, stdout, data } => {
                                        if let Some(ext) = external(id) {
                                            let _ = out2.send((
                                                1,
                                                output_frame(ext, stdout, &data),
                                                None,
                                            ));
                                        }
                                    }
                                    ClientEvent::Response { id, exit_code, signal } => {
                                        if let Some(ext) = external(id) {
                                            let mut v = gondolin_wire::value!({ "type": "exec_response", "id": ext, "exit_code": exit_code });
                                            if let Some(s) = signal {
                                                v["signal"] = s.into();
                                            }
                                            send(v);
                                            release(id);
                                        }
                                    }
                                    ClientEvent::StdinAck { id, bytes } => {
                                        if let Some(ext) = external(id) {
                                            send(
                                                gondolin_wire::value!({ "type": "stdin_ack", "id": ext, "bytes": bytes }),
                                            );
                                        }
                                    }
                                    ClientEvent::Error {
                                        id: Some(id),
                                        code,
                                        message,
                                        terminal,
                                    } => {
                                        if let Some(ext) = external(id) {
                                            let mut v = error_json(&code, &message, Some(ext));
                                            v.insert("final", terminal);
                                            send(v);
                                            // only an error that ends the exec
                                            // frees its id: a refused control
                                            // message leaves it running
                                            if terminal {
                                                release(id);
                                            }
                                        }
                                    }
                                    ClientEvent::Error { id: None, code, message, .. } => {
                                        send(error_json(&code, &message, None));
                                    }
                                    ClientEvent::Status(state) => {
                                        send(
                                            gondolin_wire::value!({ "type": "status", "state": state }),
                                        );
                                    }
                                    ClientEvent::Closed => break,
                                }
                            }
                        }));
                        client = Some(c);
                        c
                    }
                };
                let mut payload = msg.clone();
                {
                    let obj = &mut payload;
                    obj.remove("type");
                    obj.insert("id", internal);
                    obj.insert("client", c);
                    if !ctx.default_env.is_empty() {
                        let own: Vec<String> = obj
                            .get("env")
                            .and_then(|v| v.as_array())
                            .map(|a| {
                                a.iter().filter_map(|e| e.as_text().map(str::to_string)).collect()
                            })
                            .unwrap_or_default();
                        let env = crate::vm::merge_env(&ctx.default_env, &own);
                        obj.insert("env", gondolin_wire::value!(env));
                    }
                }
                ctx.engine.send("exec", &crate::configure::json_to_cbor(&payload)).await;
            }
            "stdin" | "pty_resize" | "exec_window" | "exec_signal" => {
                let internal = ext_id.and_then(|e| map.lock().unwrap().0.get(&e).copied());
                let (Some(internal), Some(c)) = (internal, client) else {
                    send_json(match ext_id {
                        Some(ext) => request_error("unknown_id", "request id not found", ext, true),
                        None => error_json("unknown_id", "request id not found", None),
                    });
                    continue;
                };
                if t == "exec_signal"
                    && !msg["signal"].as_u64().is_some_and(|s| (1..=64).contains(&s))
                {
                    // refused here too (not final): an older daemon would
                    // answer without `final`, which reads as the command's end
                    send_json(request_error(
                        "invalid_request",
                        "exec_signal requires a signal number between 1 and 64",
                        ext_id.unwrap_or(0),
                        false,
                    ));
                    continue;
                }
                let mut payload = msg.clone();
                {
                    let obj = &mut payload;
                    obj.remove("type");
                    obj.insert("id", internal);
                    obj.insert("client", c);
                }
                if t == "stdin" {
                    // stdin data is base64 over IPC, bytes for the daemon, in
                    // chunks of the session's limit (clients cannot learn it)
                    let bytes = match msg.get("data") {
                        Some(Json::Text(data)) => {
                            gondolin_wire::base64::decode(data).unwrap_or_default()
                        }
                        _ => Vec::new(),
                    };
                    let eof = msg["eof"].as_bool().unwrap_or(false);
                    for (data, last) in stdin_chunks(&bytes, ctx.max_stdin_bytes) {
                        let mut part = payload.clone();
                        part.insert("data", crate::configure::b64(data));
                        part.insert("eof", eof && last);
                        ctx.engine.send(t, &crate::configure::json_to_cbor(&part)).await;
                    }
                    continue;
                }
                ctx.engine.send(t, &crate::configure::json_to_cbor(&payload)).await;
            }
            "snapshot" => {
                let Some(ext) = ext_id else {
                    send_json(error_json("invalid_request", "snapshot requires a uint32 id", None));
                    continue;
                };
                // an id of this connection's running command or snapshot: a
                // duplicate (not final), before anything else
                if map.lock().unwrap().0.contains_key(&ext)
                    || snapshot_ids.lock().unwrap().contains(&ext)
                {
                    send_json(request_error(
                        "duplicate_id",
                        "request id already in use",
                        ext,
                        false,
                    ));
                    continue;
                }
                let Some(path) = msg["path"].as_str().filter(|p| !p.is_empty()).map(str::to_string)
                else {
                    send_json(request_error(
                        "invalid_request",
                        "snapshot requires a non-empty output path",
                        ext,
                        true,
                    ));
                    continue;
                };
                let Some(snapshot) = ctx.snapshot.clone() else {
                    send_json(request_error(
                        "unsupported",
                        "snapshot actions are not supported for this session",
                        ext,
                        true,
                    ));
                    continue;
                };
                let out = out_tx.clone();
                snapshot_ids.lock().unwrap().insert(ext);
                let ids_of_snapshots = snapshot_ids.clone();
                let (cut, snapshot_done) = (cut_tx.clone(), snapshot_done.clone());
                tokio::spawn(async move {
                    let result = snapshot(path).await;
                    ids_of_snapshots.lock().unwrap().remove(&ext);
                    let (v, done) = match result {
                        Ok((path, name)) => (
                            gondolin_wire::value!({ "type": "snapshot_response", "id": ext, "path": path, "name": name }),
                            Some(Ok(())),
                        ),
                        Err(e) => {
                            let mut v = request_error("snapshot_failed", &e.message, ext, true);
                            // the only copy of the VM's own disk: say where,
                            // not only in prose
                            if let Some(path) = &e.recovery_path {
                                v.insert("recovery_path", path.as_str());
                            }
                            (v, e.admitted.then(|| Err(e.message.clone())))
                        }
                    };
                    // a refusal reports no outcome, but gets the same
                    // delivery deadline
                    let outcome: SnapshotOutcome = Arc::new(Mutex::new(Some(done)));
                    let _ = out.send((
                        0,
                        gondolin_wire::json::to_string(&v).into_bytes(),
                        Some(outcome.clone()),
                    ));
                    tokio::time::sleep(SNAPSHOT_ANSWER_TIMEOUT).await;
                    if outcome.lock().unwrap().is_some() {
                        let _ = cut.send(true);
                        report_snapshot(&outcome, &snapshot_done);
                    }
                });
            }
            "lifecycle" => send_json(error_json(
                "unsupported",
                "lifecycle actions are not supported over attach IPC",
                None,
            )),
            _ => {}
        }
    }
    // cleanup: free ids, close the daemon client
    let internals: Vec<u32> = map.lock().unwrap().1.keys().copied().collect();
    for internal in internals {
        release(&map, internal);
    }
    if let Some(c) = client {
        ctx.engine.send("client_close", &gondolin_proto::exec::ClientRef { client: c }).await;
        ctx.engine.unregister_client(c);
    }
    if let Some(p) = pump {
        p.abort();
    }
    drop(out_tx);
    let _ = writer.await;
}

// ---------------------------------------------------------------- client

/// A connection to a session socket (`connectToSession`).
pub struct IpcClient {
    pub writer: tokio::net::unix::OwnedWriteHalf,
    pub reader: tokio::net::unix::OwnedReadHalf,
}

/// A message from a session.
#[derive(Debug)]
pub enum ServerMessage {
    Json(Json),
    Output { id: u32, stdout: bool, data: Vec<u8> },
}

impl IpcClient {
    pub async fn connect(path: &str) -> Result<IpcClient, String> {
        let s = UnixStream::connect(path)
            .await
            .map_err(|e| format!("cannot connect to session socket {path}: {e}"))?;
        let (reader, writer) = s.into_split();
        Ok(IpcClient { writer, reader })
    }

    pub async fn send(&mut self, msg: &Json) -> Result<(), String> {
        write_client_frame(&mut self.writer, msg).await.map_err(|e| e.to_string())
    }
}

/// Reads the next server message; `None` at EOF.
pub async fn next_message(
    reader: &mut tokio::net::unix::OwnedReadHalf,
) -> Result<Option<ServerMessage>, String> {
    loop {
        let Some((kind, payload)) = read_server_frame(reader).await.map_err(|e| e.to_string())?
        else {
            return Ok(None);
        };
        match kind {
            0 => {
                if let Ok(v) = std::str::from_utf8(&payload)
                    .map_err(|_| ())
                    .and_then(|t| gondolin_wire::json::parse(t).map_err(|_| ()))
                {
                    return Ok(Some(ServerMessage::Json(v)));
                }
            }
            1 => {
                if let Some((id, stdout, data)) = parse_output_frame(&payload) {
                    return Ok(Some(ServerMessage::Output { id, stdout, data: data.to_vec() }));
                }
            }
            _ => {}
        }
    }
}

/// Resolves `--sock` (`resolveExecSocketPath`): a socket path, else a
/// session id or prefix of a running session.
pub async fn resolve_socket(value: &str) -> Result<String, String> {
    if value.contains('/') || Path::new(value).exists() {
        return Ok(value.to_string());
    }
    gc().await;
    match find(value).await? {
        Some(s) if s.alive => Ok(s.info.socket_path),
        _ => Err(format!("session not found or not running: {value}")),
    }
}

/// Futures without extra dependencies.
pub mod futures_lite {
    /// A boxed, sendable future.
    pub type BoxedFuture<T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send>>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_and_ids() {
        let f = output_frame(7, false, b"hi");
        assert_eq!(parse_output_frame(&f), Some((7, false, &b"hi"[..])));
        let mut ids = Ids { allocated: HashSet::new(), next: u32::MAX };
        assert_eq!(ids.allocate(), Some(u32::MAX));
        assert_eq!(ids.allocate(), Some(u32::MAX - 1));
    }

    #[test]
    fn info_format() {
        let info = SessionInfo {
            id: "x".into(),
            pid: 1,
            socket_path: "/s".into(),
            created_at: "2024-01-01T00:00:00.000Z".into(),
            label: None,
            features: vec!["stdin_ack".into()],
        };
        let s = gondolin_wire::json::to_string(&info.to_value());
        assert_eq!(
            s,
            r#"{"id":"x","pid":1,"socketPath":"/s","createdAt":"2024-01-01T00:00:00.000Z","features":["stdin_ack"]}"#
        );
        // older metadata has no features
        let old = gondolin_wire::json::parse(
            r#"{"id":"x","pid":1,"socketPath":"/s","createdAt":"2024-01-01T00:00:00.000Z"}"#,
        )
        .unwrap();
        assert!(SessionInfo::from_value(&old).unwrap().features.is_empty());
    }

    #[test]
    fn stdin_is_split_by_the_session_limit() {
        assert_eq!(stdin_chunks(b"abc", 4), vec![(&b"abc"[..], true)]);
        assert_eq!(stdin_chunks(b"", 4), vec![(&b""[..], true)]);
        assert_eq!(
            stdin_chunks(b"abcdefghij", 4),
            vec![(&b"abcd"[..], false), (&b"efgh"[..], false), (&b"ij"[..], true)]
        );
    }

    #[tokio::test]
    async fn server_frames_roundtrip() {
        let (mut a, mut b) = tokio::io::duplex(1024);
        write_server_frame(&mut a, 0, b"{}").await.unwrap();
        assert_eq!(read_server_frame(&mut b).await.unwrap(), Some((0, b"{}".to_vec())));
    }
}
