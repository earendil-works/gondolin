/**
 * `vm.onStop` (once per stop, not for `close()`, with the VMM's exit) and
 * checkpoints that fail late: a checkpoint of the VM's own disk whose
 * export answer is lost must keep the disk (the daemon moved it) and say
 * where, and a checkpoint never depends on the session's environment.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { VmCheckpoint } from "../src/checkpoint.ts";
import { VM, type VmStopEvent } from "../src/vm/core.ts";
import {
  scheduleForceExit,
  shouldSkipVmTests,
  skipOnFirecracker,
} from "./helpers/vm-fixture.ts";

const skip = shouldSkipVmTests() || skipOnFirecracker("disk checkpoints");
const timeout = Number(process.env.WS_TIMEOUT ?? 120000);

test.after(() => scheduleForceExit());

async function until(check: () => boolean, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("vm.onStop: once for a killed VMM, with its signal; never for close()", {
  skip,
  timeout,
}, async () => {
  const closed = await VM.create({ vfs: null, sandbox: { netEnabled: false } });
  const closedEvents: VmStopEvent[] = [];
  closed.onStop((e) => closedEvents.push(e));
  await closed.start();
  await closed.close();
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(closedEvents, [], "close() is no stop to report");

  const vm = await VM.create({ vfs: null, sandbox: { netEnabled: false } });
  const events: VmStopEvent[] = [];
  vm.onStop((e) => events.push(e));
  try {
    await vm.start();
    const pid = vm.getHostPid();
    assert.ok(pid, "a local VM has a VMM pid");
    process.kill(pid!, "SIGKILL");
    await until(() => events.length > 0);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.signal, "SIGKILL");
    assert.equal(events[0]!.reason, "VM exited with signal SIGKILL");
    assert.equal(events[0]!.checkpoint, null);
  } finally {
    await vm.close();
  }
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(events.length, 1, "close() after the stop adds nothing");
});

test("checkpoint: a lost export answer keeps the VM's own disk and says where", {
  skip,
  timeout,
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-lost-ack-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // a qcow2 disk of the VM's own: a checkpoint of a fresh VM
  const base = await VM.create({ vfs: null, sandbox: { netEnabled: false } });
  await base.checkpoint(path.join(dir, "base.qcow2"));
  const disk = path.join(dir, "own.qcow2");
  fs.copyFileSync(path.join(dir, "base.qcow2"), disk);

  const vm = await VM.create({
    vfs: null,
    // the checkpoint's flush must not use the session's PATH
    env: { PATH: "/missing" },
    sandbox: {
      netEnabled: false,
      rootDiskPath: disk,
      rootDiskFormat: "qcow2",
    },
  });
  try {
    const w = await vm.exec(["/bin/sh", "-c", "echo kept > /opt/marker"]);
    assert.equal(w.exitCode, 0, w.stderr);
    // the daemon exports, its answer never arrives
    const server = (vm as any).server;
    const exportCheckpoint = server.exportCheckpoint.bind(server);
    server.exportCheckpoint = async (dest: string) => {
      await exportCheckpoint(dest);
      throw new Error("sandbox connection closed");
    };
    const output = path.join(dir, "out.qcow2");
    const err: Error = await vm.checkpoint(output).then(
      () => assert.fail("the checkpoint reported success"),
      (e: Error) => e,
    );
    const left = /the root disk was left at (.+)\)$/.exec(err.message)?.[1];
    assert.ok(left, err.message);
    assert.equal(fs.existsSync(disk), false, "the daemon moved the disk");
    assert.equal(fs.existsSync(output), false);
    assert.ok(fs.statSync(left!).size > 0, "the only copy is kept");

    // what was written just before is on it
    await vm.close();
    fs.renameSync(left!, disk);
    const again = await VM.create({
      vfs: null,
      sandbox: {
        netEnabled: false,
        rootDiskPath: disk,
        rootDiskFormat: "qcow2",
      },
    });
    try {
      const r = await again.exec(["/bin/cat", "/opt/marker"]);
      assert.equal(r.stdout, "kept\n", r.stderr);
    } finally {
      await again.close();
    }
  } finally {
    await vm.close();
  }
});

test("checkpoint: replaces an older checkpoint only once complete", {
  skip,
  timeout,
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-ckpt-dir-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const base = await VM.create({ vfs: null, sandbox: { netEnabled: false } });
  await base.checkpoint(path.join(dir, "base.qcow2"));
  const disk = path.join(dir, "own.qcow2");
  fs.copyFileSync(path.join(dir, "base.qcow2"), disk);
  const vm = await VM.create({
    vfs: null,
    sandbox: { netEnabled: false, rootDiskPath: disk, rootDiskFormat: "qcow2" },
  });
  try {
    await vm.start();
    // the target cannot be replaced (a directory): the export happened, the
    // disk is kept next to it, and the error says where
    const target = path.join(dir, "target");
    fs.mkdirSync(path.join(target, "inside"), { recursive: true });
    const err: Error = await vm.checkpoint(target).then(
      () => assert.fail("the checkpoint reported success"),
      (e: Error) => e,
    );
    const left = /the root disk was left at (.+)\)$/.exec(err.message)?.[1];
    assert.ok(left, err.message);
    assert.ok(VmCheckpoint.load(left!), "complete, with its trailer");
    assert.ok(fs.statSync(path.join(target, "inside")).isDirectory());
  } finally {
    await vm.close();
  }
});
