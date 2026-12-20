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
import { type CheckpointError, VM, type VmStopEvent } from "../src/vm/core.ts";
import { MemoryProvider } from "../src/vfs/node/index.ts";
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

/**
 * A daemon that reports the VM `stopped` and goes away before its `exit`
 * report still ends the VM for `onStop` (a fake daemon speaking the
 * controller protocol drops the exit frame).
 */
test("vm.onStop: a stop whose exit report never came still counts", {
  timeout: 30_000,
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-no-exit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transport = path.resolve(
    import.meta.dirname,
    "../src/native/transport.ts",
  );
  const daemon = path.join(dir, "daemon.mjs");
  fs.writeFileSync(
    daemon,
    `import { encodeNativeFrame, decodeNativeFrame, NativeFrameReader } from ${JSON.stringify(transport)};
const send = (t, id, p) => process.stdout.write(encodeNativeFrame({ v: 1, t, id, p }));
send("hello", 0, { protocol: 1, version: "0.0.0", features: ["exec", "files", "image"], pid: process.pid });
const reader = new NativeFrameReader();
process.stdin.on("data", (chunk) => reader.push(chunk, (frame) => {
  const m = decodeNativeFrame(frame);
  if (m.t === "client_open") {
    send("status", 0, { state: "running", vmm_pid: null });
    send("client_status", 0, { client: m.p.client, state: "running" });
    // the VM stops: the status arrives, the exit report does not
    setTimeout(() => { send("status", 0, { state: "stopped", vmm_pid: null }); setTimeout(() => process.exit(0), 50); }, 300);
    return;
  }
  if (m.id) send(m.t + "_result", m.id, { ok: true });
}));
process.stdin.on("end", () => process.exit(0));
`,
  );
  const vm = await VM.create({
    native: { command: [process.execPath, daemon], remote: true, image: "x" },
    sandbox: { vmm: "qemu", netEnabled: false },
    vfs: null,
    startTimeoutMs: 10_000,
  });
  const events: VmStopEvent[] = [];
  vm.onStop((e) => events.push(e));
  try {
    await vm.start();
    await until(() => events.length > 0, 5000);
    assert.equal(events.length, 1, JSON.stringify(events));
  } finally {
    await vm.close().catch(() => {});
  }
});

test("checkpoint: every failed export keeps its own recovery disk, named in recoveryPath", {
  skip,
  timeout: timeout * 2,
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-recovery-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const base = await VM.create({ vfs: null, sandbox: { netEnabled: false } });
  await base.checkpoint(path.join(dir, "base.qcow2"));
  // the same mistaken target (a directory) for two VMs of one process
  const target = path.join(dir, "bad");
  fs.mkdirSync(path.join(target, "inside"), { recursive: true });
  const kept: string[] = [];
  for (const name of ["first", "second"]) {
    const disk = path.join(dir, `${name}.qcow2`);
    fs.copyFileSync(path.join(dir, "base.qcow2"), disk);
    const vm = await VM.create({
      vfs: null,
      sandbox: {
        netEnabled: false,
        rootDiskPath: disk,
        rootDiskFormat: "qcow2",
      },
    });
    try {
      const w = await vm.exec(["/bin/sh", "-c", `echo ${name} > /opt/name`]);
      assert.equal(w.exitCode, 0, w.stderr);
      const err = (await vm.checkpoint(target).then(
        () => assert.fail("the checkpoint reported success"),
        (e: Error) => e,
      )) as CheckpointError;
      assert.ok(err.recoveryPath, err.message);
      assert.ok(err.message.includes(err.recoveryPath!), err.message);
      kept.push(err.recoveryPath!);
    } finally {
      await vm.close();
    }
  }
  assert.notEqual(kept[0], kept[1]);
  for (const [i, name] of ["first", "second"].entries()) {
    // each is its VM's disk, with its last write
    const disk = path.join(dir, `${name}-back.qcow2`);
    fs.renameSync(kept[i]!, disk);
    const vm = await VM.create({
      vfs: null,
      sandbox: {
        netEnabled: false,
        rootDiskPath: disk,
        rootDiskFormat: "qcow2",
      },
    });
    try {
      const r = await vm.exec(["/bin/cat", "/opt/name"]);
      assert.equal(r.stdout, `${name}\n`, r.stderr);
    } finally {
      await vm.close();
    }
  }
});

test("checkpoint: a shutdown that fails after the export still says where the disk is", {
  skip,
  timeout: timeout * 2,
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-closefail-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const base = await VM.create({ vfs: null, sandbox: { netEnabled: false } });
  await base.checkpoint(path.join(dir, "base.qcow2"));
  const disk = path.join(dir, "own.qcow2");
  fs.copyFileSync(path.join(dir, "base.qcow2"), disk);
  class FailingClose extends MemoryProvider {
    async close() {
      throw new Error("provider close failed");
    }
  }
  const vm = await VM.create({
    sandbox: {
      netEnabled: false,
      rootDiskPath: disk,
      rootDiskFormat: "qcow2",
      vfsProvider: new FailingClose(),
    },
  });
  const w = await vm.exec(["/bin/sh", "-c", "echo kept > /opt/name"]);
  assert.equal(w.exitCode, 0, w.stderr);
  const err = (await vm.checkpoint(path.join(dir, "snap.qcow2")).then(
    () => assert.fail("the checkpoint reported success"),
    (e: Error) => e,
  )) as CheckpointError;
  assert.match(err.message, /provider close failed/);
  assert.ok(err.recoveryPath, err.message);
  assert.ok(fs.statSync(err.recoveryPath!).size > 0);
  // the VM's disk, with its last write
  const back = path.join(dir, "back.qcow2");
  fs.renameSync(err.recoveryPath!, back);
  const again = await VM.create({
    vfs: null,
    sandbox: { netEnabled: false, rootDiskPath: back, rootDiskFormat: "qcow2" },
  });
  try {
    const r = await again.exec(["/bin/cat", "/opt/name"]);
    assert.equal(r.stdout, "kept\n", r.stderr);
  } finally {
    await again.close();
  }
});
