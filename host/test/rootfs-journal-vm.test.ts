/**
 * Journaled root filesystem in the guest: the root is mounted with its
 * journal, a persistent root disk whose VM was killed mid-write comes back
 * through journal replay, and the same disk still boots attached read-only
 * (where the journal cannot be replayed).
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ensureGuestAssets } from "../src/assets.ts";
import { VM } from "../src/vm/core.ts";
import { scheduleForceExit, shouldSkipVmTests } from "./helpers/vm-fixture.ts";

const skip = shouldSkipVmTests()
  ? "hardware virtualization unavailable"
  : false;
const timeout = Number(process.env.WS_TIMEOUT ?? 120000);

test.after(() => scheduleForceExit());

const OLD_IMAGE_HINT =
  "no journal on the root filesystem (a guest image built before journaled roots?)";

test("journaled root: the root filesystem is mounted with its journal", {
  skip,
  timeout,
}, async () => {
  const vm = await VM.create();
  try {
    const r = await vm.exec(["/bin/sh", "-c", "ls /proc/fs/jbd2/"]);
    assert.match(
      String(r.stdout),
      /^vda-\d+$/m,
      `${OLD_IMAGE_HINT}: ${r.stdout}${r.stderr}`,
    );
  } finally {
    await vm.close();
  }
});

/** Boots `disk`, runs `script` and kills the VMM without a shutdown. */
async function runAndKill(disk: string, script: string): Promise<void> {
  const vm = await VM.create({
    sandbox: { rootDiskPath: disk, rootDiskFormat: "raw" },
  });
  try {
    const r = await vm.exec(["/bin/sh", "-c", script]);
    assert.equal(r.exitCode, 0, String(r.stderr));
    const pid = vm.getHostPid();
    assert.ok(pid, "no VMM pid");
    process.kill(pid, "SIGKILL");
    for (let i = 0; i < 200; i++) {
      try {
        process.kill(pid, 0);
      } catch {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } finally {
    await vm.close().catch(() => {});
  }
}

test("journaled root: a killed VM's persistent disk is recovered at the next boot", {
  skip,
  timeout,
}, async (t) => {
  const assets = await ensureGuestAssets();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-journal-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const disk = path.join(dir, "root.ext4");
  fs.copyFileSync(assets.rootfsPath, disk);

  // a synced file, then metadata churn that is still in flight at the kill
  await runAndKill(
    disk,
    [
      "ls /proc/fs/jbd2/ | grep -q '^vda-' || { echo no-journal >&2; exit 1; }",
      "echo kept > /synced && sync",
      "mkdir -p /churn && i=0; while [ $i -lt 200 ]; do echo $i > /churn/f$i; i=$((i+1)); done",
    ].join("; "),
  );

  const vm = await VM.create({
    sandbox: { rootDiskPath: disk, rootDiskFormat: "raw" },
  });
  try {
    const r = await vm.exec([
      "/bin/sh",
      "-c",
      "cat /synced; touch /after && echo writable; dmesg | grep -c 'recovery complete'",
    ]);
    const [kept, writable, recovered] = String(r.stdout).trim().split("\n");
    assert.equal(kept, "kept", String(r.stdout) + String(r.stderr));
    assert.equal(writable, "writable", String(r.stdout) + String(r.stderr));
    assert.ok(Number(recovered) >= 1, `journal not replayed: ${r.stdout}`);
  } finally {
    await vm.close();
  }

  // dirty again, then attached read-only: mounted without journal replay
  await runAndKill(disk, "echo again > /synced2 && sync; touch /churn2");
  const ro = await VM.create({
    sandbox: {
      rootDiskPath: disk,
      rootDiskFormat: "raw",
      rootDiskReadOnly: true,
    },
  });
  try {
    const r = await ro.exec([
      "/bin/sh",
      "-c",
      "cat /synced; touch /nope 2>/dev/null && echo writable || echo readonly",
    ]);
    assert.equal(String(r.stdout).trim(), "kept\nreadonly", String(r.stderr));
  } finally {
    await ro.close();
  }
});
