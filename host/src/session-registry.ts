import fs from "node:fs";
import net from "node:net";
import path from "node:path";

import { gondolinCacheDir } from "./cache.ts";
import type { SandboxConnection } from "./sandbox/client.ts";
import {
  decodeOutputFrame,
  encodeOutputFrame,
  type ClientMessage,
  type ErrorMessage,
  type ExecCommandMessage,
  type ExecResponseMessage,
  type ExecSignalCommandMessage,
  type ExecWindowCommandMessage,
  type PtyResizeCommandMessage,
  type ServerMessage,
  type SnapshotCommandMessage,
  type SnapshotResponseMessage,
  type StdinCommandMessage,
} from "./sandbox/control-protocol.ts";
import { type EnvInput, mergeEnvInputs } from "./utils/env.ts";
import { errorMessage } from "./utils/error.ts";

const SESSIONS_DIR =
  process.env.GONDOLIN_SESSIONS_DIR ?? gondolinCacheDir("sessions");

const MAX_REQUEST_ID = 0xffffffff;
const INTERNAL_ID_FLOOR = 0x80000000;

/** persisted session metadata */
export type SessionInfo = {
  /** session uuid */
  id: string;
  /** host process pid */
  pid: number;
  /** unix socket path for IPC */
  socketPath: string;
  /** iso 8601 creation timestamp */
  createdAt: string;
  /** human-readable label */
  label?: string;
  /** what the session's socket supports (`SESSION_FEATURES`; absent for owners before this field) */
  features?: string[];
};

/**
 * What a session's IPC socket supports, recorded in its metadata: `stdin_ack`,
 * `stdin_ack` messages for stdin (owners before 0.15.0 sent none);
 * `exec_signal`, forwarded signals; `final_errors`, errors say whether they
 * end the exec (`final`)
 */
export const SESSION_FEATURES = ["stdin_ack", "exec_signal", "final_errors"];

/** discovered session entry */
export type SessionEntry = SessionInfo & {
  /** whether the session socket is connectable */
  alive: boolean;
};

function ensureSessionsDir(): string {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  return SESSIONS_DIR;
}

function metadataPath(id: string): string {
  return path.join(SESSIONS_DIR, `${id}.json`);
}

function socketPath(id: string): string {
  return path.join(SESSIONS_DIR, `${id}.sock`);
}

/** where session `id`'s socket goes (publish its metadata once it listens) */
export function sessionSocketPath(id: string): string {
  ensureSessionsDir();
  return socketPath(id);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isSocketAlive(sockPath: string, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    if (!fs.existsSync(sockPath)) {
      resolve(false);
      return;
    }

    const socket = net.createConnection({ path: sockPath });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, timeoutMs);

    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(true);
    });

    socket.once("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

/** register a live session */
export function registerSession(options: {
  id: string;
  label?: string;
  /** what its socket supports (default: {@link SESSION_FEATURES}) */
  features?: string[];
}): {
  socketPath: string;
  metadataPath: string;
} {
  ensureSessionsDir();

  const sockPath = socketPath(options.id);
  const metaPath = metadataPath(options.id);

  const info: SessionInfo = {
    id: options.id,
    pid: process.pid,
    socketPath: sockPath,
    createdAt: new Date().toISOString(),
    label: options.label,
    features: [...(options.features ?? SESSION_FEATURES)],
  };

  // atomically: a concurrent gc never reads half of it
  const tmp = path.join(
    path.dirname(metaPath),
    `.${options.id}.json.tmp-${process.pid}`,
  );
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(info, null, 2)}\n`);
    fs.renameSync(tmp, metaPath);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  return { socketPath: sockPath, metadataPath: metaPath };
}

/** unregister a session */
export function unregisterSession(id: string): void {
  try {
    fs.rmSync(metadataPath(id), { force: true });
  } catch {
    // ignore
  }

  try {
    fs.rmSync(socketPath(id), { force: true });
  } catch {
    // ignore
  }
}

/** list known sessions */
export async function listSessions(): Promise<SessionEntry[]> {
  const dir = ensureSessionsDir();
  let files: string[];

  try {
    files = fs.readdirSync(dir);
  } catch {
    return [];
  }

  const entries: SessionEntry[] = [];

  for (const file of files) {
    if (!file.endsWith(".json")) continue;

    const filePath = path.join(dir, file);

    try {
      const info = JSON.parse(fs.readFileSync(filePath, "utf8")) as SessionInfo;
      if (!info.id || !Number.isInteger(info.pid) || !info.socketPath) {
        continue;
      }

      const pidAlive = isPidAlive(info.pid);
      const sockAlive = pidAlive ? await isSocketAlive(info.socketPath) : false;

      entries.push({ ...info, alive: pidAlive && sockAlive });
    } catch {
      // ignore malformed metadata
    }
  }

  entries.sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
  );

  return entries;
}

/**
 * How long a session's metadata may look stale while it is being set up (an
 * owner older than this version writes it before its socket listens) in `ms`
 */
const REGISTRY_GRACE_MS = 10_000;

/**
 * Whether `<id>.json` names a session that is gone (its owner died, or its
 * socket does not answer), read again on each call: gc asks twice before it
 * removes anything, so an entry published or replaced meanwhile stays.
 */
async function isStaleEntry(dir: string, id: string): Promise<boolean> {
  const filePath = path.join(dir, `${id}.json`);
  let young = false;
  let info: SessionInfo | null = null;
  try {
    young = Date.now() - fs.statSync(filePath).mtimeMs < REGISTRY_GRACE_MS;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as SessionInfo;
    if (parsed.id && Number.isInteger(parsed.pid) && parsed.socketPath) {
      info = parsed;
    }
  } catch {
    // gone meanwhile, or not readable (yet)
    if (!fs.existsSync(filePath)) return false;
  }
  if (!info) return !young;
  if (!isPidAlive(info.pid)) return true;
  return !young && !(await isSocketAlive(info.socketPath));
}

/**
 * Collects stale sessions and orphan socket files. A session in setup is
 * left alone: its socket listens before its metadata is published, and a
 * socket that answers is never removed.
 */
export async function gcSessions(): Promise<number> {
  const dir = ensureSessionsDir();
  let files: string[];

  try {
    files = fs.readdirSync(dir);
  } catch {
    return 0;
  }

  let removed = 0;
  for (const file of files) {
    if (file.endsWith(".json")) {
      const id = file.replace(/\.json$/, "");
      if ((await isStaleEntry(dir, id)) && (await isStaleEntry(dir, id))) {
        unregisterSession(id);
        removed += 1;
      }
    } else if (file.endsWith(".sock")) {
      const id = file.replace(/\.sock$/, "");
      if (files.includes(`${id}.json`)) continue;
      const sock = path.join(dir, file);
      // bound but not yet listening (a session starting): a young socket
      // stays, only an old dead one goes
      let young = false;
      try {
        young = Date.now() - fs.lstatSync(sock).mtimeMs < REGISTRY_GRACE_MS;
      } catch {
        continue;
      }
      if (
        !young &&
        !(await isSocketAlive(sock)) &&
        !fs.existsSync(path.join(dir, `${id}.json`))
      ) {
        fs.rmSync(sock, { force: true });
        removed += 1;
      }
    }
  }
  return removed;
}

/** the session with exactly this id, without looking at any other */
export async function getSession(id: string): Promise<SessionEntry | null> {
  try {
    const info = JSON.parse(
      fs.readFileSync(metadataPath(id), "utf8"),
    ) as SessionInfo;
    if (info.id !== id || !Number.isInteger(info.pid) || !info.socketPath) {
      return null;
    }
    const alive =
      isPidAlive(info.pid) && (await isSocketAlive(info.socketPath));
    return { ...info, alive };
  } catch {
    return null;
  }
}

/** find a session by exact or prefix id */
export async function findSession(query: string): Promise<SessionEntry | null> {
  const sessions = await listSessions();
  const needle = query.toLowerCase();

  const exact = sessions.find((session) => session.id === needle);
  if (exact) return exact;

  const matches = sessions.filter((session) => session.id.startsWith(needle));
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0]!;

  throw new Error(
    `ambiguous session prefix '${query}' matches ${matches.length} sessions:\n` +
      matches.map((session) => `  ${session.id}`).join("\n"),
  );
}

/**
 * Whether an error ends its exec: the daemon says so (`final`); without the
 * field (older daemons) every error but the stdin advisories did.
 */
function endsExec(message: ErrorMessage): boolean {
  if (typeof message.final === "boolean") return message.final;
  return (
    message.code !== "stdin_backpressure" &&
    message.code !== "stdin_chunk_too_large"
  );
}

/**
 * How long an admitted snapshot's answer may wait for its client to read it
 * before it counts as delivered and the connection is dropped (`ms`)
 */
export const SNAPSHOT_ANSWER_TIMEOUT_MS = 10_000;

function sendFramed(
  socket: net.Socket,
  type: 0 | 1,
  payload: Buffer,
  onFlushed?: () => void,
): boolean {
  if (socket.destroyed || !socket.writable) return false;

  const header = Buffer.alloc(5);
  header.writeUInt8(type, 0);
  header.writeUInt32BE(payload.length, 1);

  try {
    socket.write(Buffer.concat([header, payload]), () => {
      onFlushed?.();
    });
    return true;
  } catch {
    return false;
  }
}

function sendJson(
  socket: net.Socket,
  message: ServerMessage,
  onFlushed?: () => void,
): boolean {
  return sendFramed(socket, 0, Buffer.from(JSON.stringify(message)), onFlushed);
}

/** A Linux signal number (1 to 64) */
function isValidSignal(signal: unknown): boolean {
  return (
    Number.isInteger(signal) &&
    (signal as number) >= 1 &&
    (signal as number) <= 64
  );
}

/**
 * An error of the socket server itself. With an id it says whether it ends
 * that request (`final`), as the daemon's errors do.
 */
function sendError(
  socket: net.Socket,
  code: string,
  message: string,
  id?: number,
  final?: boolean,
  onFlushed?: () => void,
): boolean {
  const payload: ErrorMessage = {
    type: "error",
    code,
    message,
    id,
  };
  if (id !== undefined && final !== undefined) payload.final = final;
  return sendJson(socket, payload, onFlushed);
}

type SessionSnapshotResult = {
  /** absolute path to the checkpoint `.qcow2` file */
  path: string;
  /** snapshot name */
  name: string;
  /** callback invoked after the response frame has been queued */
  onResponseQueued?: () => void | Promise<void>;
};

/**
 * `message` as stdin messages of at most `limit` data bytes each (the eof
 * flag on the last); unchanged without a limit or when it fits.
 */
export function splitStdin(
  message: StdinCommandMessage,
  limit: number | undefined,
): StdinCommandMessage[] {
  if (!limit || limit <= 0 || typeof message.data !== "string")
    return [message];
  const data = Buffer.from(message.data, "base64");
  if (data.length <= limit) return [message];
  const parts: StdinCommandMessage[] = [];
  for (let off = 0; off < data.length; off += limit) {
    const last = off + limit >= data.length;
    parts.push({
      type: "stdin",
      id: message.id,
      data: data.subarray(off, off + limit).toString("base64"),
      ...(last && message.eof ? { eof: true } : {}),
    });
  }
  return parts;
}

type SessionIpcServerHandlers = {
  /** the session's stdin chunk limit in `bytes` (`maxStdinBytes`): larger client messages are split */
  maxStdinBytes?: number;
  /** create a VM checkpoint for a running session */
  onSnapshot?: (
    message: SnapshotCommandMessage,
    /** settles once the response or error was written to the client (or it is gone) */
    answered: Promise<void>,
  ) => Promise<SessionSnapshotResult>;
  /** the session's default environment, merged in front of each command's own (as `vm.exec()` does) */
  defaultEnv?: EnvInput;
};

export class SessionIpcServer {
  private server: net.Server | null = null;
  private clients = new Set<net.Socket>();
  private allocatedInternalIds = new Set<number>();
  private nextInternalId = 0xffffffff;
  private readonly sockPath: string;
  private readonly connectToSandbox: (
    onMessage: (data: Buffer | string, isBinary: boolean) => void,
    onClose?: () => void,
  ) => SandboxConnection;
  private readonly handlers: SessionIpcServerHandlers;

  constructor(
    sockPath: string,
    connectToSandbox: (
      onMessage: (data: Buffer | string, isBinary: boolean) => void,
      onClose?: () => void,
    ) => SandboxConnection,
    handlers: SessionIpcServerHandlers = {},
  ) {
    this.sockPath = sockPath;
    this.connectToSandbox = connectToSandbox;
    this.handlers = handlers;
  }

  start(): void {
    if (this.server) return;

    try {
      fs.rmSync(this.sockPath, { force: true });
    } catch {
      // ignore
    }

    const server = net.createServer((socket) => {
      this.handleConnection(socket);
    });

    this.listening = new Promise<void>((resolve, reject) => {
      server.once("listening", () => resolve());
      server.once("error", reject);
    });
    // later errors are nobody's to handle
    this.listening.catch(() => {});
    server.on("error", () => {
      // ignore
    });

    server.listen(this.sockPath);
    this.server = server;
  }

  private listening: Promise<void> | null = null;

  /** Resolves once the socket listens (after `start()`), rejects if it cannot */
  async whenListening(): Promise<void> {
    if (!this.listening) throw new Error("the session socket was not started");
    await this.listening;
  }

  async close(): Promise<void> {
    for (const socket of this.clients) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
    this.clients.clear();

    if (this.server) {
      const server = this.server;
      this.server = null;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    try {
      fs.rmSync(this.sockPath, { force: true });
    } catch {
      // ignore
    }
  }

  private allocateInternalId(): number {
    for (let i = 0; i <= MAX_REQUEST_ID; i += 1) {
      if (
        this.nextInternalId < INTERNAL_ID_FLOOR ||
        this.nextInternalId === 0
      ) {
        this.nextInternalId = 0xffffffff;
      }

      const candidate = this.nextInternalId;
      this.nextInternalId = (this.nextInternalId - 1) >>> 0;

      if (candidate < INTERNAL_ID_FLOOR) continue;
      if (this.allocatedInternalIds.has(candidate)) continue;

      this.allocatedInternalIds.add(candidate);
      return candidate;
    }

    throw new Error("no available internal request ids");
  }

  private releaseInternalId(id: number): void {
    this.allocatedInternalIds.delete(id);
  }

  private handleConnection(socket: net.Socket): void {
    this.clients.add(socket);
    socket.setNoDelay(true);

    // Per-client id translation to keep each external channel independent.
    const externalToInternal = new Map<number, number>();
    const internalToExternal = new Map<number, number>();
    // ids of this connection's snapshots not answered yet
    const snapshotIds = new Set<number>();

    let connection: SandboxConnection | null = null;
    // snapshot requests of this socket not answered yet: the socket stays
    // open for their answers even when its sandbox connection ends (a
    // snapshot closes the VM's server underneath it)
    let pendingSnapshots = 0;
    let closeWhenAnswered = false;

    const ensureConnection = (): SandboxConnection | null => {
      if (connection) {
        return connection;
      }

      try {
        connection = this.connectToSandbox(
          (data, isBinary) => {
            if (isBinary) {
              try {
                const frame = Buffer.isBuffer(data) ? data : Buffer.from(data);
                const decoded = decodeOutputFrame(frame);
                const externalId = internalToExternal.get(decoded.id);
                if (externalId === undefined) {
                  return;
                }

                const remapped = encodeOutputFrame(
                  externalId,
                  decoded.stream,
                  decoded.data,
                );
                sendFramed(socket, 1, remapped);
              } catch {
                // ignore malformed frames
              }
              return;
            }

            let message: ServerMessage;
            try {
              message = JSON.parse(
                typeof data === "string" ? data : data.toString(),
              ) as ServerMessage;
            } catch {
              return;
            }

            if (message.type === "exec_response") {
              const externalId = internalToExternal.get(message.id);
              if (externalId === undefined) return;

              const remapped: ExecResponseMessage = {
                ...message,
                id: externalId,
              };

              sendJson(socket, remapped);

              const internalId = message.id;
              internalToExternal.delete(internalId);
              externalToInternal.delete(externalId);
              this.releaseInternalId(internalId);
              return;
            }

            if (message.type === "stdin_ack") {
              const externalId = internalToExternal.get(message.id);
              if (externalId === undefined) return;
              sendJson(socket, { ...message, id: externalId });
              return;
            }

            if (message.type === "error" && message.id !== undefined) {
              const externalId = internalToExternal.get(message.id);
              if (externalId === undefined) return;

              const remapped: ErrorMessage = {
                ...message,
                id: externalId,
              };

              sendJson(socket, remapped);

              // a refused control message leaves the exec running: keep it
              if (endsExec(message)) {
                const internalId = message.id;
                internalToExternal.delete(internalId);
                externalToInternal.delete(externalId);
                this.releaseInternalId(internalId);
              }
              return;
            }

            sendJson(socket, message);
          },
          () => {
            connection = null;
            if (pendingSnapshots > 0) {
              closeWhenAnswered = true;
              return;
            }
            socket.destroy();
          },
        );
      } catch (err) {
        const detail = errorMessage(err);
        sendError(socket, "ipc_unavailable", detail);
        socket.destroy();
        return null;
      }

      return connection;
    };

    let readBuffer = Buffer.alloc(0);
    let expectedLength: number | null = null;

    const handleExec = (message: ExecCommandMessage): void => {
      if (!Number.isInteger(message.id) || message.id < 0) {
        sendError(socket, "invalid_request", "exec requires a uint32 id");
        return;
      }

      if (externalToInternal.has(message.id) || snapshotIds.has(message.id)) {
        // not final: the id names a command that still runs
        sendError(
          socket,
          "duplicate_id",
          "request id already in use",
          message.id,
          false,
        );
        return;
      }

      let internalId: number;
      try {
        internalId = this.allocateInternalId();
      } catch (err) {
        const detail = errorMessage(err);
        sendError(socket, "queue_full", detail, message.id, true);
        return;
      }

      externalToInternal.set(message.id, internalId);
      internalToExternal.set(internalId, message.id);

      const conn = ensureConnection();
      if (!conn) {
        externalToInternal.delete(message.id);
        internalToExternal.delete(internalId);
        this.releaseInternalId(internalId);
        return;
      }

      const env = mergeEnvInputs(this.handlers.defaultEnv, message.env);
      try {
        conn.send({ ...message, id: internalId, ...(env ? { env } : {}) });
      } catch (err) {
        externalToInternal.delete(message.id);
        internalToExternal.delete(internalId);
        this.releaseInternalId(internalId);
        const detail = errorMessage(err);
        sendError(socket, "ipc_error", detail, message.id, true);
      }
    };

    const forwardMappedIdMessage = (
      message:
        | StdinCommandMessage
        | PtyResizeCommandMessage
        | ExecWindowCommandMessage
        | ExecSignalCommandMessage,
    ): void => {
      const internalId = externalToInternal.get(message.id);
      if (internalId === undefined) {
        sendError(
          socket,
          "unknown_id",
          "request id not found",
          message.id,
          true,
        );
        return;
      }
      if (message.type === "exec_signal" && !isValidSignal(message.signal)) {
        // refused here too (not final): an older daemon would answer
        // without `final`, which reads as the end of the command
        sendError(
          socket,
          "invalid_request",
          "exec_signal requires a signal number between 1 and 64",
          message.id,
          false,
        );
        return;
      }

      const conn = ensureConnection();
      if (!conn) return;

      try {
        if (message.type === "stdin") {
          // the session's stdin chunk limit: one oversized message becomes
          // several (clients cannot learn the limit)
          for (const part of splitStdin(message, this.handlers.maxStdinBytes)) {
            conn.send({ ...part, id: internalId });
          }
          return;
        }
        conn.send({ ...message, id: internalId } as ClientMessage);
      } catch (err) {
        const detail = errorMessage(err);
        sendError(socket, "ipc_error", detail, message.id, false);
      }
    };

    const handleSnapshot = (message: SnapshotCommandMessage): void => {
      if (!Number.isInteger(message.id) || message.id < 0) {
        sendError(socket, "invalid_request", "snapshot requires a uint32 id");
        return;
      }

      // an id of this connection's running command or snapshot: a
      // duplicate (not final), before anything else
      if (externalToInternal.has(message.id) || snapshotIds.has(message.id)) {
        sendError(
          socket,
          "duplicate_id",
          "request id already in use",
          message.id,
          false,
        );
        return;
      }

      if (!message.path || typeof message.path !== "string") {
        sendError(
          socket,
          "invalid_request",
          "snapshot requires a non-empty output path",
          message.id,
          true,
        );
        return;
      }

      if (!this.handlers.onSnapshot) {
        sendError(
          socket,
          "unsupported",
          "snapshot actions are not supported for this session",
          message.id,
          true,
        );
        return;
      }

      snapshotIds.add(message.id);
      let resolveAnswered!: () => void;
      const answered = new Promise<void>((resolve) => {
        resolveAnswered = resolve;
      });
      // the answer may wait behind output the client does not read: after
      // a while it counts as delivered and the connection is dropped, so a
      // stalled client never holds up the stop
      const sendAnswer = (payload: ServerMessage, onDone: () => void) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const done = () => {
          if (timer) clearTimeout(timer);
          onDone();
        };
        if (!sendJson(socket, payload, done)) {
          done();
          return;
        }
        timer = setTimeout(() => {
          socket.destroy();
          done();
        }, SNAPSHOT_ANSWER_TIMEOUT_MS);
      };
      pendingSnapshots += 1;
      let counted = true;
      const markAnswered = () => {
        resolveAnswered();
        if (!counted) return;
        counted = false;
        pendingSnapshots -= 1;
        if (pendingSnapshots === 0 && closeWhenAnswered) socket.destroy();
      };
      void this.handlers
        .onSnapshot(message, answered)
        .finally(() => snapshotIds.delete(message.id))
        .then((result) => {
          const response: SnapshotResponseMessage = {
            type: "snapshot_response",
            id: message.id,
            path: result.path,
            name: result.name,
          };

          const onResponseQueued = result.onResponseQueued;
          let done = false;
          const afterResponse = () => {
            if (done) return;
            done = true;
            markAnswered();
            if (!onResponseQueued) return;
            void Promise.resolve(onResponseQueued()).catch(() => {
              // ignore post-response cleanup errors
            });
          };
          // also when the client socket is already gone
          sendAnswer(response, afterResponse);
        })
        .catch((err) => {
          const payload: ErrorMessage = {
            type: "error",
            code: "snapshot_failed",
            message: errorMessage(err),
            id: message.id,
            final: true,
          };
          // the only copy of the VM's own disk: say where, not only in prose
          const recovery = (err as { recoveryPath?: unknown }).recoveryPath;
          if (typeof recovery === "string") payload.recovery_path = recovery;
          sendAnswer(payload, markAnswered);
        });
    };

    const handleMessage = (message: ClientMessage): void => {
      if (message.type === "boot") {
        // Attach clients connect to an already-running VM; ignore boot requests.
        return;
      }

      if (message.type === "exec") {
        handleExec(message);
        return;
      }

      if (message.type === "stdin") {
        forwardMappedIdMessage(message);
        return;
      }

      if (message.type === "pty_resize") {
        forwardMappedIdMessage(message);
        return;
      }

      if (message.type === "exec_window") {
        forwardMappedIdMessage(message);
        return;
      }

      if (message.type === "exec_signal") {
        forwardMappedIdMessage(message);
        return;
      }

      if (message.type === "snapshot") {
        handleSnapshot(message);
        return;
      }

      if (message.type === "lifecycle") {
        sendError(
          socket,
          "unsupported",
          "lifecycle actions are not supported over attach IPC",
        );
        return;
      }
    };

    socket.on("data", (chunk: Buffer) => {
      readBuffer = Buffer.concat([readBuffer, chunk]);

      while (true) {
        if (expectedLength === null) {
          if (readBuffer.length < 4) return;
          expectedLength = readBuffer.readUInt32BE(0);
          readBuffer = readBuffer.subarray(4);
        }

        if (readBuffer.length < expectedLength) return;

        const frame = readBuffer.subarray(0, expectedLength);
        readBuffer = readBuffer.subarray(expectedLength);
        expectedLength = null;

        try {
          const message = JSON.parse(frame.toString()) as ClientMessage;
          handleMessage(message);
        } catch {
          sendError(socket, "invalid_request", "invalid framed JSON message");
        }
      }
    });

    const cleanup = () => {
      this.clients.delete(socket);

      for (const internalId of internalToExternal.keys()) {
        this.releaseInternalId(internalId);
      }

      internalToExternal.clear();
      externalToInternal.clear();

      connection?.close();
      connection = null;
    };

    socket.on("error", cleanup);
    socket.on("close", cleanup);
    socket.on("end", cleanup);
  }
}

export type IpcClientCallbacks = {
  /** called after the external session IPC socket connects */
  onConnect?: () => void;
  /** called with JSON server messages */
  onJson: (message: ServerMessage) => void;
  /** called with binary output frames */
  onBinary: (data: Buffer) => void;
  /** called when the connection closes */
  onClose: (error?: Error) => void;
};

/** connect to an external session IPC socket */
export function connectToSession(
  sockPath: string,
  callbacks: IpcClientCallbacks,
): {
  send: (message: ClientMessage) => void;
  close: () => void;
} {
  const socket = net.createConnection({ path: sockPath });
  socket.setNoDelay(true);

  let closed = false;
  let readBuffer = Buffer.alloc(0);
  let expectedLength: number | null = null;
  let frameType: number | null = null;

  socket.on("connect", () => {
    callbacks.onConnect?.();
  });

  socket.on("data", (chunk: Buffer) => {
    readBuffer = Buffer.concat([readBuffer, chunk]);

    while (true) {
      if (expectedLength === null) {
        if (readBuffer.length < 5) return;
        frameType = readBuffer.readUInt8(0);
        expectedLength = readBuffer.readUInt32BE(1);
        readBuffer = readBuffer.subarray(5);
      }

      if (readBuffer.length < expectedLength) return;

      const frame = readBuffer.subarray(0, expectedLength);
      readBuffer = readBuffer.subarray(expectedLength);

      const type = frameType;
      expectedLength = null;
      frameType = null;

      if (type === 1) {
        callbacks.onBinary(Buffer.from(frame));
        continue;
      }

      try {
        const message = JSON.parse(frame.toString()) as ServerMessage;
        callbacks.onJson(message);
      } catch {
        // ignore malformed json frames
      }
    }
  });

  socket.on("error", (err) => {
    if (closed) return;
    closed = true;
    callbacks.onClose(err);
  });

  socket.on("close", () => {
    if (closed) return;
    closed = true;
    callbacks.onClose();
  });

  return {
    send(message: ClientMessage) {
      if (closed) return;
      const payload = Buffer.from(JSON.stringify(message));
      const header = Buffer.alloc(4);
      header.writeUInt32BE(payload.length, 0);
      socket.write(Buffer.concat([header, payload]));
    },
    close() {
      if (closed) return;
      closed = true;
      socket.destroy();
    },
  };
}

/**
 * The features a session socket's owner recorded in its metadata
 * (`<uuid>.json` beside `<uuid>.sock`); `null` when there is none, or it
 * records none (owners before Gondolin 0.16).
 */
export function sessionSocketFeatures(sockPath: string): string[] | null {
  if (!sockPath.endsWith(".sock")) return null;
  try {
    const info = JSON.parse(
      fs.readFileSync(`${sockPath.slice(0, -".sock".length)}.json`, "utf8"),
    ) as SessionInfo;
    return Array.isArray(info.features) ? info.features : null;
  } catch {
    return null;
  }
}
