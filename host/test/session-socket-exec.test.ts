/**
 * Commands run through a session's IPC socket (`gondolin exec --sock`,
 * `gondolin attach`, programs speaking the socket protocol) live as long as
 * their client: a client that disconnects hangs its commands up (stdin
 * closed, SIGHUP to their process groups, SIGKILL after a short grace), so
 * cleanup handlers and shells end what they started; `exec_signal` reaches
 * the command, even right after it started; and `exec --sock --stdin`
 * streams stdin. Each test runs against a session owned by the SDK and,
 * when the static CLI is built, by the static CLI (its own IPC server).
 */

import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ensureGuestAssets } from "../src/assets.ts";
import { decodeOutputFrame } from "../src/sandbox/control-protocol.ts";
import {
  connectToSession,
  findSession,
  listSessions,
} from "../src/session-registry.ts";
import { VM } from "../src/vm/core.ts";
import { resolveNativeCli } from "./helpers/native-cli.ts";
import { scheduleForceExit, shouldSkipVmTests } from "./helpers/vm-fixture.ts";

const skip = shouldSkipVmTests()
  ? "hardware virtualization unavailable"
  : false;
const timeout = Number(process.env.WS_TIMEOUT ?? 120000);
const hostDir = path.join(import.meta.dirname, "..");
const nativeCli = resolveNativeCli();

test.after(() => scheduleForceExit());

type Owner = {
  socketPath: string;
  /** reads a guest file through the session's file API, if it has one */
  readFile?: (file: string) => Promise<string>;
  close: () => Promise<void>;
};

const owners = new Map<string, Promise<Owner>>();

/** A session owned by the SDK (with a small stdin chunk limit) */
async function sdkOwner(): Promise<Owner> {
  const vm = await VM.create({ sandbox: { maxStdinBytes: 16 * 1024 } });
  await vm.start();
  const session = await findSession(vm.id);
  assert.ok(session?.socketPath, "the VM registered no session socket");
  return {
    socketPath: session.socketPath,
    readFile: async (file) =>
      String(await vm.fs.readFile(file, { encoding: "utf8" })),
    close: () => vm.close(),
  };
}

/** A session owned by the static CLI (`gondolin exec -- sleep`) */
async function staticOwner(): Promise<Owner> {
  const child: ChildProcess = spawn(
    nativeCli!,
    ["exec", "--", "sleep", "3600"],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  for (let i = 0; i < 600; i++) {
    const s = (await listSessions()).find(
      (x) => x.pid === child.pid && x.alive,
    );
    if (s) {
      return {
        socketPath: s.socketPath,
        close: async () => {
          child.kill("SIGTERM");
          await new Promise((resolve) => child.once("exit", resolve));
        },
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill("SIGKILL");
  throw new Error("the static CLI registered no session");
}

function owner(name: string): Promise<Owner> {
  let o = owners.get(name);
  if (!o) {
    o = name === "sdk" ? sdkOwner() : staticOwner();
    owners.set(name, o);
  }
  return o;
}

test.after(async () => {
  for (const o of owners.values()) await (await o).close();
});

type Response = { exit_code: number; signal?: number };
type Client = ReturnType<typeof connectToSession> & {
  output: () => string;
  errors: Array<{ code: string; id?: number }>;
  waitResponse: (id: number, ms?: number) => Promise<Response | null>;
};

function connect(socketPath: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const responses = new Map<number, Response>();
    let out = "";
    const errors: Array<{ code: string; id?: number }> = [];
    const client = connectToSession(socketPath, {
      onConnect: () => resolve(wrapped),
      onJson: (message) => {
        if (message.type === "exec_response")
          responses.set(message.id, message);
        if (message.type === "error") errors.push(message);
      },
      onBinary: (frame) => {
        out += decodeOutputFrame(frame).data.toString();
      },
      onClose: (error) => {
        if (error) reject(error);
      },
    });
    const wrapped: Client = Object.assign(client, {
      output: () => out,
      errors,
      waitResponse: async (id: number, ms = 10000) => {
        for (let i = 0; i < ms / 20; i++) {
          const seen = responses.get(id);
          if (seen) return seen;
          await new Promise((r) => setTimeout(r, 20));
        }
        return null;
      },
    });
  });
}

let nextId = 1000;

/** Runs a shell script through the socket and returns its output */
async function run(socketPath: string, script: string): Promise<string> {
  const c = await connect(socketPath);
  const id = nextId++;
  try {
    c.send({ type: "exec", id, cmd: "/bin/sh", argv: ["-c", script] });
    const r = await c.waitResponse(id, 20000);
    assert.ok(r, `no response to ${script}`);
    return c.output();
  } finally {
    c.close();
  }
}

/** Guest processes whose command line matches the ERE `re` */
async function count(socketPath: string, re: string): Promise<number> {
  return Number(
    (await run(socketPath, `ps -o args | grep -cE '${re}' || true`)).trim(),
  );
}

async function waitForCount(
  socketPath: string,
  re: string,
  want: number,
  tries = 100,
): Promise<number> {
  let n = -1;
  for (let i = 0; i < tries; i++) {
    n = await count(socketPath, re);
    if (n === want) return n;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return n;
}

const b64 = (s: string) => Buffer.from(s).toString("base64");

const ownerNames = ["sdk", ...(nativeCli ? ["static"] : [])];

/**
 * Skip reason for tests that need this version's sandboxd (`exec-hangup` in
 * the guest image's manifest: it keeps a hung-up exec until its process
 * group is empty and signals a command right after it started)
 */
async function needsHangupImage(): Promise<string | false> {
  const assets = await ensureGuestAssets();
  try {
    const manifest = JSON.parse(
      fs.readFileSync(
        path.join(path.dirname(assets.kernelPath), "manifest.json"),
        "utf8",
      ),
    );
    if (manifest.features?.includes("exec-hangup")) return false;
  } catch {
    // no manifest
  }
  return "needs a guest image built with this version (exec-hangup)";
}

for (const ownerName of ownerNames) {
  const label = `session socket (${ownerName} owner)`;

  test(`${label}: a client that disconnects hangs its command up`, {
    skip,
    timeout,
  }, async () => {
    const { socketPath } = await owner(ownerName);
    const client = await connect(socketPath);
    client.send({
      type: "exec",
      id: 1,
      cmd: "/bin/sh",
      argv: ["-c", "sleep 301 & sleep 301"],
      stdin: true,
    });
    assert.equal(await waitForCount(socketPath, "^sleep 301", 2), 2);
    client.close();
    assert.equal(await waitForCount(socketPath, "^sleep 301", 0), 0);
  });

  test(`${label}: a hung-up command's cleanup handler runs and ends what it started`, {
    skip,
    timeout,
  }, async () => {
    const { socketPath } = await owner(ownerName);
    const marker = `/tmp/cleaned-${ownerName}-${process.pid}`;
    const client = await connect(socketPath);
    // its child runs in a session of its own: no group signal reaches it,
    // only the command's handler (as pi-env ends the commands it runs)
    client.send({
      type: "exec",
      id: 2,
      cmd: "/bin/sh",
      argv: [
        "-c",
        `trap 'kill $child; touch ${marker}; exit 0' HUP; setsid sleep 304 & child=$!; wait`,
      ],
      stdin: true,
    });
    assert.equal(await waitForCount(socketPath, "^sleep 304", 1), 1);
    client.close();
    assert.equal(await waitForCount(socketPath, "^sleep 304", 0), 0);
    assert.match(await run(socketPath, `ls ${marker}`), new RegExp(marker));
  });

  test(`${label}: a command that ignores the hang-up is killed after the grace`, {
    skip,
    timeout,
  }, async () => {
    const { socketPath } = await owner(ownerName);
    const client = await connect(socketPath);
    client.send({
      type: "exec",
      id: 3,
      cmd: "/bin/sh",
      argv: ["-c", "trap '' HUP; sleep 305 & sleep 305"],
    });
    assert.equal(await waitForCount(socketPath, "^sleep 305", 2), 2);
    const closed = Date.now();
    client.close();
    assert.equal(await waitForCount(socketPath, "^sleep 305", 0), 0);
    assert.ok(Date.now() - closed >= 1000, "killed before the grace");
  });

  test(`${label}: an interactive bash's background job ends with the hang-up`, {
    skip,
    timeout,
  }, async (t) => {
    const { socketPath } = await owner(ownerName);
    if (!(await run(socketPath, "command -v bash || true")).trim()) {
      return t.skip("the guest image has no bash");
    }
    const client = await connect(socketPath);
    client.send({
      type: "exec",
      id: 4,
      cmd: "bash",
      argv: ["-i"],
      pty: true,
      stdin: true,
      env: ["TERM=dumb"],
    });
    await new Promise((r) => setTimeout(r, 300));
    client.send({
      type: "stdin",
      id: 4,
      data: b64("sleep 306 &\nsleep 307\n"),
    });
    assert.equal(await waitForCount(socketPath, "^sleep 306", 1), 1);
    assert.equal(await waitForCount(socketPath, "^sleep 307", 1), 1);
    client.close();
    assert.equal(await waitForCount(socketPath, "^sleep 30[67]", 0), 0);
  });

  // needs this version's sandboxd (a signal right after the fork)
  test(`${label}: commands hung up or signalled right as they start do not survive`, {
    skip,
    timeout,
  }, async (t) => {
    const reason = await needsHangupImage();
    if (reason) return t.skip(reason);
    const { socketPath } = await owner(ownerName);
    for (let i = 0; i < 16; i++) {
      const c = await connect(socketPath);
      c.send({
        type: "exec",
        id: 10 + i,
        cmd: "sleep",
        argv: ["308"],
        stdin: true,
      });
      c.close();
    }
    const c = await connect(socketPath);
    try {
      for (let i = 0; i < 8; i++) {
        c.send({ type: "exec", id: 40 + i, cmd: "sleep", argv: ["309"] });
        c.send({ type: "exec_signal", id: 40 + i, signal: 9 });
      }
      for (let i = 0; i < 8; i++) {
        const r = await c.waitResponse(40 + i);
        assert.equal(r?.signal, 9, `exec ${40 + i}: ${JSON.stringify(r)}`);
      }
    } finally {
      c.close();
    }
    assert.equal(await waitForCount(socketPath, "^sleep 30[89]", 0), 0);
  });

  test(`${label}: a hung-up command blocked on its output ends`, {
    skip,
    timeout,
  }, async (t) => {
    const o = await owner(ownerName);
    // only the SDK owner can show the exec ended: file operations wait for
    // every running exec
    if (!o.readFile) return t.skip("the static owner has no file operations");
    const c = await connect(o.socketPath);
    // nobody grants credit: the writer blocks once its window is used up,
    // and it ignores the hang-up
    c.send({
      type: "exec",
      id: 50,
      cmd: "/bin/sh",
      argv: ["-c", "trap '' HUP; exec yes"],
      stdout_window: 65536,
    });
    for (let i = 0; i < 100 && c.output().length < 65536; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    c.close();
    const text = await Promise.race([
      o.readFile("/etc/hostname"),
      new Promise<string>((r) => setTimeout(() => r("timed out"), 5000)),
    ]);
    assert.notEqual(text, "timed out", "the exec never ended");
  });

  test(`${label}: refused control messages leave the command to its client`, {
    skip,
    timeout,
  }, async () => {
    const { socketPath } = await owner(ownerName);
    const c = await connect(socketPath);
    try {
      c.send({ type: "exec", id: 70, cmd: "sleep", argv: ["311"] });
      assert.equal(await waitForCount(socketPath, "^sleep 311", 1), 1);
      // refused by the daemon (rows 0; stdin to a command started without)
      c.send({ type: "pty_resize", id: 70, rows: 0, cols: 80 });
      c.send({ type: "stdin", id: 70, data: b64("x") });
      for (let i = 0; i < 100 && c.errors.length < 2; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.deepEqual(
        c.errors.map((e) => [e.code, e.id]),
        [
          ["invalid_request", 70],
          ["stdin_disabled", 70],
        ],
      );
      c.send({ type: "exec_signal", id: 70, signal: 15 });
      assert.equal((await c.waitResponse(70))?.signal, 15);
    } finally {
      c.close();
    }
  });

  test(`${label}: a same-group child that ignores the hang-up ends at the SIGKILL`, {
    skip,
    timeout,
  }, async (t) => {
    const reason = await needsHangupImage();
    if (reason) return t.skip(reason);
    const { socketPath } = await owner(ownerName);
    const c = await connect(socketPath);
    // its own output closed: the exec's pipes reach EOF when the shell ends
    c.send({
      type: "exec",
      id: 80,
      cmd: "/bin/sh",
      argv: [
        "-c",
        "(trap '' HUP; exec sleep 312) </dev/null >/dev/null 2>&1 & wait",
      ],
      stdin: true,
    });
    assert.equal(await waitForCount(socketPath, "^sleep 312", 1), 1);
    c.close();
    assert.equal(await waitForCount(socketPath, "^sleep 312", 0), 0);
  });

  test(`${label}: an invalid signal is refused without losing the command`, {
    skip,
    timeout,
  }, async () => {
    const { socketPath } = await owner(ownerName);
    const c = await connect(socketPath);
    try {
      c.send({ type: "exec", id: 60, cmd: "sleep", argv: ["310"] });
      assert.equal(await waitForCount(socketPath, "^sleep 310", 1), 1);
      c.send({ type: "exec_signal", id: 60, signal: 0 });
      for (let i = 0; i < 100 && c.errors.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.deepEqual(
        c.errors.map((e) => [e.code, e.id]),
        [["invalid_request", 60]],
      );
      c.send({ type: "exec_signal", id: 60, signal: 15 });
      assert.equal((await c.waitResponse(60))?.signal, 15);
    } finally {
      c.close();
    }
  });
}

/** The Node CLI and, when built, the static one */
function clis(): Array<[string, string[]]> {
  const list: Array<[string, string[]]> = [
    ["node", [process.execPath, path.join(hostDir, "bin", "gondolin.ts")]],
  ];
  if (nativeCli) list.push(["native", [nativeCli]]);
  return list;
}

function runCli(
  cli: string[],
  args: string[],
  stdio: { input?: Buffer; fd?: number },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const child = spawn(cli[0]!, [...cli.slice(1), ...args], {
    stdio: [stdio.fd ?? "pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout!.setEncoding("utf8").on("data", (d) => {
    stdout += d;
  });
  child.stderr!.setEncoding("utf8").on("data", (d) => {
    stderr += d;
  });
  if (stdio.input) child.stdin!.end(stdio.input);
  return new Promise((resolve) =>
    child.on("close", (status) => resolve({ status, stdout, stderr })),
  );
}

for (const [name, cli] of clis()) {
  // the SDK owner's stdin chunk limit is 16 KiB: the session splits the
  // CLI's 64 KiB messages
  test(`session socket (${name} cli): exec --sock --stdin streams stdin`, {
    skip,
    timeout,
  }, async () => {
    const { socketPath } = await owner("sdk");
    const input = Buffer.alloc(3 * 1024 * 1024 + 17, "x");
    const r = await runCli(
      cli,
      ["exec", "--sock", socketPath, "--stdin", "--", "/bin/sh", "-c", "wc -c"],
      { input },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), String(input.length), r.stderr);
  });

  test(`session socket (${name} cli): a stdin that cannot be read fails the command`, {
    skip,
    timeout,
  }, async (t) => {
    const { socketPath } = await owner("sdk");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-stdin-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    // a write-only descriptor: every read fails (EBADF)
    const fd = fs.openSync(path.join(dir, "writeonly"), "w");
    try {
      const r = await runCli(
        cli,
        ["exec", "--sock", socketPath, "--stdin", "--", "wc", "-c"],
        { fd },
      );
      assert.notEqual(r.status, 0, r.stdout);
      assert.match(r.stderr, /cannot read stdin/);
    } finally {
      fs.closeSync(fd);
    }
  });

  test(`session socket (${name} cli): a killed exec --sock takes its command along`, {
    skip,
    timeout,
  }, async () => {
    const { socketPath } = await owner("sdk");
    const child = spawn(
      cli[0]!,
      [
        ...cli.slice(1),
        "exec",
        "--sock",
        socketPath,
        "--",
        "/bin/sh",
        "-c",
        "sleep 303 & sleep 303",
      ],
      { stdio: "ignore" },
    );
    const closed = new Promise((resolve) => child.on("close", resolve));
    assert.equal(await waitForCount(socketPath, "^sleep 303", 2), 2);
    child.kill("SIGKILL");
    await closed;
    assert.equal(await waitForCount(socketPath, "^sleep 303", 0), 0);
  });
}

test("session socket (sdk owner): an escaped writer holding the output stops blocking the VM after the SIGKILL", {
  skip,
  timeout,
}, async (t) => {
  const reason = await needsHangupImage();
  if (reason) return t.skip(reason);
  const o = await owner("sdk");
  const c = await connect(o.socketPath);
  // outside the command's group: no signal reaches it, but it holds the
  // command's stdout and keeps writing
  c.send({
    type: "exec",
    id: 90,
    cmd: "/bin/sh",
    argv: ["-c", "setsid sh -c 'while :; do echo escaped; done' & sleep 1000"],
    stdout_window: 65536,
  });
  await new Promise((r) => setTimeout(r, 300));
  c.close();
  try {
    const text = await Promise.race([
      o.readFile!("/etc/hostname"),
      new Promise<string>((r) => setTimeout(() => r("timed out"), 6000)),
    ]);
    assert.notEqual(text, "timed out", "the exec still blocks file operations");
  } finally {
    await run(o.socketPath, "pkill -f 'while :; do echo escaped' || true");
  }
});

for (const vmm of ["krun", "qemu"] as const) {
  test(`session socket (${vmm}, cold start): a hang-up or a signal before the guest announced itself still ends the command`, {
    skip,
    timeout,
  }, async (t) => {
    const reason = await needsHangupImage();
    if (reason) return t.skip(reason);
    // no VFS: start() does not wait for the guest to speak
    let vm: VM;
    try {
      vm = await VM.create({ vfs: null, sandbox: { vmm } });
      await vm.start();
    } catch (err) {
      return t.skip(`${vmm} unavailable: ${(err as Error).message}`);
    }
    try {
      const { socketPath } = (await findSession(vm.id))!;
      const a = await connect(socketPath);
      a.send({ type: "exec", id: 1, cmd: "sleep", argv: ["313"], stdin: true });
      a.close();
      const b = await connect(socketPath);
      b.send({ type: "exec", id: 2, cmd: "sleep", argv: ["314"] });
      b.send({ type: "exec_signal", id: 2, signal: 9 });
      assert.equal((await b.waitResponse(2, 15000))?.signal, 9);
      b.close();
      assert.equal(await waitForCount(socketPath, "^sleep 31[34]", 0), 0);
    } finally {
      await vm.close();
    }
  });
}

test("session socket (sdk owner): stdin beyond the queue limit is refused without stranding the command", {
  skip,
  timeout,
}, async (t) => {
  const vm = await VM.create({
    sandbox: { maxStdinBytes: 16384, maxQueuedStdinBytes: 16384 },
  });
  t.after(() => vm.close());
  await vm.start();
  const { socketPath } = (await findSession(vm.id))!;
  const c = await connect(socketPath);
  try {
    c.send({
      type: "exec",
      id: 1,
      cmd: "/bin/sh",
      argv: ["-c", "sleep 1; wc -c > /tmp/counted"],
      stdin: true,
    });
    // one message far beyond what the session queues: split, and refused
    // past the limit
    c.send({
      type: "stdin",
      id: 1,
      data: Buffer.alloc(5 * 1024 * 1024).toString("base64"),
      eof: true,
    });
    for (
      let i = 0;
      i < 200 && !c.errors.some((e) => e.code === "payload_too_large");
      i++
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(
      c.errors.some((e) => e.code === "payload_too_large"),
      JSON.stringify(c.errors),
    );
    // still its client's: a signal reaches it
    c.send({ type: "exec_signal", id: 1, signal: 9 });
    assert.equal((await c.waitResponse(1))?.signal, 9);
  } finally {
    c.close();
  }
});
