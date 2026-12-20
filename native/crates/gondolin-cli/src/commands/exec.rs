//! `gondolin exec`: VM mode (in-process VM) and socket mode (a running
//! session's IPC socket).

use std::io::Write;

use super::{host_env, parse_failure, render_error, usage};
use crate::args::{ExecArgs, parse_exec};
use crate::configure;
use crate::registry::{IpcClient, ServerMessage, next_message, resolve_socket};
use crate::session::{Session, label};
use crate::vm::{ExecEvent, ExecRequest};
use gondolind::util::{Either, select2};

/// `EXEC_OUTPUT_WINDOW_BYTES`
const SOCKET_WINDOW_BYTES: u32 = 1024 * 1024;

pub async fn run(argv: Vec<String>) -> i32 {
    let args = match parse_exec(&argv, &host_env) {
        Ok(a) => a,
        Err(e) => return parse_failure(e, &usage::exec()),
    };
    if args.commands.is_empty() && !args.common.print_configure {
        println!("{}", usage::exec());
        return 1;
    }
    if args.stdin && (args.sock.is_none() || args.commands.len() != 1) {
        eprintln!("--stdin requires --sock and exactly one command");
        return 1;
    }
    if let Some(sock) = &args.sock {
        return match resolve_socket(sock).await {
            Ok(path) => run_socket(&args, &path).await,
            Err(e) => {
                render_error(&e);
                1
            }
        };
    }
    run_vm(&args).await
}

/// Prints the configure payload (`--print-configure`).
pub async fn print_configure(prepared: Result<configure::Prepared, String>) -> i32 {
    match prepared {
        Ok(p) => {
            let out = gondolin_wire::json::to_string_pretty(&configure::printable(&p));
            println!("{out}");
            0
        }
        Err(e) => {
            render_error(&e);
            1
        }
    }
}

async fn run_vm(args: &ExecArgs) -> i32 {
    let prepared = configure::prepare(&args.common, None).await;
    if args.common.print_configure {
        return print_configure(prepared).await;
    }
    let prepared = match prepared {
        Ok(p) => p,
        Err(e) => {
            render_error(&e);
            return 1;
        }
    };
    let session = match Session::start(prepared, label()).await {
        Ok(s) => s,
        Err(e) => {
            render_error(&e);
            return 1;
        }
    };
    let run = async {
        let mut exit_code = 0;
        for command in &args.commands {
            let mut proc = session
                .vm
                .exec(ExecRequest {
                    cmd: command.cmd.clone(),
                    argv: command.argv.clone(),
                    env: command.env.clone(),
                    cwd: command.cwd.clone(),
                    ..Default::default()
                })
                .await;
            let (code, signal) = loop {
                match proc.next().await {
                    Some(ExecEvent::Output { stdout, data }) => {
                        let n = data.len() as u32;
                        if stdout {
                            let mut out = std::io::stdout().lock();
                            let _ = out.write_all(&data).and_then(|_| out.flush());
                            proc.grant(n, 0).await;
                        } else {
                            let mut err = std::io::stderr().lock();
                            let _ = err.write_all(&data);
                            proc.grant(0, n).await;
                        }
                    }
                    Some(ExecEvent::Exit { exit_code, signal }) => break (exit_code, signal),
                    Some(ExecEvent::Error { message, .. }) => return Err(message),
                    Some(ExecEvent::StdinAck(_)) => {}
                    None => return Err("exec ended without a result".to_string()),
                }
            };
            if let Some(sig) = signal {
                eprintln!("process exited due to signal {sig}");
            }
            if code != 0 && exit_code == 0 {
                exit_code = code;
            }
        }
        Ok(exit_code)
    };
    let snapshotting = &session;
    let main = async {
        match run.await {
            Ok(code) => code,
            Err(e) => {
                if !snapshotting.is_snapshotting() {
                    render_error(&e);
                }
                1
            }
        }
    };
    let code = session.run(main).await.unwrap_or(0);
    session.close().await;
    code
}

/// stdin message size of `exec --sock --stdin` in `bytes` (the daemon's
/// default `max_stdin_bytes`)
const STDIN_CHUNK_BYTES: usize = 64 * 1024;
/// Unacknowledged stdin above which reading stdin waits, in `bytes`
/// (`STDIN_HIGH_WATER_BYTES`)
const STDIN_HIGH_WATER_BYTES: u64 = 1024 * 1024;

async fn send(
    writer: &mut tokio::net::unix::OwnedWriteHalf,
    msg: &gondolin_wire::Value,
) -> Result<(), String> {
    crate::registry::write_client_frame(writer, msg).await.map_err(|e| e.to_string())
}

/// What the stdin thread read.
enum StdinRead {
    Data(Vec<u8>),
    Eof,
    Failed(String),
}

/// This process's stdin in chunks, read on a thread.
fn spawn_stdin_reader() -> tokio::sync::mpsc::Receiver<StdinRead> {
    let (tx, rx) = tokio::sync::mpsc::channel(4);
    std::thread::spawn(move || {
        use std::io::Read;
        use std::os::fd::FromRawFd;
        // fd 0 itself: std's stdin reports EBADF as an empty input
        // SAFETY: fd 0 stays open for the process; ManuallyDrop never closes it
        let mut stdin = std::mem::ManuallyDrop::new(unsafe { std::fs::File::from_raw_fd(0) });
        let mut buf = vec![0u8; STDIN_CHUNK_BYTES];
        loop {
            let item = match stdin.read(&mut buf) {
                Ok(0) => StdinRead::Eof,
                Ok(n) => StdinRead::Data(buf[..n].to_vec()),
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => StdinRead::Failed(e.to_string()),
            };
            let last = !matches!(item, StdinRead::Data(_));
            if tx.blocking_send(item).is_err() || last {
                return;
            }
        }
    });
    rx
}

/// Time `exec --sock --stdin` waits for the session's first `stdin_ack` once
/// it has sent [`STDIN_HIGH_WATER_BYTES`], for owners whose metadata does not
/// say they acknowledge stdin (owners before 0.15.0 never do; 0.15.0 does
/// but records no features). One deadline from the first stall, whatever
/// else arrives meanwhile.
const FIRST_STDIN_ACK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// Socket mode. The session hangs up a command whose client disconnects, so
/// this process exiting (or being killed) also ends the command (and what it
/// ends on a hang-up).
async fn run_socket(args: &ExecArgs, path: &str) -> i32 {
    // a current owner says in its metadata that it acknowledges stdin: no
    // guessing from silence then
    let acks_known =
        crate::registry::socket_features(path).is_some_and(|f| f.iter().any(|f| f == "stdin_ack"));
    let client = match IpcClient::connect(path).await {
        Ok(c) => c,
        Err(e) => {
            eprintln!("socket error: {e}");
            return 1;
        }
    };
    let IpcClient { mut writer, mut reader } = client;
    // a reader task keeps frames whole (reads are not cancelled by `select!`)
    let (msg_tx, mut messages) = tokio::sync::mpsc::unbounded_channel();
    tokio::spawn(async move {
        loop {
            let next = next_message(&mut reader).await;
            let end = !matches!(next, Ok(Some(_)));
            if msg_tx.send(next).is_err() || end {
                return;
            }
        }
    });
    let mut stdin = args.stdin.then(spawn_stdin_reader);
    let mut exit_code = 0;
    for command in &args.commands {
        let mut msg =
            gondolin_wire::value!({ "type": "exec", "id": command.id, "cmd": command.cmd });
        if !command.argv.is_empty() {
            msg["argv"] = gondolin_wire::value!(command.argv);
        }
        if !command.env.is_empty() {
            msg["env"] = gondolin_wire::value!(command.env);
        }
        if let Some(cwd) = &command.cwd {
            msg["cwd"] = gondolin_wire::value!(cwd);
        }
        if stdin.is_some() {
            msg["stdin"] = true.into();
        }
        msg["stdout_window"] = SOCKET_WINDOW_BYTES.into();
        msg["stderr_window"] = SOCKET_WINDOW_BYTES.into();
        if let Err(e) = send(&mut writer, &msg).await {
            eprintln!("socket error: {e}");
            return 1;
        }
        // stdin handed to the session and not acknowledged yet, in `bytes`
        let mut stdin_pending: u64 = 0;
        let mut acked_any = acks_known;
        let mut ack_deadline: Option<tokio::time::Instant> = None;
        loop {
            let reading = stdin.is_some() && stdin_pending < STDIN_HIGH_WATER_BYTES;
            let next = if reading {
                let rx = stdin.as_mut().unwrap();
                match select2(messages.recv(), rx.recv()).await {
                    Either::Left(m) => m.unwrap_or(Ok(None)),
                    Either::Right(chunk) => {
                        let out = match chunk {
                            Some(StdinRead::Data(data)) => {
                                stdin_pending += data.len() as u64;
                                let data = gondolin_wire::base64::encode(&data);
                                gondolin_wire::value!({ "type": "stdin", "id": command.id, "data": data })
                            }
                            Some(StdinRead::Eof) => {
                                stdin = None;
                                gondolin_wire::value!({ "type": "stdin", "id": command.id, "eof": true })
                            }
                            failed => {
                                // never pass a truncated input off as complete:
                                // leaving hangs the command up
                                let e = match failed {
                                    Some(StdinRead::Failed(e)) => e,
                                    _ => "the reader stopped".into(),
                                };
                                eprintln!("cannot read stdin: {e}");
                                return if exit_code == 0 { 1 } else { exit_code };
                            }
                        };
                        if let Err(e) = send(&mut writer, &out).await {
                            eprintln!("socket error: {e}");
                            return if exit_code == 0 { 1 } else { exit_code };
                        }
                        continue;
                    }
                }
            } else if stdin.is_some() && !acked_any {
                let deadline = *ack_deadline
                    .get_or_insert_with(|| tokio::time::Instant::now() + FIRST_STDIN_ACK_TIMEOUT);
                match tokio::time::timeout_at(deadline, messages.recv()).await {
                    Ok(m) => m.unwrap_or(Ok(None)),
                    Err(_) => {
                        eprintln!(
                            "error: the session acknowledged no stdin within 10 s (session owners before Gondolin 0.15.0 never do); --stdin needs a newer session owner"
                        );
                        return if exit_code == 0 { 1 } else { exit_code };
                    }
                }
            } else {
                messages.recv().await.unwrap_or(Ok(None))
            };
            match next {
                Ok(Some(ServerMessage::Output { id, stdout, data })) if id == command.id => {
                    let key = if stdout { "stdout" } else { "stderr" };
                    if stdout {
                        let mut out = std::io::stdout().lock();
                        let _ = out.write_all(&data).and_then(|_| out.flush());
                    } else {
                        let _ = std::io::stderr().lock().write_all(&data);
                    }
                    let _ = send(
                        &mut writer,
                        &gondolin_wire::value!({ "type": "exec_window", "id": id, (key): data.len() }),
                    )
                    .await;
                }
                Ok(Some(ServerMessage::Output { .. })) => {}
                Ok(Some(ServerMessage::Json(v))) => match v["type"].as_str() {
                    Some("stdin_ack") if v["id"].as_u64() == Some(command.id.into()) => {
                        let acked = v["bytes"].as_u64().unwrap_or(0);
                        acked_any = true;
                        stdin_pending = stdin_pending.saturating_sub(acked);
                    }
                    Some("exec_response") if v["id"].as_u64() == Some(command.id.into()) => {
                        if let Some(sig) = v.get("signal").filter(|s| !s.is_null()) {
                            eprintln!("process exited due to signal {sig}");
                        }
                        let code = v["exit_code"].as_i64().unwrap_or(1) as i32;
                        if code != 0 && exit_code == 0 {
                            exit_code = code;
                        }
                        break;
                    }
                    Some("error") => {
                        if v.get("id").is_some_and(|id| id.as_u64() != Some(command.id.into())) {
                            continue;
                        }
                        // advisory: too much queued stdin; the ack resumes it
                        if matches!(
                            v["code"].as_str(),
                            Some("stdin_backpressure" | "stdin_chunk_too_large")
                        ) {
                            continue;
                        }
                        eprintln!(
                            "error {}: {}",
                            v["code"].as_str().unwrap_or(""),
                            v["message"].as_str().unwrap_or("")
                        );
                        return if exit_code == 0 { 1 } else { exit_code };
                    }
                    _ => {}
                },
                Ok(None) => {
                    eprintln!("session connection closed before the command finished");
                    return if exit_code == 0 { 1 } else { exit_code };
                }
                Err(e) => {
                    eprintln!("socket error: {e}");
                    return if exit_code == 0 { 1 } else { exit_code };
                }
            }
        }
    }
    exit_code
}
