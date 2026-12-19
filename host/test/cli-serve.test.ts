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
