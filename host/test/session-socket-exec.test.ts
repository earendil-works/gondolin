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
    // nobody grants credit: the writer blocks once its window is used up;
    // it ignores the hang-up (killed after the grace, output still in the
    // pipe), or dies of it with a one-byte window. Also on images whose
    // sandboxd cannot close the pipes at the SIGKILL (the published image
    // until an image release): the daemon then drains a bounded tail.
    for (const [script, window] of [
      ["trap '' HUP; exec yes", 65536],
      ["exec yes", 1],
    ] as const) {
      const c = await connect(o.socketPath);
      c.send({
        type: "exec",
        id: 50,
        cmd: "/bin/sh",
        argv: ["-c", script],
        stdout_window: window,
      });
      for (let i = 0; i < 100 && c.output().length < window; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      c.close();
      const text = await Promise.race([
        o.readFile("/etc/hostname"),
        new Promise<string>((r) => setTimeout(() => r("timed out"), 6000)),
      ]);
      assert.notEqual(text, "timed out", `${script}: the exec never ended`);
    }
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
      // and by the socket server: a snapshot under the command's id
      c.send({ type: "snapshot", id: 70, path: "" });
      for (let i = 0; i < 100 && c.errors.length < 3; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.deepEqual(
        c.errors
          .map((e) => [e.code, e.id, (e as { final?: boolean }).final])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
        [
          ["invalid_request", 70, false],
          ["stdin_disabled", 70, false],
          ["duplicate_id", 70, false],
        ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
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
    const vm = await VM.create({ vfs: null, sandbox: { vmm } }).catch(
      (err: Error) => err,
    );
    if (vm instanceof Error) {
      return t.skip(`${vmm} unavailable: ${vm.message}`);
    }
    try {
      try {
        await vm.start();
      } catch (err) {
        return t.skip(`${vmm} unavailable: ${(err as Error).message}`);
      }
      const { socketPath } = (await findSession(vm.id))!;
      const a = await connect(socketPath);
      a.send({ type: "exec", id: 1, cmd: "sleep", argv: ["313"], stdin: true });
      a.close();
      const b = await connect(socketPath);
      b.send({ type: "exec", id: 2, cmd: "sleep", argv: ["314"] });
      b.send({ type: "exec_signal", id: 2, signal: 9 });
      // two signals before the guest spoke: both go, in order
      const c = await connect(socketPath);
      c.send({ type: "exec", id: 3, cmd: "sleep", argv: ["315"] });
      c.send({ type: "exec_signal", id: 3, signal: 9 });
      c.send({ type: "exec_signal", id: 3, signal: 18 });
      assert.equal((await b.waitResponse(2, 15000))?.signal, 9);
      assert.equal((await c.waitResponse(3, 15000))?.signal, 9);
      b.close();
      c.close();
      assert.equal(await waitForCount(socketPath, "^sleep 31[345]", 0), 0);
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

test("session socket (sdk owner): a zombie left in the hung-up command's group does not keep it", {
  skip,
  timeout,
}, async (t) => {
  const reason = await needsHangupImage();
  if (reason) return t.skip(reason);
  const o = await owner("sdk");
  const c = await connect(o.socketPath);
  // the background sleep stays in the group and dies; its parent left the
  // group (setsid without fork) and never waits: a zombie in the group
  c.send({
    type: "exec",
    id: 95,
    cmd: "/bin/sh",
    argv: [
      "-c",
      "(sleep 0.2 & exec setsid sleep 1001 </dev/null >/dev/null 2>&1) & wait",
    ],
  });
  await new Promise((r) => setTimeout(r, 500));
  c.close();
  try {
    const text = await Promise.race([
      o.readFile!("/etc/hostname"),
      new Promise<string>((r) => setTimeout(() => r("timed out"), 6000)),
    ]);
    assert.notEqual(text, "timed out", "the exec still blocks file operations");
  } finally {
    await run(o.socketPath, "pkill -x -f 'sleep 1001' || true");
  }
});

/**
 * A command's process group is never signalled once its number may name
 * another group: sandboxd keeps an exited command as a zombie until its exec
 * ends, so the number stays reserved, and a later command cannot get it (the
 * kernel is pushed to hand it out next with `ns_last_pid`; QEMU's kernel has
 * it, krun's does not). A hung-up command whose shell ended (its output held
 * by a process outside its group) then signals nothing else.
 */
test("session socket (sdk owner, qemu): a hung-up command's group number is never handed to another command", {
  skip,
  timeout,
}, async (t) => {
  const reason = await needsHangupImage();
  if (reason) return t.skip(reason);
  const vm = await VM.create({ sandbox: { vmm: "qemu" } });
  t.after(() => vm.close());
  try {
    await vm.start();
  } catch (err) {
    return t.skip(`qemu unavailable: ${(err as Error).message}`);
  }
  const { socketPath } = (await findSession(vm.id))!;
  const has = await vm.exec([
    "/bin/sh",
    "-c",
    "test -w /proc/sys/kernel/ns_last_pid",
  ]);
  if (has.exitCode !== 0) return t.skip("the guest kernel has no ns_last_pid");
  // A: its shell ends at once, a process outside its group keeps its
  // output open (the exec lasts, its group is empty)
  const a = await connect(socketPath);
  a.send({
    type: "exec",
    id: 1,
    cmd: "/bin/sh",
    argv: ["-c", "echo $$; setsid sleep 600 & exit 0"],
  });
  for (let i = 0; i < 100 && !a.output().trim(); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const pgid = Number(a.output().trim().split("\n")[0]);
  await new Promise((r) => setTimeout(r, 300));
  // ask the kernel for A's number next
  await vm.exec([
    "/bin/sh",
    "-c",
    `echo ${pgid - 1} > /proc/sys/kernel/ns_last_pid`,
  ]);
  const b = await connect(socketPath);
  try {
    b.send({
      type: "exec",
      id: 2,
      cmd: "/bin/sh",
      argv: ["-c", "echo $$; exec sleep 30"],
    });
    for (let i = 0; i < 100 && !b.output().trim(); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.notEqual(
      Number(b.output().trim()),
      pgid,
      "A's number was handed out while its exec lasted",
    );
    // A goes away: its hang-up and SIGKILL reach nothing of B
    a.close();
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(await b.waitResponse(2, 10), null, "B was signalled");
    b.send({ type: "exec_signal", id: 2, signal: 15 });
    assert.equal((await b.waitResponse(2))?.signal, 15);
  } finally {
    a.close();
    b.close();
    await run(socketPath, "pkill -x -f 'sleep 600' || true");
  }
});

/**
 * Where sandboxd cannot read its children list it reaps every child at once
 * (commands included). A later command handed the number of an earlier one
 * that was reaped already gets its own exit, and file operations go on
 * (QEMU: `ns_last_pid`; the list is hidden with a bind mount in this VM).
 */
test("session socket (sdk owner, qemu): without the children list a reused number keeps its own exit", {
  skip,
  timeout,
}, async (t) => {
  const reason = await needsHangupImage();
  if (reason) return t.skip(reason);
  const vm = await VM.create({ sandbox: { vmm: "qemu" } });
  t.after(() => vm.close());
  try {
    await vm.start();
  } catch (err) {
    return t.skip(`qemu unavailable: ${(err as Error).message}`);
  }
  const { socketPath } = (await findSession(vm.id))!;
  const has = await vm.exec([
    "/bin/sh",
    "-c",
    "test -w /proc/sys/kernel/ns_last_pid",
  ]);
  if (has.exitCode !== 0) return t.skip("the guest kernel has no ns_last_pid");
  const hidden = await vm.exec([
    "/bin/sh",
    "-c",
    "mkdir -p /tmp/no-task && mount --bind /tmp/no-task /proc/1/task && ! test -e /proc/self/task/1/children",
  ]);
  if (hidden.exitCode !== 0)
    return t.skip(`cannot hide the list: ${hidden.stderr}`);
  // A: its shell ends at once (reaped), a process outside its group keeps
  // its output open
  const a = await connect(socketPath);
  a.send({
    type: "exec",
    id: 1,
    cmd: "/bin/sh",
    argv: ["-c", "echo $$; setsid sleep 600 & exit 0"],
  });
  for (let i = 0; i < 100 && !a.output().trim(); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const pid = Number(a.output().trim().split("\n")[0]);
  await new Promise((r) => setTimeout(r, 300));
  await vm.exec([
    "/bin/sh",
    "-c",
    `echo ${pid - 1} > /proc/sys/kernel/ns_last_pid`,
  ]);
  const b = await connect(socketPath);
  try {
    b.send({
      type: "exec",
      id: 2,
      cmd: "/bin/sh",
      argv: ["-c", "echo $$; exit 3"],
    });
    const response = await b.waitResponse(2, 10_000);
    assert.equal(Number(b.output().trim()), pid, "B did not reuse A's number");
    assert.equal(response?.exit_code, 3, "B's exit was lost");
    // A ends with its client (its output closed at the SIGKILL): nothing
    // keeps the file operations waiting
    a.close();
    await new Promise((r) => setTimeout(r, 2500));
    const text = await Promise.race([
      vm.fs.readFile("/etc/hostname", { encoding: "utf8" }),
      new Promise<string>((r) => setTimeout(() => r("timed out"), 5000)),
    ]);
    assert.notEqual(text, "timed out");
  } finally {
    a.close();
    b.close();
    await run(socketPath, "pkill -x -f 'sleep 600' || true");
  }
});

/**
 * An SDK on a daemon older than its errors' `final` (an overridden or
 * remote gondolind): its sessions do not claim `final_errors`, and an
 * invalid signal is still refused without losing the command.
 * `GONDOLIN_TEST_OLD_NATIVE_COMMAND`: the older daemon's command line.
 */
test("session socket (sdk owner, older daemon): no false final_errors, invalid signals still refused", {
  skip: !process.env.GONDOLIN_TEST_OLD_NATIVE_COMMAND
    ? "set GONDOLIN_TEST_OLD_NATIVE_COMMAND to an older gondolind's command line"
    : skip,
  timeout,
}, async (t) => {
  const command = process.env.GONDOLIN_TEST_OLD_NATIVE_COMMAND!.split(" ");
  const vm = await VM.create({
    native: { command, remote: true, image: "alpine-base:latest" },
    // the older daemon finds no krun runner of this checkout
    sandbox: { vmm: "qemu" },
  });
  t.after(() => vm.close());
  await vm.start();
  const session = (await findSession(vm.id))!;
  assert.ok(
    !session.features?.includes("final_errors"),
    JSON.stringify(session.features),
  );
  const c = await connect(session.socketPath);
  try {
    c.send({ type: "exec", id: 7, cmd: "sleep", argv: ["30"] });
    await new Promise((r) => setTimeout(r, 300));
    c.send({ type: "exec_signal", id: 7, signal: 99 });
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(
      c.errors.map((e) => [e.code, (e as { final?: boolean }).final]),
      [["invalid_request", false]],
    );
    c.send({ type: "exec_signal", id: 7, signal: 9 });
    assert.equal((await c.waitResponse(7))?.signal, 9);
  } finally {
    c.close();
  }
});

test("session socket (sdk owner): an escaped writer stops holding the exec once it ends, also on older images", {
  skip,
  timeout,
}, async () => {
  const o = await owner("sdk");
  const c = await connect(o.socketPath);
  // outside the command's group, writing to its stdout without pause:
  // past the drain's allowance (older images) its credit comes slowly
  c.send({
    type: "exec",
    id: 96,
    cmd: "/bin/sh",
    argv: ["-c", "setsid yes escaped-96 & sleep 1000"],
    stdout_window: 65536,
  });
  await new Promise((r) => setTimeout(r, 300));
  c.close();
  // the allowance runs out (16 MiB after the SIGKILL on older images)
  await new Promise((r) => setTimeout(r, 4000));
  await run(o.socketPath, "pkill -f 'yes escaped-9[6]' || true");
  const text = await Promise.race([
    o.readFile!("/etc/hostname"),
    new Promise<string>((r) => setTimeout(() => r("timed out"), 6000)),
  ]);
  assert.notEqual(text, "timed out", "the exec still blocks file operations");
});

for (const vmm of ["krun", "qemu"] as const) {
  test(`session socket (${vmm}, stalled guest): commands whose client left while it was stalled end`, {
    skip,
    timeout,
  }, async (t) => {
    const vm = await VM.create({ vfs: null, sandbox: { vmm } }).catch(
      (err: Error) => err,
    );
    if (vm instanceof Error) return t.skip(`${vmm} unavailable: ${vm.message}`);
    try {
      try {
        await vm.start();
      } catch (err) {
        return t.skip(`${vmm} unavailable: ${(err as Error).message}`);
      }
      const pid = vm.getHostPid();
      if (!pid) return t.skip("no local VMM");
      const { socketPath } = (await findSession(vm.id))!;
      // the guest is held (the daemon's side of a slow boot: the hang-ups
      // wait; the delayed-announcement path is covered by gondolind's unit
      // tests)
      process.kill(pid, "SIGSTOP");
      try {
        for (const n of [321, 322, 323]) {
          const c = await connect(socketPath);
          c.send({
            type: "exec",
            id: n,
            cmd: "sleep",
            argv: [String(n)],
            stdin: true,
          });
          c.close();
        }
        await new Promise((r) => setTimeout(r, 2000));
      } finally {
        process.kill(pid, "SIGCONT");
      }
      assert.equal(await waitForCount(socketPath, "^sleep 32[123]", 0, 60), 0);
    } finally {
      await vm.close();
    }
  });
}
