/**
 * Journaled root filesystem in the guest, on QEMU and krun: the root is
 * mounted with its journal, a persistent root disk whose VM was killed comes
 * back through journal replay, a read-only boot of a used disk shows what
 * the guest last flushed (replayed into a throwaway layer, the disk itself
 * untouched), and a writable disk whose journal is corrupt fails to boot
 * instead of coming up read-only.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ensureGuestAssets } from "../src/assets.ts";
import { VM } from "../src/vm/core.ts";
import {
  getKrunRuntimeSkipReason,
  resolveKrunRunnerPath,
  scheduleForceExit,
  shouldSkipVmTests,
} from "./helpers/vm-fixture.ts";

const timeout = Number(process.env.WS_TIMEOUT ?? 120000);
const requireKrun = process.env.GONDOLIN_REQUIRE_KRUN === "1";

test.after(() => scheduleForceExit());

const OLD_IMAGE_HINT =
  "no journal on the root filesystem (a guest image built before journaled roots?)";

type Backend = "qemu" | "krun";
const backends: Backend[] = ["qemu", "krun"];

/** Whether the guest image's rootfs has a journal (`has_journal`) */
async function imageHasJournal(): Promise<boolean> {
  const fd = fs.openSync((await ensureGuestAssets()).rootfsPath, "r");
  try {
    const buf = Buffer.alloc(4);
    fs.readSync(fd, buf, 0, 4, 1024 + 0x5c);
    return (buf.readUInt32LE(0) & 0x4) !== 0;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Why a test on `backend` cannot run here; `journal`: it needs a guest image
 * with a journaled root (built with this version; the published image may
 * predate it, and then nothing needs replaying)
 */
async function skipReason(
  backend: Backend,
  journal = true,
): Promise<string | false> {
  if (shouldSkipVmTests()) return "hardware virtualization unavailable";
  if (backend === "krun") {
    const reason = await getKrunRuntimeSkipReason();
    if (reason && requireKrun) throw new Error(reason);
    if (reason) return reason;
  }
  if (journal && !(await imageHasJournal())) {
    return "the guest image has no journaled root (built before this version)";
  }
  return false;
}

function sandbox(backend: Backend, disk: string, readOnly = false) {
  return {
    vmm: backend,
    ...(backend === "krun"
      ? { krunRunnerPath: resolveKrunRunnerPath() ?? undefined }
      : {}),
    rootDiskPath: disk,
    rootDiskFormat: "raw" as const,
    rootDiskReadOnly: readOnly,
  };
}

async function sh(vm: VM, script: string): Promise<string> {
  const r = await vm.exec(["/bin/sh", "-c", script]);
  return String(r.stdout) + String(r.stderr);
}

/** Runs `script` on a read-write boot of `disk`, then kills the VMM */
async function runAndKill(backend: Backend, disk: string, script: string) {
  const vm = await VM.create({ sandbox: sandbox(backend, disk) });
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

/** `s_feature_incompat` RECOVER of the raw ext4 `disk` (needs replay) */
function needsRecovery(disk: string): boolean {
  const fd = fs.openSync(disk, "r");
  try {
    const buf = Buffer.alloc(4);
    fs.readSync(fd, buf, 0, 4, 1024 + 0x60);
    return (buf.readUInt32LE(0) & 0x4) !== 0;
  } finally {
    fs.closeSync(fd);
  }
}

/** fsync without sync(2): the data and its metadata reach only the journal */
const FSYNC_ONLY = (file: string, text: string) =>
  `python3 -c 'import os
fd = os.open("${file}", os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o644)
os.write(fd, b"${text}\\n"); os.fsync(fd); os.close(fd)
d = os.open("/", os.O_RDONLY); os.fsync(d); os.close(d)'`;

async function freshDisk(t: test.TestContext): Promise<string> {
  const assets = await ensureGuestAssets();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-journal-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const disk = path.join(dir, "root.ext4");
  fs.copyFileSync(assets.rootfsPath, disk);
  return disk;
}

for (const backend of backends) {
  test(`journaled root (${backend}): mounted with its journal`, {
    timeout,
  }, async (t) => {
    const skip = await skipReason(backend);
    if (skip) return t.skip(skip);
    const disk = await freshDisk(t);
    const vm = await VM.create({ sandbox: sandbox(backend, disk) });
    try {
      const out = await sh(vm, "ls /proc/fs/jbd2/");
      assert.match(out, /^vda-\d+$/m, `${OLD_IMAGE_HINT}: ${out}`);
    } finally {
      await vm.close();
    }
  });

  test(`journaled root (${backend}): a killed VM's disk is replayed at the next boot`, {
    timeout,
  }, async (t) => {
    const skip = await skipReason(backend);
    if (skip) return t.skip(skip);
    const disk = await freshDisk(t);
    await runAndKill(
      backend,
      disk,
      [
        "ls /proc/fs/jbd2/ | grep -q '^vda-' || { echo no-journal >&2; exit 1; }",
        "echo kept > /synced && sync",
        FSYNC_ONLY("/fsynced", "fsynced"),
      ].join("; "),
    );
    assert.equal(needsRecovery(disk), true);
    const vm = await VM.create({ sandbox: sandbox(backend, disk) });
    try {
      const out = await sh(
        vm,
        "cat /synced /fsynced; touch /after && echo writable; dmesg | grep -c 'recovery complete'",
      );
      const [kept, fsynced, writable, recovered] = out.trim().split("\n");
      assert.equal(kept, "kept", out);
      assert.equal(fsynced, "fsynced", out);
      assert.equal(writable, "writable", out);
      assert.ok(Number(recovered) >= 1, `journal not replayed: ${out}`);
    } finally {
      await vm.close();
    }
  });

  test(`journaled root (${backend}): a read-only boot of a used disk sees its last flushed state`, {
    timeout,
  }, async (t) => {
    const skip = await skipReason(backend);
    if (skip) return t.skip(skip);
    const disk = await freshDisk(t);
    // a plain session: written, renamed, chmodded and rewritten in place
    // with fsync only, then vm.close() (which never unmounts)
    let vm = await VM.create({ sandbox: sandbox(backend, disk) });
    try {
      await sh(
        vm,
        [
          "echo public > /marker-public && sync",
          `python3 -c 'import os
os.rename("/marker-public", "/marker-private")
os.chmod("/marker-private", 0o600)
d = os.open("/", os.O_RDONLY); os.fsync(d); os.close(d)
with open("/marker-private", "r+") as f:
    f.write("secret\\n"); f.flush(); os.fsync(f.fileno())'`,
          FSYNC_ONLY("/fsynced2", "fsynced2"),
        ].join("; "),
      );
    } finally {
      await vm.close();
    }
    assert.equal(needsRecovery(disk), true, "vm.close() left the disk clean");
    const before = fs.readFileSync(disk);

    vm = await VM.create({ sandbox: sandbox(backend, disk, true) });
    try {
      const out = await sh(
        vm,
        "ls /marker-public 2>&1 | head -1; stat -c '%a %n' /marker-private; cat /marker-private /fsynced2; touch /x 2>/dev/null && echo writable || echo read-only; grep ' / ' /proc/mounts",
      );
      const lines = out.trim().split("\n");
      assert.match(lines[0]!, /No such file/, out);
      assert.equal(lines[1], "600 /marker-private", out);
      assert.equal(lines[2], "secret", out);
      assert.equal(lines[3], "fsynced2", out);
      assert.equal(lines[4], "read-only", out);
      assert.match(lines[5]!, / ro[,\s]/, out);
      assert.doesNotMatch(out, /norecovery/, out);
    } finally {
      await vm.close();
    }
    assert.ok(
      fs.readFileSync(disk).equals(before),
      "the read-only boot wrote to the disk",
    );
  });
}

/** The first block of the journal (inode 8) of `disk`, via debugfs */
function journalBlock(disk: string): number | null {
  for (const debugfs of [
    "debugfs",
    "/sbin/debugfs",
    "/opt/homebrew/opt/e2fsprogs/sbin/debugfs",
  ]) {
    try {
      const out = execFileSync(debugfs, ["-R", "bmap <8> 0", disk], {
        stdio: ["ignore", "pipe", "ignore"],
      })
        .toString()
        .trim();
      const block = Number(out);
      if (block > 0) return block;
    } catch {
      // next
    }
  }
  return null;
}

test("journaled root (qemu): a corrupt journal fails the boot instead of mounting read-only", {
  timeout,
}, async (t) => {
  const skip = await skipReason("qemu");
  if (skip) return t.skip(skip);
  const disk = await freshDisk(t);
  await runAndKill("qemu", disk, "echo x > /dirty && sync");
  const block = journalBlock(disk);
  if (block === null) return t.skip("debugfs (e2fsprogs) unavailable");
  // the journal superblock's magic
  const fd = fs.openSync(disk, "r+");
  fs.writeSync(fd, Buffer.alloc(4), 0, 4, block * 4096);
  fs.closeSync(fd);
  // the guest's console reaches the debug log with protocol debugging
  const lines: string[] = [];
  const vm = await VM.create({
    startTimeoutMs: 15000,
    sandbox: { ...sandbox("qemu", disk), debug: ["protocol"] },
    debugLog: (_component, message) => lines.push(message),
  });
  try {
    const result: string = await vm
      .exec(["/bin/sh", "-c", "grep ' / ' /proc/mounts"])
      .result.then(
        (r) => `booted: ${r.stdout}`,
        (e: Error) => e.message,
      );
    assert.doesNotMatch(result, /^booted/, result);
    // for this reason, not another
    assert.match(lines.join("\n"), /cannot mount \/dev\/vda \(rw\)/);
  } finally {
    await vm.close().catch(() => {});
  }
});

test("journaled root: a clean disk boots read-only as a read-only device", {
  timeout,
}, async (t) => {
  for (const backend of backends) {
    const skip = await skipReason(backend, false);
    if (skip) continue;
    const disk = await freshDisk(t);
    const vm = await VM.create({ sandbox: sandbox(backend, disk, true) });
    try {
      const out = await sh(
        vm,
        "cat /sys/block/vda/ro; grep ' / ' /proc/mounts",
      );
      assert.match(out, /^1$/m, `${backend}: ${out}`);
      assert.match(out, / ro[,\s]/, `${backend}: ${out}`);
    } finally {
      await vm.close();
    }
  }
});

/**
 * The image's kernel and initramfs beside a complete manifest (naming the
 * initramfs, with its checksum) without "root-ro": an image built before
 * read-only views
 */
function oldImage(
  t: { after: (fn: () => void) => void },
  assets: { kernelPath: string; initrdPath: string; rootfsPath: string },
) {
  const old = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-old-image-"));
  t.after(() => fs.rmSync(old, { recursive: true, force: true }));
  fs.copyFileSync(assets.kernelPath, path.join(old, "vmlinuz-virt"));
  fs.copyFileSync(assets.initrdPath, path.join(old, "initramfs.cpio.lz4"));
  fs.writeFileSync(
    path.join(old, "manifest.json"),
    JSON.stringify({
      features: ["vsock"],
      assets: {
        kernel: "vmlinuz-virt",
        initramfs: "initramfs.cpio.lz4",
        rootfs: "rootfs.ext4",
      },
      checksums: {
        kernel: "",
        initramfs: createHash("sha256")
          .update(fs.readFileSync(path.join(old, "initramfs.cpio.lz4")))
          .digest("hex"),
        rootfs: "",
      },
    }),
  );
  return {
    kernelPath: path.join(old, "vmlinuz-virt"),
    initrdPath: path.join(old, "initramfs.cpio.lz4"),
    rootfsPath: assets.rootfsPath,
  };
}

function compress(disk: string, name: string, extra: string[] = []) {
  const out = path.join(path.dirname(disk), name);
  execFileSync("qemu-img", [
    "convert",
    "-f",
    "raw",
    "-O",
    "qcow2",
    "-c",
    ...extra,
    disk,
    out,
  ]);
  return out;
}

test("journaled root (qemu): an image whose initramfs does not know ro gets no read-only view", {
  timeout,
}, async (t) => {
  const skip = await skipReason("qemu");
  if (skip) return t.skip(skip);
  const assets = await ensureGuestAssets();
  const disk = await freshDisk(t);
  // used once: the journal needs replaying
  let vm = await VM.create({ sandbox: sandbox("qemu", disk) });
  await sh(vm, "echo used > /used && sync");
  await vm.close();
  vm = await VM.create({
    startTimeoutMs: 15000,
    sandbox: {
      ...sandbox("qemu", disk, true),
      imagePath: oldImage(t, assets),
    },
  });
  try {
    await assert.rejects(vm.exec("true").result, /root-ro/);
  } finally {
    await vm.close().catch(() => {});
  }
});

test("journaled root (qemu): a kernel command line that would be cut is refused", {
  timeout,
}, async (t) => {
  const skip = await skipReason("qemu", false);
  if (skip) return t.skip(skip);
  const disk = await freshDisk(t);
  // long tmpfs paths: the kernel would cut the line, and `ro` with it
  const tmpfs = Object.fromEntries(
    [
      "/tmp",
      ...Array.from({ length: 12 }, (_, i) => `/tmp/${i}${"x".repeat(165)}`),
    ].map((p) => [p, {}]),
  );
  const vm = await VM.create({
    startTimeoutMs: 15000,
    sandbox: { ...sandbox("qemu", disk, true), tmpfs },
  });
  try {
    await assert.rejects(
      vm.exec("true").result,
      /kernel command line is \d+ bytes/,
    );
  } finally {
    await vm.close().catch(() => {});
  }
});

/** A used copy of the image's rootfs: its journal needs replaying */
async function usedDisk(t: test.TestContext, backend: Backend) {
  const disk = await freshDisk(t);
  const vm = await VM.create({ sandbox: sandbox(backend, disk) });
  await sh(vm, "echo used > /used && sync");
  await vm.close();
  assert.equal(needsRecovery(disk), true);
  return disk;
}

test("journaled root (qemu): the manifest beside the initramfs decides, not the kernel's", {
  timeout,
}, async (t) => {
  const skip = await skipReason("qemu");
  if (skip) return t.skip(skip);
  const assets = await ensureGuestAssets();
  const manifest = JSON.parse(
    fs.readFileSync(
      path.join(path.dirname(assets.initrdPath), "manifest.json"),
      "utf8",
    ),
  );
  if (!manifest.features?.includes("root-ro")) {
    return t.skip("the guest image predates read-only views (no root-ro)");
  }
  const disk = await usedDisk(t, "qemu");
  // a kernel whose directory claims root-ro, an initramfs outside any image
  const kernelDir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-kernel-"));
  const initrdDir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-initrd-"));
  t.after(() => {
    fs.rmSync(kernelDir, { recursive: true, force: true });
    fs.rmSync(initrdDir, { recursive: true, force: true });
  });
  fs.copyFileSync(assets.kernelPath, path.join(kernelDir, "vmlinuz-virt"));
  fs.writeFileSync(
    path.join(kernelDir, "manifest.json"),
    JSON.stringify(manifest),
  );
  fs.copyFileSync(
    assets.initrdPath,
    path.join(initrdDir, "initramfs.cpio.lz4"),
  );
  const boot = async (initrdPath: string) =>
    VM.create({
      startTimeoutMs: 20000,
      sandbox: {
        ...sandbox("qemu", disk, true),
        imagePath: {
          kernelPath: path.join(kernelDir, "vmlinuz-virt"),
          initrdPath,
          rootfsPath: assets.rootfsPath,
        },
      },
    });
  let vm = await boot(path.join(initrdDir, "initramfs.cpio.lz4"));
  try {
    await assert.rejects(
      vm.exec("true").result,
      /no manifest\.json beside the initramfs/,
    );
  } finally {
    await vm.close().catch(() => {});
  }
  // a manifest without the initramfs's checksum is no evidence
  const { checksums: _ignored, ...withoutSums } = manifest;
  fs.writeFileSync(
    path.join(initrdDir, "manifest.json"),
    JSON.stringify(withoutSums),
  );
  vm = await boot(path.join(initrdDir, "initramfs.cpio.lz4"));
  try {
    await assert.rejects(vm.exec("true").result, /has no initramfs checksum/);
  } finally {
    await vm.close().catch(() => {});
  }
  // the image's own initramfs (its manifest beside it): a view
  vm = await boot(assets.initrdPath);
  try {
    const out = await sh(
      vm,
      "cat /used; touch /x 2>/dev/null && echo writable || echo read-only",
    );
    assert.equal(out.trim(), "used\nread-only");
  } finally {
    await vm.close();
  }
});

for (const backend of backends) {
  test(`journaled root (${backend}): a rw the guest would honour after ro is refused`, {
    timeout,
  }, async (t) => {
    const skip = await skipReason(backend);
    if (skip) return t.skip(skip);
    const disk = await usedDisk(t, backend);
    const console =
      process.arch === "arm64" ? "console=ttyAMA0" : "console=ttyS0";
    const base =
      backend === "krun"
        ? "console=hvc0 root=/dev/vda rootfstype=ext4 rw init=/init"
        : `${console} initramfs_async=1`;
    for (const append of [
      `${base} -- log rw`,
      `${base} "rw"`,
      // a quoted value holding " -- " is no separator
      `${base} x="a -- b" "rw"`,
      `${base} gondolin.overlay`,
    ]) {
      const vm = await VM.create({
        startTimeoutMs: 20000,
        sandbox: { ...sandbox(backend, disk, true), append },
      });
      try {
        await assert.rejects(
          vm.exec("true").result,
          /asks for (rw|gondolin\.overlay)/,
        );
      } finally {
        await vm.close().catch(() => {});
      }
    }
  });

  test(`journaled root (${backend}): a used compressed disk, or one the host cannot read, boots read-only as a view`, {
    timeout,
  }, async (t) => {
    const skip = await skipReason(backend);
    if (skip) return t.skip(skip);
    try {
      execFileSync("qemu-img", ["--version"], { stdio: "ignore" });
    } catch {
      return t.skip("qemu-img unavailable");
    }
    const disk = await usedDisk(t, backend);
    // zlib clusters are read on the host (a replay is needed: a view); zstd
    // ones are not (not known to be clean: a view; libkrun cannot read them)
    const disks = [compress(disk, "compressed.qcow2")];
    if (backend === "qemu") {
      try {
        disks.push(
          compress(disk, "zstd.qcow2", ["-o", "compression_type=zstd"]),
        );
      } catch {
        // qemu-img without zstd
      }
    }
    for (const compressed of disks) {
      const vm = await VM.create({
        startTimeoutMs: 30000,
        sandbox: {
          ...sandbox(backend, compressed, true),
          rootDiskFormat: "qcow2",
        },
      });
      try {
        const out = await sh(
          vm,
          "cat /used; touch /x 2>/dev/null && echo writable || echo read-only",
        );
        assert.equal(out.trim(), "used\nread-only", compressed);
      } finally {
        await vm.close();
      }
    }
  });
}

test("journaled root (qemu): a used compressed disk is refused at once with an image that cannot take a view", {
  timeout,
}, async (t) => {
  const skip = await skipReason("qemu");
  if (skip) return t.skip(skip);
  try {
    execFileSync("qemu-img", ["--version"], { stdio: "ignore" });
  } catch {
    return t.skip("qemu-img unavailable");
  }
  const assets = await ensureGuestAssets();
  const disk = await usedDisk(t, "qemu");
  const vm = await VM.create({
    startTimeoutMs: 60000,
    sandbox: {
      ...sandbox("qemu", compress(disk, "dirty.qcow2"), true),
      rootDiskFormat: "qcow2",
      imagePath: oldImage(t, assets),
    },
  });
  const started = Date.now();
  try {
    await assert.rejects(
      vm.exec("true").result,
      /needs its journal replayed.*e2fsck/s,
    );
    assert.ok(Date.now() - started < 20000, "not a start timeout");
  } finally {
    await vm.close().catch(() => {});
  }
});

test("journaled root (qemu): a clean compressed disk boots read-only with an image that cannot take a view", {
  timeout,
}, async (t) => {
  const skip = await skipReason("qemu", false);
  if (skip) return t.skip(skip);
  try {
    execFileSync("qemu-img", ["--version"], { stdio: "ignore" });
  } catch {
    return t.skip("qemu-img unavailable");
  }
  const assets = await ensureGuestAssets();
  const disk = await freshDisk(t);
  const compressed = compress(disk, "clean.qcow2");
  const vm = await VM.create({
    startTimeoutMs: 30000,
    sandbox: {
      ...sandbox("qemu", compressed, true),
      rootDiskFormat: "qcow2",
      imagePath: oldImage(t, assets),
    },
  });
  try {
    const out = await sh(
      vm,
      "cat /sys/block/vda/ro; touch /x 2>/dev/null && echo writable || echo read-only",
    );
    assert.equal(out.trim(), "1\nread-only");
  } finally {
    await vm.close();
  }
});
