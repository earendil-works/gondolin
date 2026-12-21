/**
 * Starts whose krun capability probe fails: the failure is not remembered
 * (an abnormal exit is no answer), a retry right after the failed start
 * works even when the daemon's frames arrive one per event-loop turn (a
 * remote transport), one start costs one probe, and the SDK's own
 * `--version` check of a local VMM binary neither blocks the event loop nor
 * runs unbounded.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  decodeNativeFrame,
  encodeNativeFrame,
  NativeFrameReader,
  spawnNativeConnection,
} from "../src/native/transport.ts";
import { checkVmmVersion, VM } from "../src/vm/core.ts";
import {
  getKrunRuntimeSkipReason,
  resolveKrunRunnerPath,
  scheduleForceExit,
} from "./helpers/vm-fixture.ts";

test.after(() => scheduleForceExit());

const daemon =
  process.env.GONDOLIN_NATIVE_BIN?.trim() ||
  path.resolve(import.meta.dirname, "../../native/target/release/gondolind");

/** A runner wrapper whose first `--capabilities` runs `first`; logs calls */
function wrapper(dir: string, first: string): string {
  const runner = resolveKrunRunnerPath()!;
  const file = path.join(dir, "runner");
  fs.writeFileSync(
    `${file}.tmp`,
    `#!/bin/sh
echo "$1" >> ${dir}/calls
if test "$1" = --capabilities && ! test -f ${dir}/once; then
  touch ${dir}/once
  ${first}
fi
exec ${runner} "$@"
`,
    { mode: 0o755 },
  );
  fs.renameSync(`${file}.tmp`, file);
  return file;
}

const calls = (dir: string) =>
  fs
    .readFileSync(path.join(dir, "calls"), "utf8")
    .trim()
    .split("\n")
    .filter((c) => c === "--capabilities").length;

/** The daemon over a transport delivering one frame per event-loop turn */
function slowFrames() {
  const c = spawnNativeConnection([daemon]);
  const reader = new NativeFrameReader();
  return {
    ...c,
    onStdout: (f: (data: Buffer) => void) =>
      c.onStdout((data: Buffer) =>
        reader.push(data, (frame: Buffer) => {
          const m = decodeNativeFrame(frame) as any;
          setImmediate(() => f(encodeNativeFrame(m)));
        }),
      ),
  };
}

async function skipReason(): Promise<string | false> {
  if (!fs.existsSync(daemon))
    return "gondolind not built (cargo build --release -p gondolind)";
  return await getKrunRuntimeSkipReason();
}

for (const vfs of [null, undefined] as const) {
  const label = vfs === null ? "vfs:null" : "with a VFS";
  test(`krun (${label}): a probe that exits abnormally is not remembered, and an immediate retry boots`, {
    timeout: 60_000,
  }, async (t) => {
    const reason = await skipReason();
    if (reason) return t.skip(reason);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-probe-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    // the daemon resolves it (a remote session sends no local paths)
    const image = "alpine-base:latest";
    const vm = await VM.create({
      native: { connect: slowFrames, image, remote: true },
      sandbox: {
        vmm: "krun",
        krunRunnerPath: wrapper(dir, "exit 75"),
        netEnabled: false,
      },
      ...(vfs === null ? { vfs: null } : {}),
      startTimeoutMs: 30_000,
    });
    try {
      await assert.rejects(
        vm.start(),
        /could not determine whether .* has the no-tsi capability \(--capabilities exited with status 75\)/,
      );
      // one probe for the failed start (virtio-fs setup and boot share it)
      assert.equal(calls(dir), 1);
      // right away, with the daemon's close of the failed client still in
      // flight: a new client, a new probe, a boot
      await vm.start();
      const r = await vm.exec(["/bin/sh", "-c", "ls /sys/class/net"]);
      assert.equal(r.stdout.trim(), "lo");
      assert.equal(calls(dir), 2);
    } finally {
      await vm.close();
    }
  });
}

test("the SDK's --version check of a local VMM is bounded and does not block", {
  timeout: 30_000,
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-version-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const vmm = path.join(dir, "vmm");
  fs.writeFileSync(
    vmm,
    `#!/bin/sh\nsleep 30 &\necho $! > ${dir}/child\nsleep 30\n`,
    { mode: 0o755 },
  );
  const started = Date.now();
  let ticked = 0;
  const tick = setTimeout(() => {
    ticked = Date.now() - started;
  }, 50);
  await assert.rejects(
    checkVmmVersion(vmm, 500),
    /--version did not answer within 0.5s/,
  );
  clearTimeout(tick);
  assert.ok(
    ticked > 0 && ticked < 400,
    `the event loop was blocked (${ticked} ms)`,
  );
  // its process group (the child it left too) is gone
  const child = Number(fs.readFileSync(path.join(dir, "child"), "utf8"));
  await new Promise((r) => setTimeout(r, 100));
  assert.throws(() => process.kill(child, 0));
  await assert.rejects(checkVmmVersion(path.join(dir, "missing"), 500), {
    code: "ENOENT",
  });
  fs.writeFileSync(vmm, "#!/bin/sh\nexit 3\n", { mode: 0o755 });
  await assert.rejects(checkVmmVersion(vmm, 500), /status 3/);
  fs.writeFileSync(vmm, "#!/bin/sh\necho 1.0\n", { mode: 0o755 });
  await checkVmmVersion(vmm, 500);
});

test("closing a VM during its --version check starts no daemon and ends the check", {
  timeout: 30_000,
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-cancel-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // named for the host's architecture (the image's)
  const vmm = path.join(
    dir,
    process.arch === "x64" ? "qemu-system-x86_64" : "qemu-system-aarch64",
  );
  // answers --version after 600 ms (as a slow disk might)
  fs.writeFileSync(
    vmm,
    `#!/bin/sh\necho $$ > ${dir}/pid\nsleep 0.6\necho QEMU 9.0\n`,
    { mode: 0o755 },
  );
  const vm = await VM.create({
    sandbox: { vmm: "qemu", qemuPath: vmm, netEnabled: false },
    vfs: null,
  });
  const started = vm.start().catch((err: Error) => err);
  await new Promise((r) => setTimeout(r, 100));
  await vm.close();
  assert.match(String(await started), /cancelled|closed/);
  await new Promise((r) => setTimeout(r, 1200));
  const server = (vm as any).server;
  assert.equal(server?.getDaemonPid?.() ?? null, null, "a daemon was started");
  const pid = Number(fs.readFileSync(path.join(dir, "pid"), "utf8"));
  assert.throws(() => process.kill(pid, 0), "the --version check still runs");
});
