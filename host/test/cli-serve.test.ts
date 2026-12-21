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
import { connectToSession } from "../src/session-registry.ts";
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
  ready: { session: string; socket: string; pid: number; vmmPid: number };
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
    // the lock is beside the disk, not in a cache directory
    const otherCache = fs.mkdtempSync(
      path.join(os.tmpdir(), "gondolin-cache-"),
    );
    t.after(() => fs.rmSync(otherCache, { recursive: true, force: true }));
    await assert.rejects(
      startServe(cli, { rootDisk: { path: disk } }, [], {
        XDG_CACHE_HOME: otherCache,
      }),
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

/** A qcow2 root disk of a test's own: a checkpoint of a fresh VM */
async function qcowDisk(cli: string[], dir: string): Promise<string> {
  const base = path.join(dir, "base.qcow2");
  if (!fs.existsSync(base)) {
    const r = await startServe(cli, {});
    const snap = await run(cli, [
      "snapshot",
      r.ready.session,
      "--output",
      base,
    ]);
    assert.equal(snap.code, 0, snap.stderr);
    assert.equal(await r.exited, 0, r.stderr());
  }
  const disk = path.join(
    dir,
    `own-${Math.random().toString(16).slice(2)}.qcow2`,
  );
  fs.copyFileSync(base, disk);
  return disk;
}

async function exitsWithin(r: Running, ms: number): Promise<number | null> {
  return await Promise.race([
    r.exited,
    new Promise<never>((_, reject) =>
      setTimeout(
        () =>
          reject(new Error(`serve still runs after ${ms} ms: ${r.stderr()}`)),
        ms,
      ),
    ),
  ]);
}

for (const [name, cli] of clis()) {
  test(`serve (${name} cli): a refused snapshot keeps serve; a VM that dies ends it at once`, {
    skip,
    timeout,
  }, async (t) => {
    const { dir, disk } = await serveDisk(t, "refused");
    const stateFile = path.join(dir, "state.json");
    const r = await startServe(cli, { rootDisk: { path: disk } }, [
      "--state-file",
      stateFile,
    ]);
    killAfter(t, r);
    // a raw disk cannot be checkpointed: refused before the VM stops
    const snap = await run(cli, [
      "snapshot",
      r.ready.session,
      "--output",
      path.join(dir, "snap.qcow2"),
    ]);
    assert.notEqual(snap.code, 0, snap.stdout);
    assert.match(snap.stderr, /must be qcow2/);
    const alive = await run(cli, [
      "exec",
      "--sock",
      r.ready.socket,
      "--",
      "true",
    ]);
    assert.equal(alive.code, 0, `${alive.stderr} ${r.stderr()}`);
    // the VM dies: serve ends with status 1 at once (not after a snapshot
    // timeout), removing its state file
    process.kill(r.ready.vmmPid, "SIGKILL");
    assert.equal(await exitsWithin(r, 15_000), 1, r.stderr());
    assert.match(r.stderr(), /VM exited with signal SIGKILL/);
    assert.equal(fs.existsSync(stateFile), false);
  });

  test(`serve (${name} cli): a snapshot of a qcow2 root disk keeps the last writes; a failed one keeps the disk`, {
    skip,
    timeout: timeout * 2,
  }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-serve-qcow-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const disk = await qcowDisk(cli, dir);
    // the snapshot's flush must not use the session's PATH
    const r = await startServe(cli, {
      rootDisk: { path: disk },
      env: { PATH: "/missing" },
    });
    killAfter(t, r);
    const w = await run(cli, [
      "exec",
      "--sock",
      r.ready.socket,
      "--",
      "/bin/sh",
      "-c",
      "echo kept > /opt/marker",
    ]);
    assert.equal(w.code, 0, w.stderr);
    const output = path.join(dir, "backup.qcow2");
    const snap = await run(cli, [
      "snapshot",
      r.ready.session,
      "--output",
      output,
    ]);
    assert.equal(snap.code, 0, `${snap.stderr} ${r.stderr()}`);
    assert.equal(await r.exited, 0, r.stderr());
    assert.equal(
      fs.existsSync(disk),
      false,
      "the disk moved into the checkpoint",
    );
    const booted = await startServe(cli, { rootDisk: { path: output } });
    killAfter(t, booted);
    const cat = await run(cli, [
      "exec",
      "--sock",
      booted.ready.socket,
      "--",
      "/bin/cat",
      "/opt/marker",
    ]);
    assert.equal(cat.stdout, "kept\n", cat.stderr);
    process.kill(booted.ready.pid, "SIGTERM");
    assert.equal(await booted.exited, 0, booted.stderr());

    // a target that cannot be replaced: the export ran, the disk is kept
    // beside it, the client fails and says where, serve ends with status 1
    const second = await qcowDisk(cli, dir);
    const s = await startServe(cli, { rootDisk: { path: second } });
    killAfter(t, s);
    const target = path.join(dir, "target");
    fs.mkdirSync(path.join(target, "inside"), { recursive: true });
    const failed = await run(cli, [
      "snapshot",
      s.ready.session,
      "--output",
      target,
    ]);
    assert.notEqual(failed.code, 0, failed.stdout);
    const left = /the root disk was left at (\S+?)\)/.exec(failed.stderr)?.[1];
    assert.ok(left, failed.stderr);
    assert.ok(fs.statSync(left!).size > 0);
    assert.equal(await exitsWithin(s, 15_000), 1, s.stderr());
  });

  test(`serve (${name} cli): a closed stderr does not keep the stop from syncing`, {
    skip,
    timeout,
  }, async (t) => {
    const { disk } = await serveDisk(t, "stderr");
    const first = await startServe(cli, { rootDisk: { path: disk } });
    killAfter(t, first);
    const w = await run(cli, [
      "exec",
      "--sock",
      first.ready.socket,
      "--",
      "/bin/sh",
      "-c",
      "echo written > /opt/written",
    ]);
    assert.equal(w.code, 0, w.stderr);
    // the parent that read serve's messages went away
    first.child.stderr!.destroy();
    process.kill(-first.child.pid!, "SIGHUP");
    await new Promise((r) => setTimeout(r, 300));
    process.kill(-first.child.pid!, "SIGINT");
    assert.equal(await exitsWithin(first, 15_000), 0);

    const second = await startServe(cli, { rootDisk: { path: disk } });
    killAfter(t, second);
    const r = await run(cli, [
      "exec",
      "--sock",
      second.ready.socket,
      "--",
      "/bin/cat",
      "/opt/written",
    ]);
    assert.equal(r.stdout, "written\n", r.stderr);
    process.kill(second.ready.pid, "SIGTERM");
    assert.equal(await second.exited, 0, second.stderr());
  });

  test(`serve (${name} cli): --detach whose ready line nobody takes leaves nothing behind`, {
    skip,
    timeout,
  }, async (t) => {
    // short: the session socket's path must fit `sun_path`
    const dir = fs.mkdtempSync("/tmp/gsn-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const sessions = path.join(dir, "sessions");
    const tmp = path.join(dir, "tmp");
    fs.mkdirSync(tmp);
    const stateFile = path.join(dir, "state.json");
    const child = spawn(
      cli[0]!,
      [...cli.slice(1), "serve", "--detach", "--state-file", stateFile],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, GONDOLIN_SESSIONS_DIR: sessions, TMPDIR: tmp },
      },
    );
    let stderr = "";
    child.stderr!.setEncoding("utf8").on("data", (d) => {
      stderr += d;
    });
    child.stdin!.end("{}");
    child.stdout!.destroy();
    const code = await new Promise<number | null>((r) => child.on("exit", r));
    assert.notEqual(code, 0, stderr);
    assert.match(stderr, /cannot deliver the ready line/);
    // the detached serve heard it and stopped
    assert.equal(fs.existsSync(stateFile), false);
    const live = fs.existsSync(sessions)
      ? fs.readdirSync(sessions).filter((f) => f.endsWith(".json"))
      : [];
    assert.deepEqual(live, [], "no session left registered");
    assert.deepEqual(fs.readdirSync(tmp), [], "no temporary log left");
  });

  test(`serve (${name} cli): --detach keeps no temporary log and reports a start failure`, {
    timeout,
  }, async (t) => {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), "gondolin-serve-tmplog-"),
    );
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const missing = await new Promise<Run>((resolve, reject) => {
      const child = spawn(cli[0]!, [...cli.slice(1), "serve", "--detach"], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, TMPDIR: dir },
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
      child.stdin.end(
        JSON.stringify({ rootDisk: { path: path.join(dir, "missing.raw") } }),
      );
    });
    assert.notEqual(missing.code, 0);
    assert.match(missing.stderr, /root disk does not exist/);
    assert.deepEqual(fs.readdirSync(dir), [], "the temporary log is gone");
  });

  test(`serve (${name} cli): tmpfs puts the scratch paths on the root disk`, {
    skip,
    timeout,
  }, async (t) => {
    const r = await startServe(cli, { tmpfs: { "/tmp": {} } });
    killAfter(t, r);
    const mounts = await run(cli, [
      "exec",
      "--sock",
      r.ready.socket,
      "--",
      "/bin/cat",
      "/proc/mounts",
    ]);
    assert.equal(mounts.code, 0, mounts.stderr);
    assert.match(mounts.stdout, / \/tmp tmpfs /);
    assert.doesNotMatch(mounts.stdout, / \/root tmpfs /);
    assert.doesNotMatch(mounts.stdout, / \/var\/log tmpfs /);
    process.kill(r.ready.pid, "SIGTERM");
    assert.equal(await r.exited, 0, r.stderr());
  });

  test(`serve (${name} cli): socket commands see secret placeholders, never the secret`, {
    skip,
    timeout,
  }, async (t) => {
    const r = await startServe(cli, {
      network: {
        secrets: { TOKEN: { hosts: ["example.com"], value: "s3cret-value" } },
      },
      env: { BOX: "1" },
    });
    killAfter(t, r);
    const env = await run(cli, [
      "exec",
      "--sock",
      r.ready.socket,
      "--",
      "/bin/sh",
      "-c",
      'echo "$BOX $TOKEN"',
    ]);
    assert.equal(env.code, 0, env.stderr);
    const [box, token] = env.stdout.trim().split(" ");
    assert.equal(box, "1");
    assert.ok(token && token !== "s3cret-value", env.stdout);
    process.kill(r.ready.pid, "SIGTERM");
    assert.equal(await r.exited, 0, r.stderr());
  });
}

/** A session socket client sending `messages` in order on one connection */
function socketClient(socketPath: string) {
  const messages: any[] = [];
  let closed = false;
  const client = connectToSession(socketPath, {
    onJson: (m: any) => {
      if (m.type !== "status") messages.push(m);
    },
    onBinary: () => {},
    onClose: () => {
      closed = true;
    },
  });
  const wait = async (pred: (m: any) => boolean, ms = 30_000) => {
    for (let i = 0; i < ms / 20; i++) {
      const m = messages.find(pred);
      if (m) return m;
      if (closed) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    return messages.find(pred) ?? null;
  };
  return { client, messages, wait, closed: () => closed };
}

for (const [name, cli] of clis()) {
  test(`serve (${name} cli): a snapshot onto the disk's own name, or through a symlink to it, keeps it`, {
    skip,
    timeout: timeout * 2,
  }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-serve-alias-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const direction of ["alias as the disk", "alias as the target"]) {
      const real = await qcowDisk(cli, dir);
      const alias = path.join(dir, "alias.qcow");
      fs.rmSync(alias, { force: true });
      fs.symlinkSync(real, alias);
      const [disk, target] =
        direction === "alias as the disk" ? [alias, real] : [real, alias];
      const r = await startServe(cli, { rootDisk: { path: disk } });
      killAfter(t, r);
      const w = await run(cli, [
        "exec",
        "--sock",
        r.ready.socket,
        "--",
        "/bin/sh",
        "-c",
        `echo '${direction}' > /opt/marker`,
      ]);
      assert.equal(w.code, 0, w.stderr);
      const snap = await run(cli, [
        "snapshot",
        r.ready.session,
        "--output",
        target,
      ]);
      assert.equal(snap.code, 0, `${direction}: ${snap.stderr} ${r.stderr()}`);
      assert.equal(await r.exited, 0, r.stderr());
      // a regular file with the data, that boots
      assert.ok(fs.statSync(target).isFile(), direction);
      const booted = await startServe(cli, { rootDisk: { path: target } });
      killAfter(t, booted);
      const cat = await run(cli, [
        "exec",
        "--sock",
        booted.ready.socket,
        "--",
        "/bin/cat",
        "/opt/marker",
      ]);
      assert.equal(cat.stdout, `${direction}\n`, cat.stderr);
      process.kill(booted.ready.pid, "SIGTERM");
      assert.equal(await booted.exited, 0, booted.stderr());
      fs.rmSync(alias, { force: true });
      fs.rmSync(real, { force: true });
    }
  });

  test(`serve (${name} cli): a root disk in a directory nobody may write starts, unlocked`, {
    skip,
    timeout,
  }, async (t) => {
    const { dir, disk } = await serveDisk(t, "rodir");
    const sealed = path.join(dir, "sealed");
    fs.mkdirSync(sealed);
    const inside = path.join(sealed, "root.raw");
    fs.renameSync(disk, inside);
    fs.chmodSync(sealed, 0o555);
    try {
      for (const readOnly of [true, false]) {
        const r = await startServe(cli, {
          rootDisk: { path: inside, readOnly },
        });
        killAfter(t, r);
        const ok = await run(cli, [
          "exec",
          "--sock",
          r.ready.socket,
          "--",
          "true",
        ]);
        assert.equal(ok.code, 0, ok.stderr);
        process.kill(r.ready.pid, "SIGTERM");
        assert.equal(await r.exited, 0, r.stderr());
      }
    } finally {
      fs.chmodSync(sealed, 0o755);
    }
  });

  test(`serve (${name} cli): of two snapshots at once one is made, the other refused`, {
    skip,
    timeout: timeout * 2,
  }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-serve-two-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const disk = await qcowDisk(cli, dir);
    const r = await startServe(cli, { rootDisk: { path: disk } });
    killAfter(t, r);
    const outputs = ["a", "b"].map((n) => path.join(dir, `${n}.qcow2`));
    const results = await Promise.all(
      outputs.map((output) =>
        run(cli, ["snapshot", r.ready.session, "--output", output]),
      ),
    );
    const made = results.filter((x) => x.code === 0);
    assert.equal(made.length, 1, results.map((x) => x.stderr).join(" | "));
    const refused = results.find((x) => x.code !== 0)!;
    assert.match(refused.stderr, /already in progress/);
    assert.equal(await exitsWithin(r, 30_000), 0, r.stderr());
    assert.equal(outputs.filter((o) => fs.existsSync(o)).length, 1);
  });

  test(`serve (${name} cli): a stop during a snapshot leaves it its answer`, {
    skip,
    timeout: timeout * 2,
  }, async (t) => {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), "gondolin-serve-stopsnap-"),
    );
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const disk = await qcowDisk(cli, dir);
    const r = await startServe(cli, { rootDisk: { path: disk } });
    killAfter(t, r);
    const output = path.join(dir, "snap.qcow2");
    const s = socketClient(r.ready.socket);
    // one connection: a command, then the snapshot (the answer must not be
    // lost with the connection's command client)
    s.client.send({ type: "exec", id: 1, cmd: "/bin/true" });
    assert.ok(await s.wait((m) => m.type === "exec_response"));
    s.client.send({ type: "snapshot", id: 2, path: output });
    // the supervisor stops serve meanwhile
    await new Promise((res) => setTimeout(res, 5));
    process.kill(r.ready.pid, "SIGTERM");
    const answer = await s.wait((m) => m.id === 2);
    s.client.close();
    assert.equal(answer?.type, "snapshot_response", JSON.stringify(s.messages));
    assert.equal(await exitsWithin(r, 30_000), 0, r.stderr());
    assert.ok(fs.statSync(output).isFile());
  });

  test(`serve (${name} cli): a stop during a refused snapshot is an ordinary stop`, {
    skip,
    timeout,
  }, async (t) => {
    const { disk } = await serveDisk(t, "stoprefused");
    const r = await startServe(cli, { rootDisk: { path: disk } });
    killAfter(t, r);
    // a raw disk: refused (after the checkpoint's own flush)
    const snap = run(cli, [
      "snapshot",
      r.ready.session,
      "--output",
      path.join(path.dirname(disk), "never.qcow2"),
    ]);
    await new Promise((res) => setTimeout(res, 20));
    process.kill(r.ready.pid, "SIGTERM");
    assert.notEqual((await snap).code, 0);
    assert.equal(await exitsWithin(r, 30_000), 0, r.stderr());
  });
}

test("serve (native cli): a detached serve's handshake and log stay out of the VMM and its watchdog", {
  skip: skip || (!resolveNativeCli() ? "static CLI not built" : false),
  timeout,
}, async (t) => {
  const cli = [resolveNativeCli()!];
  const dir = fs.mkdtempSync("/tmp/gsf-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const started = await new Promise<Run>((resolve, reject) => {
    const child = spawn(cli[0]!, ["serve", "--detach"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, TMPDIR: dir },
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
    child.stdin.end("{}");
  });
  assert.equal(started.code, 0, started.stderr);
  const ready = JSON.parse(started.stdout.trim());
  t.after(() => {
    try {
      process.kill(ready.pid, "SIGTERM");
    } catch {
      // gone
    }
  });
  const lsof = (pid: number) =>
    new Promise<string>((resolve) => {
      const p = spawn("lsof", ["-n", "-P", "-p", String(pid)], {
        stdio: ["ignore", "pipe", "ignore"],
      });
      let out = "";
      p.stdout.setEncoding("utf8").on("data", (d) => {
        out += d;
      });
      p.on("close", () => resolve(out));
      p.on("error", () => resolve(""));
    });
  const pgrep = await new Promise<string>((resolve) => {
    const p = spawn("pgrep", ["-f", "--", `--vmm-watchdog ${ready.vmmPid}`], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let out = "";
    p.stdout.setEncoding("utf8").on("data", (d) => {
      out += d;
    });
    p.on("close", () => resolve(out.trim()));
  });
  const watchdogs = pgrep.split("\n").filter(Boolean).map(Number);
  // macOS always has one (Linux uses PR_SET_PDEATHSIG instead)
  if (process.platform === "darwin") {
    assert.ok(watchdogs.length > 0, "the VMM's watchdog is found");
  }
  for (const pid of [ready.vmmPid, ...watchdogs]) {
    const fds = await lsof(pid);
    if (!fds) return t.skip("lsof unavailable");
    assert.doesNotMatch(
      fds,
      /gondolin-serve-/,
      `pid ${pid} holds the temporary log`,
    );
    // the acknowledgement pipe: a pipe whose other end is gone (the
    // starting process closed it); the VMM's own pipes have peers
    const orphanPipe = fds
      .split("\n")
      .find((l) => /\sPIPE\s/.test(l) && !l.includes("->"));
    assert.equal(orphanPipe, undefined, `pid ${pid} holds the handshake pipe`);
  }
  process.kill(ready.pid, "SIGTERM");
});

function pgrepF(pattern: string): Promise<number[]> {
  return new Promise((resolve) => {
    const p = spawn("pgrep", ["-f", "--", pattern], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let out = "";
    p.stdout.setEncoding("utf8").on("data", (d) => {
      out += d;
    });
    p.on("close", () => resolve(out.split("\n").filter(Boolean).map(Number)));
    p.on("error", () => resolve([]));
  });
}

/** `pid`'s descendants (the daemon, the VMM, its watchdog) */
async function descendants(pid: number): Promise<number[]> {
  const children = await new Promise<number[]>((resolve) => {
    const p = spawn("pgrep", ["-P", String(pid)], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let out = "";
    p.stdout.setEncoding("utf8").on("data", (d) => {
      out += d;
    });
    p.on("close", () => resolve(out.split("\n").filter(Boolean).map(Number)));
    p.on("error", () => resolve([]));
  });
  const all = [...children];
  for (const child of children) all.push(...(await descendants(child)));
  return all;
}

/** A root disk no guest boots from: no filesystem at all */
function unbootableDisk(dir: string): string {
  const disk = path.join(dir, "noboot.raw");
  fs.writeFileSync(disk, "");
  fs.truncateSync(disk, 64 * 1024 * 1024);
  return disk;
}

function spawnServe(
  cli: string[],
  config: unknown,
  args: string[],
  env: NodeJS.ProcessEnv,
) {
  const child = spawn(cli[0]!, [...cli.slice(1), "serve", ...args], {
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
    env: { ...process.env, ...env },
  });
  let stdout = "";
  let stderr = "";
  child.stdout!.setEncoding("utf8").on("data", (d) => {
    stdout += d;
  });
  child.stderr!.setEncoding("utf8").on("data", (d) => {
    stderr += d;
  });
  const exited = new Promise<number | null>((resolve) =>
    child.on("exit", (code) => resolve(code)),
  );
  child.stdin!.end(JSON.stringify(config));
  return { child, exited, stdout: () => stdout, stderr: () => stderr };
}

async function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return await Promise.race([
    p,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`${what}: not within ${ms} ms`)), ms),
    ),
  ]);
}

for (const [name, cli] of clis()) {
  test(`serve (${name} cli): a guest that never comes up ends serve at the start timeout, a signal at once`, {
    skip,
    timeout,
  }, async (t) => {
    const dir = fs.mkdtempSync("/tmp/gsb-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const disk = unbootableDisk(dir);
    const config = { rootDisk: { path: disk } };
    // the start timeout bounds the whole start, the guest's mounts included
    const timedOut = spawnServe(cli, config, [], {
      GONDOLIN_START_TIMEOUT_MS: "5000",
    });
    assert.equal(await within(timedOut.exited, 30_000, "the start timeout"), 1);
    assert.match(timedOut.stderr(), /vm startup timed out after 5000ms/);
    assert.equal(timedOut.stdout(), "", "no ready line");
    // a signal ends a start in progress (not the start timeout)
    const signalled = spawnServe(cli, config, [], {
      GONDOLIN_START_TIMEOUT_MS: "100000",
    });
    await new Promise((r) => setTimeout(r, 2000));
    const spawned = await descendants(signalled.child.pid!);
    assert.ok(spawned.length > 0, "the VMM runs");
    process.kill(signalled.child.pid!, "SIGTERM");
    assert.equal(await within(signalled.exited, 20_000, "SIGTERM"), 1);
    assert.equal(signalled.stdout(), "", "no ready line");
    // nothing keeps the disk
    for (const pid of spawned) {
      assert.ok(await waitExit(pid), `${pid} still runs`);
    }
  });

  test(`serve (${name} cli): --detach whose starting process dies during the start leaves nothing behind`, {
    skip,
    timeout,
  }, async (t) => {
    const dir = fs.mkdtempSync("/tmp/gsl-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const disk = unbootableDisk(dir);
    const stateFile = path.join(dir, "state.json");
    const launcher = spawnServe(
      cli,
      { rootDisk: { path: disk } },
      ["--detach", "--state-file", stateFile],
      { GONDOLIN_START_TIMEOUT_MS: "100000" },
    );
    // the detached serve is starting (its VMM has the disk)
    let detached: number[] = [];
    for (let i = 0; i < 100 && detached.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 100));
      detached = await pgrepF(stateFile);
    }
    assert.ok(detached.length > 0, "the detached serve runs");
    // its VMM runs (and its watchdog): the guest is coming up
    let spawned: number[] = [];
    for (let i = 0; i < 100 && spawned.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 100));
      spawned = (await Promise.all(detached.map(descendants))).flat();
    }
    assert.ok(spawned.length > 0, "the detached serve started its VMM");
    launcher.child.kill("SIGKILL");
    await launcher.exited;
    for (const pid of [...detached, ...spawned]) {
      assert.ok(await waitExit(pid), `${pid} still runs`);
    }
    assert.equal(fs.existsSync(stateFile), false);
  });

  test(`serve (${name} cli): a VM that dies during the --detach handoff fails the start`, {
    skip,
    timeout,
  }, async (t) => {
    const dir = fs.mkdtempSync("/tmp/gsh-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const stateFile = path.join(dir, "state.json");
    // stdout is a pipe something else fills: the starting process blocks
    // forwarding the ready line until the test reads
    const child = spawn(
      "/bin/sh",
      [
        "-c",
        'head -c 64000000 /dev/zero & exec "$@"',
        "sh",
        ...cli,
        "serve",
        "--detach",
        "--state-file",
        stateFile,
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let stderr = "";
    child.stderr!.setEncoding("utf8").on("data", (d) => {
      stderr += d;
    });
    child.stdout!.pause();
    const exited = new Promise<number | null>((resolve) =>
      child.on("exit", (code) => resolve(code)),
    );
    child.stdin!.end("{}");
    for (let i = 0; i < 600 && !fs.existsSync(stateFile); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const ready = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    t.after(() => {
      try {
        process.kill(ready.pid, "SIGKILL");
      } catch {
        // gone
      }
    });
    // the handoff must still be held (the pipe full) for this to test it
    const settled = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), 200)),
    ]);
    if (settled) {
      child.stdout!.resume();
      return t.skip("the handoff could not be held (the pipe did not fill)");
    }
    process.kill(ready.vmmPid, "SIGKILL");
    await new Promise((r) => setTimeout(r, 1000));
    child.stdout!.resume();
    assert.equal(await within(exited, 30_000, "the launcher"), 1, stderr);
    assert.match(stderr, /stopped right after its ready line/);
    assert.ok(await waitExit(ready.pid));
    assert.equal(fs.existsSync(stateFile), false);
  });
}

/** Runs `script` as root in the guest of serve `r` */
async function guest(cli: string[], r: Running, script: string) {
  const out = await run(cli, [
    "exec",
    "--sock",
    r.ready.socket,
    "--",
    "/bin/sh",
    "-c",
    script,
  ]);
  assert.equal(out.code, 0, out.stderr);
  return out.stdout;
}

/** A `sync` found before busybox's (the flush's PATH has /usr/sbin first) */
function fakeSync(body: string): string {
  const quote = (x: string) => `'${x.replace(/'/g, "'\\''")}'`;
  return `printf '%s\\n' '#!/bin/sh' ${quote(body)} 'exec /bin/sync "$@"' > /usr/sbin/sync && chmod +x /usr/sbin/sync`;
}

/** A client frame: its length in `bytes`, then the JSON */
function frame(message: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

for (const [name, cli] of clis()) {
  test(`serve (${name} cli): a failing flush fails the snapshot and the stop; a sync without -f falls back`, {
    skip,
    timeout: timeout * 2,
  }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-serve-sync-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const disk = await qcowDisk(cli, dir);
    const r = await startServe(cli, { rootDisk: { path: disk } });
    killAfter(t, r);
    await guest(
      cli,
      r,
      fakeSync(
        `[ "$1" = -f ] && { echo "sync: error syncing '/': Input/output error" >&2; exit 1; }`,
      ),
    );
    const snap = await run(cli, [
      "snapshot",
      r.ready.session,
      "--output",
      path.join(dir, "never.qcow2"),
    ]);
    assert.notEqual(snap.code, 0, snap.stdout);
    assert.match(snap.stderr, /sync failed.*Input\/output error/s);
    // nothing was stopped or moved
    assert.equal(await guest(cli, r, "echo alive"), "alive\n");
    assert.ok(fs.existsSync(disk));
    // any failure but an unknown option counts (a message that happens to
    // hold "sage" too)
    await guest(
      cli,
      r,
      fakeSync(`[ "$1" = -f ] && { echo "sync: Bad message" >&2; exit 1; }`),
    );
    const bad = await run(cli, [
      "snapshot",
      r.ready.session,
      "--output",
      path.join(dir, "never.qcow2"),
    ]);
    assert.notEqual(bad.code, 0, bad.stdout);
    assert.match(bad.stderr, /Bad message/);
    process.kill(r.ready.pid, "SIGTERM");
    assert.equal(await exitsWithin(r, 30_000), 1, r.stderr());
    assert.match(r.stderr(), /Bad message/);

    // a sync that does not know -f: plain sync, and success
    const second = await qcowDisk(cli, dir);
    const s = await startServe(cli, { rootDisk: { path: second } });
    killAfter(t, s);
    await guest(
      cli,
      s,
      fakeSync(
        `[ "$1" = -f ] && { echo "sync: unrecognized option: f" >&2; echo "Usage: sync" >&2; exit 1; }`,
      ),
    );
    const output = path.join(dir, "made.qcow2");
    const made = await run(cli, [
      "snapshot",
      s.ready.session,
      "--output",
      output,
    ]);
    assert.equal(made.code, 0, made.stderr);
    assert.equal(await exitsWithin(s, 30_000), 0, s.stderr());
    assert.ok(fs.statSync(output).isFile());
  });

  test(`serve (${name} cli): a snapshot onto the disk's raw backing file is refused and keeps both`, {
    skip,
    timeout: timeout * 2,
  }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-serve-back-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const raw = path.join(dir, "myroot.raw");
    fs.copyFileSync((await ensureGuestAssets()).rootfsPath, raw);
    const size = fs.statSync(raw).size;
    const disk = path.join(dir, "d.qcow2");
    const made = await new Promise<number | null>((resolve) => {
      const p = spawn(
        "qemu-img",
        ["create", "-q", "-f", "qcow2", "-F", "raw", "-b", raw, disk],
        { stdio: "ignore" },
      );
      p.on("error", () => resolve(null));
      p.on("close", resolve);
    });
    if (made !== 0) return t.skip("qemu-img unavailable");
    const r = await startServe(cli, { rootDisk: { path: disk } });
    killAfter(t, r);
    await guest(cli, r, "echo overlay > /opt/marker");
    const snap = await run(cli, ["snapshot", r.ready.session, "--output", raw]);
    assert.notEqual(snap.code, 0, snap.stdout);
    assert.match(snap.stderr, /is backed by/);
    // refused before the VM stopped: it runs on
    assert.equal(await guest(cli, r, "cat /opt/marker"), "overlay\n");
    // also through a directory that does not exist yet and back
    const dotted = path.join(dir, "new", "..", "myroot.raw");
    const through = await run(cli, [
      "snapshot",
      r.ready.session,
      "--output",
      dotted,
    ]);
    assert.notEqual(through.code, 0, through.stdout);
    assert.match(through.stderr, /is backed by/);
    assert.equal(await guest(cli, r, "cat /opt/marker"), "overlay\n");
    assert.equal(fs.statSync(raw).size, size, "the backing file is intact");
    assert.ok(fs.existsSync(disk), "the overlay is in place");
    process.kill(r.ready.pid, "SIGTERM");
    assert.equal(await exitsWithin(r, 30_000), 0, r.stderr());
    const again = await startServe(cli, { rootDisk: { path: disk } });
    killAfter(t, again);
    assert.equal(await guest(cli, again, "cat /opt/marker"), "overlay\n");
    process.kill(again.ready.pid, "SIGTERM");
    assert.equal(await again.exited, 0, again.stderr());
  });

  test(`serve (${name} cli): a disk with a relative backing name exports to a checkpoint that boots`, {
    skip,
    timeout: timeout * 2,
  }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-serve-rel-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.copyFileSync(
      (await ensureGuestAssets()).rootfsPath,
      path.join(dir, "myroot.raw"),
    );
    const disk = path.join(dir, "d.qcow2");
    const made = await new Promise<number | null>((resolve) => {
      const p = spawn(
        "qemu-img",
        ["create", "-q", "-f", "qcow2", "-F", "raw", "-b", "myroot.raw", disk],
        { stdio: "ignore", cwd: dir },
      );
      p.on("error", () => resolve(null));
      p.on("close", resolve);
    });
    if (made !== 0) return t.skip("qemu-img unavailable");
    const r = await startServe(cli, { rootDisk: { path: disk } });
    killAfter(t, r);
    await guest(cli, r, "echo relative > /opt/marker");
    // another directory, the backing file's name
    const output = path.join(dir, "newdir", "myroot.raw");
    fs.mkdirSync(path.dirname(output));
    const snap = await run(cli, [
      "snapshot",
      r.ready.session,
      "--output",
      output,
    ]);
    assert.equal(snap.code, 0, `${snap.stderr} ${r.stderr()}`);
    assert.equal(await exitsWithin(r, 30_000), 0, r.stderr());
    const booted = await startServe(cli, {
      rootDisk: { path: output, format: "qcow2" },
    });
    killAfter(t, booted);
    assert.equal(await guest(cli, booted, "cat /opt/marker"), "relative\n");
    process.kill(booted.ready.pid, "SIGTERM");
    assert.equal(await booted.exited, 0, booted.stderr());
  });

  test(`serve (${name} cli): a snapshot of a disk replaced under its path is refused`, {
    skip,
    timeout: timeout * 2,
  }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-serve-repl-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const disk = await qcowDisk(cli, dir);
    const r = await startServe(cli, { rootDisk: { path: disk } });
    killAfter(t, r);
    await guest(cli, r, "echo original > /opt/marker; sync");
    // the disk in use moved aside, another file in its place
    const aside = path.join(dir, "aside.qcow2");
    fs.renameSync(disk, aside);
    fs.copyFileSync(path.join(dir, "base.qcow2"), disk);
    const output = path.join(dir, "snap.qcow2");
    const snap = await run(cli, [
      "snapshot",
      r.ready.session,
      "--output",
      output,
    ]);
    assert.notEqual(snap.code, 0, snap.stdout);
    assert.match(snap.stderr, /replaced/);
    assert.equal(fs.existsSync(output), false);
    // refused before anything stopped or moved
    assert.equal(await guest(cli, r, "cat /opt/marker"), "original\n");
    assert.ok(fs.existsSync(aside) && fs.existsSync(disk));
    process.kill(r.ready.pid, "SIGTERM");
    assert.equal(await exitsWithin(r, 30_000), 0, r.stderr());
  });

  test(`serve (${name} cli): a snapshot client that stops reading does not hold up the stop`, {
    skip,
    timeout: timeout * 2,
  }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-serve-stall-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const disk = await qcowDisk(cli, dir);
    const r = await startServe(cli, { rootDisk: { path: disk } });
    killAfter(t, r);
    const output = path.join(dir, "snap.qcow2");
    const net = await import("node:net");
    const sock = net.connect(r.ready.socket);
    await new Promise<void>((res) => sock.once("connect", () => res()));
    t.after(() => sock.destroy());
    sock.pause();
    // output the client never reads, then a snapshot behind it
    sock.write(
      frame({
        type: "exec",
        id: 1,
        cmd: "/bin/sh",
        argv: [
          "-c",
          "/bin/busybox dd if=/dev/zero bs=1M count=4 2>/dev/null; echo done > /tmp/made",
        ],
        stdout_window: 8 * 1024 * 1024,
      }),
    );
    for (let i = 0; i < 100; i++) {
      const out = await run(cli, [
        "exec",
        "--sock",
        r.ready.socket,
        "--",
        "/bin/sh",
        "-c",
        "cat /tmp/made 2>/dev/null || true",
      ]);
      if (out.stdout === "done\n") break;
      await new Promise((res) => setTimeout(res, 100));
    }
    sock.write(frame({ type: "snapshot", id: 2, path: output }));
    for (let i = 0; i < 300 && !fs.existsSync(output); i++) {
      await new Promise((res) => setTimeout(res, 100));
    }
    assert.ok(fs.existsSync(output), "the snapshot was written");
    process.kill(r.ready.pid, "SIGTERM");
    assert.equal(await exitsWithin(r, 30_000), 0, r.stderr());
  });

  test(`serve (${name} cli): a snapshot asked for once serve's stop began is refused`, {
    skip,
    timeout: timeout * 2,
  }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-serve-late-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const disk = await qcowDisk(cli, dir);
    const r = await startServe(cli, { rootDisk: { path: disk } });
    killAfter(t, r);
    // a slow flush: the stop's own sync is still running
    await guest(cli, r, fakeSync('[ "$1" = -f ] && sleep 3'));
    process.kill(r.ready.pid, "SIGTERM");
    await new Promise((res) => setTimeout(res, 500));
    const s = socketClient(r.ready.socket);
    s.client.send({
      type: "snapshot",
      id: 7,
      path: path.join(dir, "late"),
    });
    const answer = await s.wait((m) => m.id === 7);
    s.client.close();
    assert.equal(answer?.code, "snapshot_failed", JSON.stringify(answer));
    assert.match(answer.message, /stopping/);
    assert.equal(answer.recovery_path, undefined);
    assert.equal(await exitsWithin(r, 30_000), 0, r.stderr());
    assert.ok(fs.existsSync(disk), "the disk stays");
    assert.deepEqual(
      fs.readdirSync(dir).filter((f) => f.includes(".partial-")),
      [],
    );
  });

  test(`serve (${name} cli): failed snapshots over the socket say where each disk was left`, {
    skip,
    timeout: timeout * 2,
  }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-serve-rec-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const target = path.join(dir, "target");
    fs.mkdirSync(path.join(target, "inside"), { recursive: true });
    const left: string[] = [];
    for (const tag of ["first", "second"]) {
      const disk = await qcowDisk(cli, dir);
      const r = await startServe(cli, { rootDisk: { path: disk } });
      killAfter(t, r);
      await guest(cli, r, `echo ${tag} > /opt/marker`);
      const s = socketClient(r.ready.socket);
      s.client.send({ type: "snapshot", id: 3, path: target });
      const answer = await s.wait((m) => m.id === 3);
      s.client.close();
      assert.equal(answer?.code, "snapshot_failed", JSON.stringify(answer));
      assert.equal(answer.final, true);
      assert.equal(typeof answer.recovery_path, "string");
      assert.ok(answer.message.includes(answer.recovery_path));
      assert.ok(path.isAbsolute(answer.recovery_path));
      assert.equal(await exitsWithin(r, 30_000), 1, r.stderr());
      left.push(answer.recovery_path);
    }
    // two attempts, two names: the second kept the first's disk
    assert.notEqual(left[0], left[1]);
    for (const [i, file] of left.entries()) {
      const booted = await startServe(cli, {
        rootDisk: { path: file, format: "qcow2" },
      });
      killAfter(t, booted);
      assert.equal(
        await guest(cli, booted, "cat /opt/marker"),
        `${["first", "second"][i]}\n`,
      );
      process.kill(booted.ready.pid, "SIGTERM");
      assert.equal(await booted.exited, 0, booted.stderr());
    }
  });
}

for (const [name, cli] of clis()) {
  test(`serve (${name} cli): a snapshot is not admitted while a failed one's answer is still undelivered`, {
    skip,
    timeout: timeout * 2,
  }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-serve-mix-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const disk = await qcowDisk(cli, dir);
    const r = await startServe(cli, { rootDisk: { path: disk } });
    killAfter(t, r);
    // the first flush fails, later ones work
    await guest(
      cli,
      r,
      "touch /tmp/fail-once; " +
        fakeSync(
          '[ "$1" = -f ] && [ -e /tmp/fail-once ] && { rm /tmp/fail-once; echo "sync: Input/output error" >&2; exit 1; }',
        ),
    );
    // A: its answer waits behind output it does not read
    const net = await import("node:net");
    const a = net.connect(r.ready.socket);
    await new Promise<void>((res) => a.once("connect", () => res()));
    t.after(() => a.destroy());
    a.pause();
    a.write(
      frame({
        type: "exec",
        id: 1,
        cmd: "/bin/sh",
        argv: ["-c", "/bin/busybox dd if=/dev/zero bs=1M count=4 2>/dev/null"],
        stdout_window: 8 * 1024 * 1024,
      }),
    );
    await new Promise((res) => setTimeout(res, 1000));
    a.write(
      frame({ type: "snapshot", id: 2, path: path.join(dir, "a.qcow2") }),
    );
    await new Promise((res) => setTimeout(res, 1500));
    // B meanwhile: refused, the VM runs on
    const b = await run(cli, [
      "snapshot",
      r.ready.session,
      "--output",
      path.join(dir, "b.qcow2"),
    ]);
    assert.notEqual(b.code, 0, b.stdout);
    assert.match(b.stderr, /already in progress/);
    assert.equal(fs.existsSync(path.join(dir, "b.qcow2")), false);
    // A's answer delivered (or given up after 10 s): B's retry is made
    a.resume();
    await new Promise((res) => setTimeout(res, 11_000));
    assert.equal(await guest(cli, r, "echo alive"), "alive\n");
    const retry = await run(cli, [
      "snapshot",
      r.ready.session,
      "--output",
      path.join(dir, "b.qcow2"),
    ]);
    assert.equal(retry.code, 0, `${retry.stderr} ${r.stderr()}`);
    assert.equal(await exitsWithin(r, 30_000), 0, r.stderr());
  });

  test(`serve (${name} cli): a snapshot answer that times out ends its connection and its commands`, {
    skip,
    timeout: timeout * 2,
  }, async (t) => {
    const { disk } = await serveDisk(t, "cut");
    const r = await startServe(cli, { rootDisk: { path: disk } });
    killAfter(t, r);
    const net = await import("node:net");
    const sock = net.connect(r.ready.socket);
    await new Promise<void>((res) => sock.once("connect", () => res()));
    t.after(() => sock.destroy());
    sock.pause();
    sock.write(frame({ type: "exec", id: 1, cmd: "sleep", argv: ["977"] }));
    sock.write(
      frame({
        type: "exec",
        id: 2,
        cmd: "/bin/sh",
        argv: ["-c", "/bin/busybox dd if=/dev/zero bs=1M count=4 2>/dev/null"],
        stdout_window: 8 * 1024 * 1024,
      }),
    );
    await new Promise((res) => setTimeout(res, 1000));
    // a raw disk: refused before the VM stops, its answer never read
    sock.write(
      frame({
        type: "snapshot",
        id: 3,
        path: path.join(path.dirname(disk), "x.qcow2"),
      }),
    );
    await new Promise((res) => setTimeout(res, 13_000));
    // the connection was ended: its command was hung up like any other
    let left = "";
    for (let i = 0; i < 50; i++) {
      left = await guest(cli, r, "pgrep -x -f 'sleep 977' || true");
      if (!left.trim()) break;
      await new Promise((res) => setTimeout(res, 100));
    }
    assert.equal(left.trim(), "", "the command outlived its connection");
    process.kill(r.ready.pid, "SIGTERM");
    assert.equal(await exitsWithin(r, 30_000), 0, r.stderr());
  });

  test(`serve (${name} cli): a VMM check that hangs is part of the start: a signal ends it`, {
    skip,
    timeout,
  }, async (t) => {
    const dir = fs.mkdtempSync("/tmp/gsv-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    // a QEMU whose --version never answers (and starts a child)
    for (const name of ["qemu-system-aarch64", "qemu-system-x86_64"]) {
      fs.writeFileSync(
        path.join(dir, name),
        "#!/bin/sh\nsleep 3177 &\nwait\n",
        {
          mode: 0o755,
        },
      );
    }
    const s = spawnServe(cli, { vmm: "qemu" }, [], {
      PATH: `${dir}:${process.env.PATH}`,
      GONDOLIN_START_TIMEOUT_MS: "100000",
    });
    let stub: number[] = [];
    for (let i = 0; i < 100 && stub.length === 0; i++) {
      await new Promise((res) => setTimeout(res, 100));
      stub = await pgrepF(`${dir}/qemu-system`);
    }
    assert.ok(stub.length > 0, "the check runs");
    process.kill(s.child.pid!, "SIGTERM");
    assert.equal(await within(s.exited, 15_000, "SIGTERM"), 1);
    assert.equal(s.stdout(), "", "no ready line");
    let left: number[] = stub;
    for (let i = 0; i < 50 && left.length > 0; i++) {
      await new Promise((res) => setTimeout(res, 100));
      left = [
        ...(await pgrepF(`${dir}/qemu-system`)),
        ...(await pgrepF("^sleep 3177$")),
      ];
    }
    assert.deepEqual(left, [], "the check's processes are gone");
  });
}

for (const [name, cli] of clis()) {
  test(`serve (${name} cli): a snapshot onto another running VM's disk is refused`, {
    skip,
    timeout: timeout * 2,
  }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-serve-busy-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const diskA = await qcowDisk(cli, dir);
    const diskB = await qcowDisk(cli, dir);
    const a = await startServe(cli, { rootDisk: { path: diskA } });
    killAfter(t, a);
    const b = await startServe(cli, { rootDisk: { path: diskB } });
    killAfter(t, b);
    await guest(cli, a, "echo alpha > /opt/marker; sync");
    const inode = fs.statSync(diskA).ino;
    const snap = await run(cli, [
      "snapshot",
      b.ready.session,
      "--output",
      diskA,
    ]);
    assert.notEqual(snap.code, 0, snap.stdout);
    assert.match(snap.stderr, /root disk of a running VM/);
    // B runs on, A's disk is A's
    assert.equal(await guest(cli, b, "echo alive"), "alive\n");
    assert.equal(fs.statSync(diskA).ino, inode);
    assert.equal(await guest(cli, a, "cat /opt/marker"), "alpha\n");
    for (const r of [a, b]) {
      process.kill(r.ready.pid, "SIGTERM");
      assert.equal(await exitsWithin(r, 30_000), 0, r.stderr());
    }
  });

  test(`serve (${name} cli): a refused snapshot's undelivered answer ends its connection too`, {
    skip,
    timeout: timeout * 2,
  }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-serve-ref-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const disk = await qcowDisk(cli, dir);
    const r = await startServe(cli, { rootDisk: { path: disk } });
    killAfter(t, r);
    await guest(
      cli,
      r,
      "touch /tmp/fail-once; " +
        fakeSync(
          '[ "$1" = -f ] && [ -e /tmp/fail-once ] && { rm /tmp/fail-once; echo "sync: Input/output error" >&2; exit 1; }',
        ),
    );
    const net = await import("node:net");
    const stalled = async (extra: unknown[]) => {
      const sock = net.connect(r.ready.socket);
      await new Promise<void>((res) => sock.once("connect", () => res()));
      t.after(() => sock.destroy());
      sock.pause();
      for (const m of extra) sock.write(frame(m));
      sock.write(
        frame({
          type: "exec",
          id: 1,
          cmd: "/bin/sh",
          argv: [
            "-c",
            "/bin/busybox dd if=/dev/zero bs=1M count=4 2>/dev/null",
          ],
          stdout_window: 8 * 1024 * 1024,
        }),
      );
      return sock;
    };
    // A's snapshot fails; its answer waits behind its output
    const a = await stalled([]);
    await new Promise((res) => setTimeout(res, 1000));
    a.write(
      frame({ type: "snapshot", id: 2, path: path.join(dir, "a.qcow2") }),
    );
    await new Promise((res) => setTimeout(res, 1000));
    // B's is refused meanwhile, and B does not read either
    const b = await stalled([
      { type: "exec", id: 7, cmd: "sleep", argv: ["978"] },
    ]);
    await new Promise((res) => setTimeout(res, 1000));
    b.write(
      frame({ type: "snapshot", id: 3, path: path.join(dir, "b.qcow2") }),
    );
    a.destroy();
    await new Promise((res) => setTimeout(res, 13_000));
    let left = "";
    for (let i = 0; i < 50; i++) {
      left = await guest(cli, r, "pgrep -x -f 'sleep 978' || true");
      if (!left.trim()) break;
      await new Promise((res) => setTimeout(res, 100));
    }
    assert.equal(left.trim(), "", "B's command outlived its stalled answer");
    process.kill(r.ready.pid, "SIGTERM");
    assert.equal(await exitsWithin(r, 30_000), 0, r.stderr());
  });
}
