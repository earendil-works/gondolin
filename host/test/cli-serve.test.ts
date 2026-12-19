/**
 * `gondolin serve` (Node CLI and, when built, the static CLI): a detached
 * serve keeps a VM running from a JSON configuration, other processes run
 * commands in it through its session socket, and SIGTERM syncs the guest
 * and stops it, so writes to a persistent root disk survive the next serve.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ensureGuestAssets } from "../src/assets.ts";
import { resolveNativeCli } from "./helpers/native-cli.ts";
import { scheduleForceExit, shouldSkipVmTests } from "./helpers/vm-fixture.ts";

const skip = shouldSkipVmTests()
  ? "hardware virtualization unavailable"
  : false;
const timeout = Number(process.env.WS_TIMEOUT ?? 120000);
const hostDir = path.join(import.meta.dirname, "..");

test.after(() => scheduleForceExit());

type Run = { code: number | null; stdout: string; stderr: string };

function run(cli: string[], args: string[], input?: string): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(cli[0]!, [...cli.slice(1), ...args], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d) => {
      stdout += d;
    });
    child.stderr.setEncoding("utf8").on("data", (d) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input ?? "");
  });
}

async function waitExit(pid: number): Promise<boolean> {
  for (let i = 0; i < 300; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

function clis(): Array<[string, string[]]> {
  const list: Array<[string, string[]]> = [
    ["node", [process.execPath, path.join(hostDir, "bin", "gondolin.ts")]],
  ];
  const native = resolveNativeCli();
  if (native) list.push(["native", [native]]);
  return list;
}

for (const [name, cli] of clis()) {
  test(`serve (${name} cli): detached VM, exec through its socket, clean stop`, {
    skip,
    timeout,
  }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-serve-"));
    const pids: number[] = [];
    t.after(() => {
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // gone
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const assets = await ensureGuestAssets();
    const disk = path.join(dir, "root.ext4");
    fs.copyFileSync(assets.rootfsPath, disk);
    fs.writeFileSync(path.join(dir, "given.txt"), "from the host\n");
    const config = JSON.stringify({
      rootDisk: { path: disk, format: "raw" },
      mounts: [{ host: dir, guest: "/workspace", readOnly: true }],
      env: { BOX: "serve-test" },
      cpus: 1,
      memory: "512M",
      label: `serve-test ${name}`,
    });
    const stateFile = path.join(dir, "state.json");

    const start = async () => {
      const started = await run(
        cli,
        [
          "serve",
          "--detach",
          "--state-file",
          stateFile,
          "--log",
          path.join(dir, "serve.log"),
        ],
        config,
      );
      assert.equal(started.code, 0, started.stderr);
      const ready = JSON.parse(started.stdout.trim()) as {
        session: string;
        socket: string;
        pid: number;
      };
      pids.push(ready.pid);
      assert.deepEqual(
        JSON.parse(fs.readFileSync(stateFile, "utf8")),
        ready,
        "the state file holds the ready line",
      );
      return ready;
    };
    const stop = async (pid: number) => {
      process.kill(pid, "SIGTERM");
      assert.ok(await waitExit(pid), "serve did not stop on SIGTERM");
      assert.equal(fs.existsSync(stateFile), false, "state file left behind");
    };

    const first = await start();
    const listed = await run(cli, ["list"]);
    assert.match(listed.stdout, new RegExp(`serve-test ${name}`));
    const r = await run(cli, [
      "exec",
      "--sock",
      first.socket,
      "--",
      "/bin/sh",
      "-c",
      "echo $BOX; cat /workspace/given.txt; mkdir -p /opt/box && echo kept > /opt/box/file",
    ]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "serve-test\nfrom the host\n");
    // the stop syncs the guest: the unsynced write reaches the disk
    await stop(first.pid);

    const second = await start();
    const again = await run(cli, [
      "exec",
      "--sock",
      second.session,
      "--",
      "/bin/cat",
      "/opt/box/file",
    ]);
    assert.equal(again.stdout, "kept\n", again.stderr);
    await stop(second.pid);
    const after = await run(cli, ["list"]);
    assert.doesNotMatch(after.stdout, new RegExp(second.session));
  });
}

/** A serve run in its own process group (as from a terminal) */
type Running = {
  child: ReturnType<typeof spawn>;
  ready: { session: string; socket: string; pid: number };
  exited: Promise<number | null>;
  stderr: () => string;
};

async function startServe(
  cli: string[],
  config: unknown,
  extraArgs: string[] = [],
  env: NodeJS.ProcessEnv = {},
): Promise<Running> {
  const child = spawn(cli[0]!, [...cli.slice(1), "serve", ...extraArgs], {
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
    env: { ...process.env, ...env },
  });
  let stderr = "";
  child.stderr!.setEncoding("utf8").on("data", (d) => {
    stderr += d;
  });
  const exited = new Promise<number | null>((resolve) =>
    child.on("exit", (code) => resolve(code)),
  );
  child.stdin!.end(JSON.stringify(config));
  const line = await new Promise<string>((resolve, reject) => {
    let buffered = "";
    child.stdout!.setEncoding("utf8").on("data", (d: string) => {
      buffered += d;
      const nl = buffered.indexOf("\n");
      if (nl !== -1) resolve(buffered.slice(0, nl));
    });
    void exited.then((code) =>
      reject(new Error(`serve exited ${code} before ready: ${stderr}`)),
    );
  });
  return { child, ready: JSON.parse(line), exited, stderr: () => stderr };
}

async function serveDisk(t: test.TestContext, name: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gondolin-serve-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const disk = path.join(dir, "root.ext4");
  fs.copyFileSync((await ensureGuestAssets()).rootfsPath, disk);
  return { dir, disk };
}

function killAfter(t: test.TestContext, r: Running) {
  t.after(() => {
    try {
      process.kill(r.ready.pid, "SIGKILL");
    } catch {
      // gone
    }
  });
}

for (const [name, cli] of clis()) {
  test(`serve (${name} cli): Ctrl-C (SIGINT to the group) syncs and stops; a hangup is ignored`, {
    skip,
    timeout,
  }, async (t) => {
    const { disk } = await serveDisk(t, "sigint");
    const config = {
      rootDisk: { path: disk },
      // the stop's sync must not depend on the session's environment
      env: { PATH: "/missing" },
      cpus: 1,
      memory: "512M",
    };
    const first = await startServe(cli, config);
    killAfter(t, first);
    const w = await run(cli, [
      "exec",
      "--sock",
      first.ready.socket,
      "--",
      "/bin/sh",
      "-c",
      "echo unsynced > /opt/unsynced",
    ]);
    assert.equal(w.code, 0, w.stderr);
    // a hangup to the whole group: serve and the VM keep running
    process.kill(-first.child.pid!, "SIGHUP");
    await new Promise((r) => setTimeout(r, 500));
    const alive = await run(cli, [
      "exec",
      "--sock",
      first.ready.socket,
      "--",
      "/bin/true",
    ]);
    assert.equal(alive.code, 0, `${alive.stderr} ${first.stderr()}`);
    process.kill(-first.child.pid!, "SIGINT");
    assert.equal(await first.exited, 0, first.stderr());

    const second = await startServe(cli, { rootDisk: { path: disk } });
    killAfter(t, second);
    const r = await run(cli, [
      "exec",
      "--sock",
      second.ready.socket,
      "--",
      "/bin/cat",
      "/opt/unsynced",
    ]);
    assert.equal(r.stdout, "unsynced\n", r.stderr);
    process.kill(second.ready.pid, "SIGTERM");
    assert.equal(await second.exited, 0, second.stderr());
  });

  test(`serve (${name} cli): one VM per writable root disk`, {
    skip,
    timeout,
  }, async (t) => {
    const { disk } = await serveDisk(t, "lock");
    const first = await startServe(cli, { rootDisk: { path: disk } });
    killAfter(t, first);
    await assert.rejects(
      startServe(cli, { rootDisk: { path: disk } }),
      /in use by another VM/,
    );
    const alive = await run(cli, [
      "exec",
      "--sock",
      first.ready.socket,
      "--",
      "true",
    ]);
    assert.equal(alive.code, 0, alive.stderr);
    process.kill(first.ready.pid, "SIGTERM");
    assert.equal(await first.exited, 0, first.stderr());
  });

  test(`serve (${name} cli): a snapshot stops serve cleanly with the checkpoint written`, {
    skip,
    timeout,
  }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-serve-snap-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const stateFile = path.join(dir, "state.json");
    const r = await startServe(cli, {}, ["--state-file", stateFile]);
    killAfter(t, r);
    await run(cli, [
      "exec",
      "--sock",
      r.ready.socket,
      "--",
      "/bin/sh",
      "-c",
      "echo before-snapshot > /opt/marker",
    ]);
    const output = path.join(dir, "snap.qcow2");
    const snap = await run(cli, [
      "snapshot",
      r.ready.session,
      "--output",
      output,
    ]);
    assert.equal(snap.code, 0, `${snap.stderr} ${r.stderr()}`);
    assert.equal(await r.exited, 0, r.stderr());
    assert.ok(fs.statSync(output).size > 0);
    assert.equal(fs.existsSync(stateFile), false);
  });

  test(`serve (${name} cli): an undeliverable ready line stops serve`, {
    skip,
    timeout,
  }, async (t) => {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), "gondolin-serve-handoff-"),
    );
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const stateFile = path.join(dir, "state.json");
    const child = spawn(
      cli[0]!,
      [...cli.slice(1), "serve", "--state-file", stateFile],
      {
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let stderr = "";
    child.stderr!.setEncoding("utf8").on("data", (d) => {
      stderr += d;
    });
    child.stdin!.end("{}");
    // nobody reads the ready line
    child.stdout!.destroy();
    const code = await new Promise<number | null>((resolve) =>
      child.on("exit", (c) => resolve(c)),
    );
    assert.notEqual(code, 0, stderr);
    assert.match(stderr, /cannot deliver the ready line/);
    assert.equal(fs.existsSync(stateFile), false);
  });

  test(`serve (${name} cli): --detach reports why serve did not start`, {
    timeout,
  }, async (t) => {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), "gondolin-serve-detach-"),
    );
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const typo = await run(
      cli,
      ["serve", "--detach"],
      JSON.stringify({ netwrok: {} }),
    );
    assert.equal(typo.code, 1);
    assert.match(typo.stderr, /config\.netwrok is not a known setting/);
    const missing = await run(
      cli,
      ["serve", "--detach"],
      JSON.stringify({ rootDisk: { path: path.join(dir, "missing.raw") } }),
    );
    assert.notEqual(missing.code, 0);
    assert.match(missing.stderr, /root disk does not exist/);
  });

  test(`serve (${name} cli): the state file is removed only while it is serve's own`, {
    skip,
    timeout,
  }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-serve-state-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const stateFile = path.join(dir, "state.json");
    const r = await startServe(cli, {}, ["--state-file", stateFile]);
    killAfter(t, r);
    fs.writeFileSync(stateFile, "another serve\n");
    process.kill(r.ready.pid, "SIGTERM");
    assert.equal(await r.exited, 0, r.stderr());
    assert.equal(fs.readFileSync(stateFile, "utf8"), "another serve\n");
  });
}

test("serve (node cli): a remote engine's VM keeps running", {
  skip,
  timeout,
}, async (t) => {
  const node = [process.execPath, path.join(hostDir, "bin", "gondolin.ts")];
  // a remote daemon picks its own VMM binaries: QEMU from its PATH
  const r = await startServe(node, {}, [], {
    GONDOLIN_NATIVE_REMOTE: "1",
    GONDOLIN_VMM: "qemu",
  });
  killAfter(t, r);
  await new Promise((resolve) => setTimeout(resolve, 2500));
  const alive = await run(node, [
    "exec",
    "--sock",
    r.ready.socket,
    "--",
    "true",
  ]);
  assert.equal(alive.code, 0, `${alive.stderr} ${r.stderr()}`);
  process.kill(r.ready.pid, "SIGTERM");
  assert.equal(await r.exited, 0, r.stderr());
});

for (const [name, cli] of clis()) {
  test(`serve (${name} cli): a configuration arriving in pieces on stdin is read whole`, {
    timeout: 30_000,
  }, async () => {
    const child = spawn(
      cli[0]!,
      [...cli.slice(1), "serve", "--print-configure"],
      {
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let stderr = "";
    child.stderr!.setEncoding("utf8").on("data", (d) => {
      stderr += d;
    });
    child.stdout!.resume();
    child.stdin!.write('{ "netwrok"');
    await new Promise((r) => setTimeout(r, 1000));
    child.stdin!.end(": {} }");
    const code = await new Promise<number | null>((r) => child.on("exit", r));
    assert.equal(code, 1);
    // the document was parsed (no EAGAIN reading a slow pipe)
    assert.match(stderr, /config\.netwrok is not a known setting/);
  });
}
