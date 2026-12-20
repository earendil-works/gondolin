import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { MemoryProvider, type VirtualProvider } from "../src/vfs/node/index.ts";
import { createExecSession } from "../src/exec.ts";
import { VM, __test, type VMOptions } from "../src/vm/core.ts";
import { resolveEnvNumber } from "../src/utils/env.ts";
import type { RootfsMode } from "../src/build/config.ts";

function makeTempResolvedServerOptions() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-vm-test-"));
  const kernelPath = path.join(dir, "vmlinuz");
  const initrdPath = path.join(dir, "initrd");
  const rootfsPath = path.join(dir, "rootfs");
  fs.writeFileSync(kernelPath, "");
  fs.writeFileSync(initrdPath, "");
  fs.writeFileSync(rootfsPath, "");

  return {
    dir,
    resolved: {
      vmm: "qemu" as const,
      qemuPath: "qemu-system-aarch64",
      krunRunnerPath: "gondolin-krun-runner",
      kernelPath,
      initrdPath,
      rootfsPath,
      rootDiskPath: rootfsPath,
      rootDiskFormat: "raw" as const,
      rootDiskReadOnly: false,
      memory: "256M",
      cpus: 1,
      virtioSocketPath: path.join(dir, "virtio.sock"),
      virtioFsSocketPath: path.join(dir, "virtiofs.sock"),
      virtioSshSocketPath: path.join(dir, "virtio-ssh.sock"),
      virtioIngressSocketPath: path.join(dir, "virtio-ingress.sock"),
      netSocketPath: path.join(dir, "net.sock"),
      netMac: "02:00:00:00:00:01",
      netEnabled: false,
      debug: [],
      machineType: "virt",
      accel: "tcg",
      cpu: "max",
      console: "none" as const,
      autoRestart: false,
      append: "console=ttyAMA0",
      maxStdinBytes: 64 * 1024,
      maxHttpBodyBytes: 1024 * 1024,
      maxHttpResponseBodyBytes: 1024 * 1024,
      mitmCertDir: path.join(dir, "mitm"),
      vfsProvider: null,
    },
  };
}

function writeAssetManifest(dir: string, rootfsMode?: RootfsMode) {
  fs.writeFileSync(
    path.join(dir, "manifest.json"),
    JSON.stringify(
      {
        version: 1,
        config: {
          arch: "aarch64",
          distro: "alpine",
          alpine: { version: "3.23.0" },
        },
        runtimeDefaults: rootfsMode ? { rootfsMode } : undefined,
        buildTime: new Date().toISOString(),
        assets: {
          kernel: "vmlinuz",
          initramfs: "initrd",
          rootfs: "rootfs",
        },
        checksums: {
          kernel: "",
          initramfs: "",
          rootfs: "",
        },
      },
      null,
      2,
    ),
  );
}

/** The root disk the VM would send to the daemon (`configure.vm.root_disk`) */
async function rootDiskOf(vm: VM): Promise<Record<string, unknown>> {
  const { configure } = await vm.describeNativeConfigure();
  return (configure.vm as Record<string, any>).root_disk;
}

function makeVm(options: VMOptions = {}) {
  const { dir, resolved } = makeTempResolvedServerOptions();
  const vm = new VM(options, resolved as any);
  return {
    vm,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test("vm internals: parses rootfs size strings", () => {
  assert.equal(__test.parseDiskSizeToBytes("2G"), 2 * 1024 * 1024 * 1024);
  assert.equal(__test.parseDiskSizeToBytes("512MiB"), 512 * 1024 * 1024);
  assert.equal(__test.parseDiskSizeToBytes(4096), 4096);
  assert.throws(() => __test.parseDiskSizeToBytes("0"), /invalid disk size/);
  assert.throws(
    () => __test.parseDiskSizeToBytes("1GBps"),
    /invalid disk size suffix/,
  );
});

test("vm internals: VM.create validates rootfs size before asset resolution", async () => {
  await assert.rejects(
    () => VM.create({ rootfs: { size: "1GBps" } }),
    /invalid disk size suffix/,
  );
});

test("vm internals: getHostPid returns null before start", () => {
  const { vm, cleanup } = makeVm({
    autoStart: false,
    vfs: null,
    rootfs: { mode: "readonly" },
  });

  try {
    assert.equal(vm.getHostPid(), null);
  } finally {
    cleanup();
  }
});

test("vm internals: rootfs readonly mode sets readonly root disk", async () => {
  const { vm, cleanup } = makeVm({
    autoStart: false,
    vfs: null,
    rootfs: { mode: "readonly" },
  });

  try {
    const resolved = (vm as any).resolvedSandboxOptions;
    const rootDisk = await rootDiskOf(vm);
    assert.equal(rootDisk.path, resolved.rootfsPath);
    assert.equal(rootDisk.format, "raw");
    assert.equal(rootDisk.mode, "readonly");
    assert.equal(rootDisk.size, undefined);
  } finally {
    await vm.close();
    cleanup();
  }
});

test("vm internals: rootfs size rejects readonly mode", () => {
  const { dir, resolved } = makeTempResolvedServerOptions();
  try {
    assert.throws(
      () =>
        new VM(
          {
            autoStart: false,
            vfs: null,
            rootfs: { mode: "readonly", size: "2G" },
          },
          resolved as any,
        ),
      /rootfs\.size requires a writable root disk/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("vm internals: constructor cleans delete-on-close root disk after resize setup failure", () => {
  const { dir, resolved } = makeTempResolvedServerOptions();
  const rootDiskPath = path.join(dir, "root-disk.qcow2");
  fs.writeFileSync(rootDiskPath, "temporary root disk");

  try {
    assert.throws(
      () =>
        new VM(
          {
            autoStart: false,
            vfs: null,
            rootfs: { size: "64M" },
            sandbox: {
              rootDiskPath,
              rootDiskReadOnly: true,
              rootDiskDeleteOnClose: true,
            },
          },
          resolved as any,
        ),
      /rootfs\.size requires a writable root disk/,
    );
    assert.equal(fs.existsSync(rootDiskPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("vm internals: manifest runtimeDefaults.rootfsMode is used by default", async () => {
  const { dir, resolved } = makeTempResolvedServerOptions();
  writeAssetManifest(dir, "readonly");

  const vm = new VM({ autoStart: false, vfs: null }, resolved as any);

  try {
    assert.equal((await rootDiskOf(vm)).mode, "readonly");
  } finally {
    await vm.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("vm internals: rootfs option overrides manifest default", async () => {
  const { dir, resolved } = makeTempResolvedServerOptions();
  writeAssetManifest(dir, "readonly");

  const vm = new VM(
    {
      autoStart: false,
      vfs: null,
      rootfs: { mode: "memory" },
    },
    resolved as any,
  );

  try {
    const rootDisk = await rootDiskOf(vm);
    assert.equal(rootDisk.mode, "memory");
    assert.equal(rootDisk.read_only, false);
  } finally {
    await vm.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("vm internals: rootfs cow mode asks the daemon for an overlay", async () => {
  const { vm, cleanup } = makeVm({
    autoStart: false,
    vfs: null,
    rootfs: { mode: "cow" },
  });

  try {
    const resolved = (vm as any).resolvedSandboxOptions;
    const rootDisk = await rootDiskOf(vm);
    // the daemon creates the overlay on the rootfs when the VM starts
    assert.equal(rootDisk.path, resolved.rootfsPath);
    assert.equal(rootDisk.mode, "cow");
    assert.equal(rootDisk.read_only, false);
    assert.equal(rootDisk.snapshot, false);
  } finally {
    await vm.close();
    cleanup();
  }
});

for (const mode of ["cow", "memory"] as const) {
  test(`vm internals: rootfs size is applied by the daemon (${mode} mode)`, async () => {
    const { vm, cleanup } = makeVm({
      autoStart: false,
      vfs: null,
      rootfs: { mode, size: "64M" },
    });

    try {
      const rootDisk = await rootDiskOf(vm);
      assert.equal(rootDisk.mode, mode);
      assert.equal(rootDisk.size, 64 * 1024 * 1024);
      assert.equal((vm as any).rootfsGuestResizePending, true);
    } finally {
      await vm.close();
      cleanup();
    }
  });
}

test("vm internals: own root disks are sent as is, rootfs size grows them", async () => {
  const { dir, resolved } = makeTempResolvedServerOptions();
  const rootDiskPath = path.join(dir, "mine.qcow2");
  fs.writeFileSync(rootDiskPath, "");
  const vm = new VM(
    {
      autoStart: false,
      vfs: null,
      rootfs: { mode: "readonly", size: "64M" },
      sandbox: { rootDiskPath, rootDiskFormat: "qcow2" },
    },
    resolved as any,
  );
  try {
    const rootDisk = await rootDiskOf(vm);
    assert.equal(rootDisk.path, rootDiskPath);
    assert.equal(rootDisk.format, "qcow2");
    assert.equal(rootDisk.mode, undefined);
    assert.equal(rootDisk.size, 64 * 1024 * 1024);
  } finally {
    await vm.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("vm internals: checkpoints of disks that are not qcow2 overlays fail early", async () => {
  for (const [rootfs, message] of [
    [{ mode: "readonly" }, /root disk must be qcow2 \(got raw\)/],
    [{ mode: "memory" }, /ephemeral snapshot mode/],
  ] as const) {
    const { vm, cleanup } = makeVm({ autoStart: false, vfs: null, rootfs });
    try {
      await assert.rejects(() => vm.checkpoint("/tmp/never.qcow2"), message);
    } finally {
      await vm.close();
      cleanup();
    }
  }
});

test("vm internals: rootfs size refuses to mutate base image", () => {
  const { dir, resolved } = makeTempResolvedServerOptions();
  try {
    assert.throws(
      () =>
        new VM(
          {
            autoStart: false,
            vfs: null,
            rootfs: { size: "64M" },
            sandbox: { rootDiskFormat: "raw" },
          },
          resolved as any,
        ),
      /rootfs\.size refuses to resize the base rootfs image/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("vm internals: rootfs size refuses symlink to base image", () => {
  const { dir, resolved } = makeTempResolvedServerOptions();
  const rootDiskPath = path.join(dir, "rootfs-link");
  fs.symlinkSync(resolved.rootfsPath, rootDiskPath);

  try {
    assert.throws(
      () =>
        new VM(
          {
            autoStart: false,
            vfs: null,
            rootfs: { size: "64M" },
            sandbox: { rootDiskPath, rootDiskFormat: "raw" },
          },
          resolved as any,
        ),
      /rootfs\.size refuses to resize the base rootfs image/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("vm internals: start timeout rejects stalled guest readiness", async () => {
  const { vm, cleanup } = makeVm({
    autoStart: false,
    startTimeoutMs: 10,
    vfs: null,
  });

  // the timeout must win: no real daemon (the native engine spawns its
  // daemon in server.start(), which fails fast without the fake QEMU)
  (vm as any).server.start = async () => {};
  (vm as any).ensureVmmAvailable = () => {};
  (vm as any).ensureConnection = async () => {};
  (vm as any).ensureRunning = async () => {};
  (vm as any).ensureVfsReady = async () => new Promise<void>(() => {});
  (vm as any).ensureSessionIpc = async () => {};

  try {
    await assert.rejects(
      () => vm.start(),
      /vm startup timed out after 10ms while waiting for guest readiness/,
    );
  } finally {
    await vm.close();
    cleanup();
  }
});

test("vm internals: start timeout also applies when ensureRunning stalls", async () => {
  const { vm, cleanup } = makeVm({
    autoStart: false,
    startTimeoutMs: 10,
    vfs: null,
  });

  // the timeout must win: no real daemon (the native engine spawns its
  // daemon in server.start(), which fails fast without the fake QEMU)
  (vm as any).server.start = async () => {};
  (vm as any).ensureVmmAvailable = () => {};
  (vm as any).ensureConnection = async () => {};
  (vm as any).ensureRunning = async () => new Promise<void>(() => {});
  (vm as any).ensureVfsReady = async () => {};
  (vm as any).ensureSessionIpc = async () => {};

  try {
    await assert.rejects(
      () => vm.start(),
      /vm startup timed out after 10ms while waiting for guest readiness/,
    );
  } finally {
    await vm.close();
    cleanup();
  }
});

test("vm internals: timed out startup does not run late session setup", async () => {
  const { vm, cleanup } = makeVm({
    autoStart: false,
    startTimeoutMs: 10,
    vfs: null,
  });

  let ensureSessionIpcCalls = 0;

  // the timeout must win: no real daemon (the native engine spawns its
  // daemon in server.start(), which fails fast without the fake QEMU)
  (vm as any).server.start = async () => {};
  (vm as any).ensureVmmAvailable = () => {};
  (vm as any).ensureConnection = async () => {};
  (vm as any).ensureRunning = async () => {};
  (vm as any).ensureVfsReady = async () => {
    await delay(30);
  };
  (vm as any).ensureSessionIpc = async () => {
    ensureSessionIpcCalls += 1;
  };

  try {
    await assert.rejects(
      () => vm.start(),
      /vm startup timed out after 10ms while waiting for guest readiness/,
    );
    await delay(60);
    assert.equal(ensureSessionIpcCalls, 0);
  } finally {
    await vm.close();
    cleanup();
  }
});

test("vm internals: stale timeout cleanup does not close newer startup", async () => {
  const { vm, cleanup } = makeVm({
    autoStart: false,
    startTimeoutMs: 10,
    vfs: null,
  });

  let staleCloseCalls = 0;
  const originalCloseInternal = (vm as any).closeInternal.bind(vm);

  // keep the 10ms budget for the startup stages under test (the native
  // engine spawns its daemon in server.start())
  (vm as any).server.start = async () => {};
  (vm as any).ensureVmmAvailable = () => {};
  (vm as any).ensureConnection = async () => {};
  (vm as any).ensureRunning = async () => new Promise<void>(() => {});
  (vm as any).ensureVfsReady = async () => {};
  (vm as any).ensureSessionIpc = async () => {};
  (vm as any).closeInternal = async () => {
    staleCloseCalls += 1;
  };

  try {
    await assert.rejects(
      () => vm.start(),
      /vm startup timed out after 10ms while waiting for guest readiness/,
    );

    (vm as any).ensureRunning = async () => {};
    await vm.start();

    await delay(30);
    assert.equal(staleCloseCalls, 0);
  } finally {
    (vm as any).closeInternal = originalCloseInternal;
    await vm.close();
    cleanup();
  }
});

test("vm internals: startup timeout cleanup tears down without closing the vm", async () => {
  const { vm, cleanup } = makeVm({
    autoStart: false,
    startTimeoutMs: 10,
    vfs: null,
  });

  let closeInternalCalls = 0;
  const originalCloseInternal = (vm as any).closeInternal.bind(vm);

  // keep the 10 ms budget about the stubbed readiness wait (the native
  // engine spawns its daemon in server.start(), which is slow under load)
  (vm as any).server.start = async () => {};
  (vm as any).ensureVmmAvailable = () => {};
  (vm as any).ensureConnection = async () => {};
  (vm as any).ensureRunning = async () => new Promise<void>(() => {});
  (vm as any).ensureVfsReady = async () => {};
  (vm as any).ensureSessionIpc = async () => {};
  (vm as any).closeInternal = async () => {
    closeInternalCalls += 1;
  };

  try {
    await assert.rejects(
      () => vm.start(),
      /vm startup timed out after 10ms while waiting for guest readiness/,
    );
    await delay(30);
    assert.equal(closeInternalCalls, 1);

    // The timeout cleanup must leave the vm restartable.
    (vm as any).ensureRunning = async () => {};
    await vm.start();
  } finally {
    (vm as any).closeInternal = originalCloseInternal;
    await vm.close();
    cleanup();
  }
});

test("vm internals: closed vm cannot be restarted by start or exec", async () => {
  const { vm, cleanup } = makeVm({
    autoStart: false,
    vfs: null,
  });

  let serverStarts = 0;
  (vm as any).ensureVmmAvailable = () => {};
  (vm as any).ensureConnection = async () => {};
  (vm as any).ensureRunning = async () => {};
  (vm as any).ensureVfsReady = async () => {};
  (vm as any).ensureSessionIpc = async () => {};
  const server = (vm as any).server;
  const originalServerStart = server.start.bind(server);
  server.start = async () => {
    serverStarts += 1;
  };

  try {
    await vm.close();

    await assert.rejects(() => vm.start(), /vm is closed/);
    await assert.rejects(async () => {
      await vm.exec(["/bin/true"]);
    }, /vm is closed/);
    await assert.rejects(() => vm.enableIngress(), /vm is closed/);
    assert.equal(serverStarts, 0);
  } finally {
    server.start = originalServerStart;
    cleanup();
  }
});

test("vm internals: normalizeStartTimeoutMs sanitizes NaN and Infinity", () => {
  const normalizeStartTimeoutMs = (__test as any).normalizeStartTimeoutMs as (
    value: number | undefined,
    fallback?: number,
  ) => number;

  assert.equal(normalizeStartTimeoutMs(Number.NaN, 321), 321);
  assert.equal(normalizeStartTimeoutMs(Number.POSITIVE_INFINITY, 321), 321);
  assert.equal(normalizeStartTimeoutMs(Number.NEGATIVE_INFINITY, 321), 321);
  assert.equal(normalizeStartTimeoutMs(-1, 321), 0);
  assert.equal(normalizeStartTimeoutMs(12.8, 321), 12);
});

test("vm internals: withStartTimeout does not fast-timeout on non-finite values", async () => {
  const { vm, cleanup } = makeVm({
    autoStart: false,
    vfs: null,
  });

  try {
    (vm as any).startTimeoutMs = Number.NaN;
    const resultNaN = await (vm as any).withStartTimeout(
      async () => "ok",
      "unit-test",
    );
    assert.equal(resultNaN, "ok");

    (vm as any).startTimeoutMs = Number.POSITIVE_INFINITY;
    const resultInfinity = await (vm as any).withStartTimeout(
      async () => "ok",
      "unit-test",
    );
    assert.equal(resultInfinity, "ok");
  } finally {
    await vm.close();
    cleanup();
  }
});

test("vm internals: resolveEnvNumber falls back for invalid timeout env", () => {
  const prev = process.env.GONDOLIN_START_TIMEOUT_MS;
  try {
    process.env.GONDOLIN_START_TIMEOUT_MS = "not-a-number";
    assert.equal(resolveEnvNumber("GONDOLIN_START_TIMEOUT_MS", 1234), 1234);
  } finally {
    if (prev === undefined) {
      delete process.env.GONDOLIN_START_TIMEOUT_MS;
    } else {
      process.env.GONDOLIN_START_TIMEOUT_MS = prev;
    }
  }
});

test("vm internals: resolveFuseConfig normalizes fuseMount and binds", () => {
  const mounts: Record<string, VirtualProvider> = {
    "/": new MemoryProvider(),
    "/app": new MemoryProvider(),
    "/deep/nested": new MemoryProvider(),
  };

  const cfg = __test.resolveFuseConfig({ fuseMount: "/data" }, mounts);
  assert.equal(cfg.fuseMount, "/data");
  // bind mounts exclude "/"
  assert.deepEqual(cfg.fuseBinds.sort(), ["/app", "/deep/nested"].sort());
});

test("vm internals: resolveVmVfs supports null vfs and default MemoryProvider", () => {
  const disabled = __test.resolveVmVfs(null, undefined);
  assert.equal(disabled.provider, null);
  assert.deepEqual(disabled.mounts, {});

  const enabled = __test.resolveVmVfs(undefined, undefined);
  assert.ok(enabled.provider, "expected default vfs provider");
});

test("vm internals: resolveMitmMounts injects /etc/gondolin/mitm unless overridden", () => {
  const injected = __test.resolveMitmMounts(undefined, undefined, true);
  assert.ok(
    injected["/etc/gondolin/mitm"],
    "expected mitm mounts to include /etc/gondolin/mitm",
  );

  const customMitm = __test.resolveMitmMounts(
    { mounts: { "/etc/gondolin/mitm": new MemoryProvider() } },
    undefined,
    true,
  );
  assert.deepEqual(customMitm, {});

  const customEtc = __test.resolveMitmMounts(
    { mounts: { "/etc/gondolin": new MemoryProvider() } },
    undefined,
    true,
  );
  assert.deepEqual(customEtc, {});

  const disabledNet = __test.resolveMitmMounts(undefined, undefined, false);
  assert.deepEqual(disabledNet, {});

  const disabledVfs = __test.resolveMitmMounts(null, undefined, true);
  assert.deepEqual(disabledVfs, {});
});

test("vm internals: createMitmCaProvider creates readonly ca.crt", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-mitmca-test-"));
  try {
    const provider = __test.createMitmCaProvider(dir) as any;
    assert.equal(provider.readonly, true);

    const handle = provider.openSync("/ca.crt", "r");
    try {
      const pem = handle.readFileSync({ encoding: "utf8" });
      assert.ok(typeof pem === "string");
      assert.match(pem, /BEGIN CERTIFICATE/);
      assert.ok(pem.endsWith("\n"), "expected trailing newline");
    } finally {
      handle.closeSync();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("vm internals: mergeEnvInputs and buildShellEnv normalize TERM", () => {
  const prevTerm = process.env.TERM;
  try {
    process.env.TERM = "xterm-ghostty";

    const merged = __test.mergeEnvInputs({ A: "1" }, ["B=2", "A=3"]);
    assert.deepEqual(new Set(merged), new Set(["A=3", "B=2"]));

    const shellEnv = __test.buildShellEnv(undefined, undefined);
    assert.deepEqual(shellEnv, ["TERM=xterm-256color"]);

    const shellEnv2 = __test.buildShellEnv(["TERM=screen"], ["X=1"]);
    assert.ok(shellEnv2);
    assert.ok(shellEnv2.includes("TERM=screen"));
    assert.ok(shellEnv2.includes("X=1"));
  } finally {
    process.env.TERM = prevTerm;
  }
});

test("vm internals: file helpers short-circuit VFS mounts", async () => {
  const provider = new MemoryProvider();
  const { vm, cleanup } = makeVm({
    autoStart: false,
    vfs: {
      mounts: {
        "/workspace": provider,
      },
    },
  });

  try {
    (vm as any).startImplicitly = async () => {
      throw new Error("start should not be called for VFS shortcut");
    };

    await vm.fs.writeFile("/workspace/hello.txt", "hello world");

    const text = await vm.fs.readFile("/workspace/hello.txt", {
      encoding: "utf-8",
    });
    assert.equal(text, "hello world");

    const stream = await vm.fs.readFileStream("/workspace/hello.txt");
    assert.equal(stream.readableObjectMode, false);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    assert.equal(Buffer.concat(chunks).toString("utf-8"), "hello world");

    await vm.fs.writeFile("/data/workspace/from-fuse.txt", "fuse-path");
    const fromFuse = await vm.fs.readFile("/workspace/from-fuse.txt", {
      encoding: "utf-8",
    });
    assert.equal(fromFuse, "fuse-path");

    await vm.fs.access("/workspace/from-fuse.txt");
    const fileStats = await vm.fs.stat("/workspace/from-fuse.txt");
    assert.equal(fileStats.isFile(), true);

    await vm.fs.mkdir("/workspace/nested/dir", { recursive: true });
    await vm.fs.access("/workspace/nested/dir");

    await vm.fs.rename(
      "/workspace/from-fuse.txt",
      "/workspace/from-fuse-renamed.txt",
    );
    const renamed = await vm.fs.readFile("/workspace/from-fuse-renamed.txt", {
      encoding: "utf-8",
    });
    assert.equal(renamed, "fuse-path");

    const workspaceEntries = await vm.fs.listDir("/workspace");
    assert.ok(workspaceEntries.includes("from-fuse-renamed.txt"));
    assert.ok(!workspaceEntries.includes("from-fuse.txt"));
    assert.ok(workspaceEntries.includes("nested"));

    await vm.fs.deleteFile("/workspace/hello.txt");
    await assert.rejects(
      () => provider.stat("/hello.txt"),
      (err: unknown) => {
        const e = err as NodeJS.ErrnoException;
        return (
          e.code === "ENOENT" ||
          e.code === "ERRNO_2" ||
          e.errno === 2 ||
          e.errno === -2
        );
      },
    );

    await provider.mkdir("/dir");
    await assert.rejects(
      () => vm.fs.deleteFile("/workspace/dir"),
      /failed to delete guest file/,
    );
    await vm.fs.deleteFile("/workspace/dir", { recursive: true });
  } finally {
    cleanup();
  }
});

test("vm internals: file helpers still use VM path for non-VFS files", async () => {
  const provider = new MemoryProvider();
  const { vm, cleanup } = makeVm({
    autoStart: false,
    vfs: {
      mounts: {
        "/workspace": provider,
      },
    },
  });

  try {
    (vm as any).startImplicitly = async () => {
      throw new Error("start called");
    };

    await assert.rejects(() => vm.fs.readFile("/tmp/not-vfs"), /start called/);
    await assert.rejects(() => vm.fs.access("/tmp/not-vfs"), /start called/);
    await assert.rejects(
      () => vm.fs.mkdir("/tmp/not-vfs", { recursive: true }),
      /start called/,
    );
    await assert.rejects(() => vm.fs.listDir("/tmp/not-vfs"), /start called/);
    await assert.rejects(() => vm.fs.stat("/tmp/not-vfs"), /start called/);
    await assert.rejects(
      () => vm.fs.rename("/tmp/a", "/tmp/b"),
      /start called/,
    );
  } finally {
    cleanup();
  }
});

test("vm internals: pending stdin and pty resize flush after markSessionReady", async () => {
  const { vm, cleanup } = makeVm({ vfs: null });
  try {
    const sent: any[] = [];
    (vm as any).connection = {
      send: (msg: any) => sent.push(msg),
      close: () => {},
    };

    const session = createExecSession(1, {
      stdinEnabled: true,
      stdout: { mode: "buffer" },
      stderr: { mode: "buffer" },
    });
    (vm as any).sessions.set(1, session);

    // Queue stdin + resize before the request is marked ready.
    (vm as any).sendPtyResize(1, 24.9, 80.2);
    (vm as any).sendStdinData(1, "hi");
    (vm as any).sendStdinEof(1);

    assert.equal(sent.length, 0);

    (vm as any).markSessionReady(session);

    assert.deepEqual(
      sent.map((m) => m.type),
      ["pty_resize", "stdin", "stdin"],
    );
    assert.deepEqual(sent[0], {
      type: "pty_resize",
      id: 1,
      rows: 24,
      cols: 80,
    });
    assert.deepEqual(sent[1], {
      type: "stdin",
      id: 1,
      data: Buffer.from("hi"),
    });
    assert.deepEqual(sent[2], { type: "stdin", id: 1, eof: true });
  } finally {
    cleanup();
  }
});

test("vm internals: exec signals wait for the request and abort sends killSignal", async () => {
  const { vm, cleanup } = makeVm({ vfs: null });
  try {
    const sent: any[] = [];
    (vm as any).connection = {
      send: (msg: any) => sent.push(msg),
      close: () => {},
    };
    // keep the exec from starting: it waits for the VM
    (vm as any).startImplicitly = () => new Promise(() => {});

    const proc = vm.exec(["sleep", "10"]);
    assert.equal(proc.kill("SIGINT"), true);
    assert.equal(sent.length, 0);
    const session = (vm as any).sessions.get(proc.id);
    (vm as any).markSessionReady(session);
    assert.deepEqual(sent, [{ type: "exec_signal", id: proc.id, signal: 2 }]);

    // abort after the request: SIGKILL by default, then reject
    sent.length = 0;
    const ac = new AbortController();
    const aborted = vm.exec(["sleep", "10"], { signal: ac.signal });
    (vm as any).markSessionReady((vm as any).sessions.get(aborted.id));
    ac.abort();
    await assert.rejects(aborted.result, /exec aborted/);
    // the signal, then its output window handed back (drained until it ends)
    assert.deepEqual(sent, [
      { type: "exec_signal", id: aborted.id, signal: 9 },
      { type: "exec_window", id: aborted.id, stdout: 262144, stderr: 262144 },
    ]);
    assert.equal(aborted.kill(), false);

    // killSignal; numbers are passed through, names are Linux numbers
    sent.length = 0;
    const ac2 = new AbortController();
    const term = vm.exec(["sleep", "10"], {
      signal: ac2.signal,
      killSignal: "SIGUSR1",
    });
    (vm as any).markSessionReady((vm as any).sessions.get(term.id));
    ac2.abort();
    await assert.rejects(term.result, /exec aborted/);
    assert.deepEqual(sent[0], { type: "exec_signal", id: term.id, signal: 10 });
    assert.throws(
      () => vm.exec("true", { killSignal: "SIGNOPE" as any }),
      /unknown signal/,
    );
  } finally {
    cleanup();
  }
});

test("vm internals: an exec aborted before it started is never sent", async () => {
  const { vm, cleanup } = makeVm({ vfs: null });
  try {
    const sent: any[] = [];
    (vm as any).connection = {
      send: (msg: any) => sent.push(msg),
      close: () => {},
    };
    let release!: () => void;
    (vm as any).startImplicitly = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const ac = new AbortController();
    const proc = vm.exec(["sleep", "10"], { signal: ac.signal });
    ac.abort();
    await assert.rejects(proc.result, /exec aborted/);
    release();
    await delay(10);
    assert.deepEqual(sent, []);

    await assert.rejects(
      vm.exec(["sleep", "10"], { signal: AbortSignal.abort() }).result,
      /exec aborted/,
    );
  } finally {
    cleanup();
  }
});

test("vm internals: ensureRunning sends boot and resolves once running", async () => {
  const { vm, cleanup } = makeVm({ autoStart: true, vfs: null });

  try {
    const sent: any[] = [];
    const fakeConn = {
      send: (msg: any) => sent.push(msg),
      close: () => {},
    };

    let onMessage: ((data: any, isBinary: boolean) => void) | null = null;
    let onDisconnect: (() => void) | null = null;

    const fakeServer = {
      start: async () => {},
      connect: (m: any, d: any) => {
        onMessage = m;
        onDisconnect = d;
        return fakeConn;
      },
    };

    (vm as any).server = fakeServer;
    await (vm as any).ensureConnection();

    const runningPromise = (vm as any).ensureRunning();

    // First status resolves initial waitForStatus().
    onMessage!(JSON.stringify({ type: "status", state: "stopped" }), false);

    // allow ensureRunning() continuation to run
    await new Promise<void>((resolve) => setImmediate(resolve));

    // ensureBoot() should have sent boot.
    assert.ok(sent.some((m) => m.type === "boot"));

    // Second status resolves post-boot waitForStatus().
    onMessage!(JSON.stringify({ type: "status", state: "running" }), false);

    await runningPromise;

    // Boot should be sent exactly once.
    assert.equal(sent.filter((m) => m.type === "boot").length, 1);
    assert.ok(onDisconnect);
  } finally {
    cleanup();
  }
});

test("vm internals: a VM with autoRestart that stopped after its boot is booted again", async () => {
  const { vm, cleanup } = makeVm({
    autoStart: true,
    sandbox: { autoRestart: true },
    vfs: null,
  });
  try {
    const sent: any[] = [];
    let onMessage: ((data: any, isBinary: boolean) => void) | null = null;
    let closed = 0;
    (vm as any).server = {
      start: async () => {},
      connect: (m: any) => {
        onMessage = m;
        return {
          send: (msg: any) => sent.push(msg),
          close: () => {
            closed += 1;
          },
        };
      },
    };
    await (vm as any).ensureConnection();
    const status = (state: string) =>
      onMessage!(JSON.stringify({ type: "status", state }), false);
    const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
    const boots = () => sent.filter((m) => m.type === "boot").length;

    // first boot
    let running = (vm as any).ensureRunning();
    status("stopped");
    await tick();
    status("running");
    await running;
    assert.equal(boots(), 1);

    // the VM exits and its restart fails: the daemon reports the failure
    status("stopped");
    running = (vm as any).ensureRunning();
    await tick();
    assert.equal(boots(), 2, "a stopped autoRestart VM is booted again");
    status("starting");
    status("stopped");
    onMessage!(
      JSON.stringify({
        type: "error",
        code: "sandbox_start_failed",
        message: "cannot start the sandbox: spawn /gone: No such file",
      }),
      false,
    );
    await assert.rejects(
      running,
      /sandbox_start_failed: cannot start the sandbox/,
    );
    // the failed start's client is retired (the daemon may close it), so
    // the next start opens a new one
    assert.equal(closed, 1);
    assert.equal((vm as any).connection, null);
    await (vm as any).ensureConnection();

    // once the cause is gone, the next use starts it (the new client
    // hears the state first)
    running = (vm as any).ensureRunning();
    status("stopped");
    await tick();
    assert.equal(boots(), 3);
    status("running");
    await running;
  } finally {
    cleanup();
  }
});

test("vm internals: a stopped VM without autoRestart fails implicit exec but can be started explicitly", async () => {
  const { vm, cleanup } = makeVm({ autoStart: true, vfs: null });
  try {
    const sent: any[] = [];
    let onMessage: ((data: any, isBinary: boolean) => void) | null = null;
    (vm as any).server = {
      start: async () => {},
      connect: (m: any) => {
        onMessage = m;
        return { send: (msg: any) => sent.push(msg), close: () => {} };
      },
    };
    await (vm as any).ensureConnection();
    const status = (state: string) =>
      onMessage!(JSON.stringify({ type: "status", state }), false);
    const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
    const boots = () => sent.filter((m) => m.type === "boot").length;

    // first boot
    let running = (vm as any).ensureRunning();
    status("stopped");
    await tick();
    status("running");
    await running;
    assert.equal(boots(), 1);

    // guest stops (e.g. crash or poweroff): implicit exec fails immediately
    status("stopped");
    await assert.rejects(
      (vm as any).ensureRunning(false),
      /sandbox is stopped/,
    );
    assert.equal(boots(), 1, "does not silently reboot");

    // explicit vm.start() boots it again
    running = (vm as any).ensureRunning(true);
    await tick();
    assert.equal(boots(), 2);
    status("running");
    await running;
  } finally {
    cleanup();
  }
});

test("vm internals: a failed explicit restart does not let an implicit exec reboot a VM without autoRestart", async () => {
  const { vm, cleanup } = makeVm({ autoStart: true, vfs: null });
  try {
    const sent: any[] = [];
    let onMessage: ((data: any, isBinary: boolean) => void) | null = null;
    (vm as any).server = {
      start: async () => {},
      connect: (m: any) => {
        onMessage = m;
        return { send: (msg: any) => sent.push(msg), close: () => {} };
      },
    };
    await (vm as any).ensureConnection();
    const status = (state: string) =>
      onMessage!(JSON.stringify({ type: "status", state }), false);
    const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
    const boots = () => sent.filter((m) => m.type === "boot").length;

    let running = (vm as any).ensureRunning();
    status("stopped");
    await tick();
    status("running");
    await running;
    status("stopped");
    // vm.start() fails: the daemon reports it, the SDK retires the client
    running = (vm as any).ensureRunning(true);
    await tick();
    assert.equal(boots(), 2);
    status("starting");
    status("stopped");
    onMessage!(
      JSON.stringify({
        type: "error",
        code: "sandbox_start_failed",
        message: "cannot start the sandbox: spawn /gone: No such file",
      }),
      false,
    );
    await assert.rejects(running, /sandbox_start_failed/);
    // a new client: an implicit exec still finds a stopped VM, not a reboot
    await (vm as any).ensureConnection();
    const implicit = (vm as any).ensureRunning(false);
    status("stopped");
    await assert.rejects(implicit, /sandbox is stopped/);
    assert.equal(boots(), 2, "does not silently reboot");
  } finally {
    cleanup();
  }
});

test("vm internals: a VM whose first start failed is started again by an implicit exec", async () => {
  const { vm, cleanup } = makeVm({ autoStart: true, vfs: null });
  try {
    const sent: any[] = [];
    let onMessage: ((data: any, isBinary: boolean) => void) | null = null;
    (vm as any).server = {
      start: async () => {},
      connect: (m: any) => {
        onMessage = m;
        return { send: (msg: any) => sent.push(msg), close: () => {} };
      },
    };
    await (vm as any).ensureConnection();
    const status = (state: string) =>
      onMessage!(JSON.stringify({ type: "status", state }), false);
    const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
    const boots = () => sent.filter((m) => m.type === "boot").length;

    // the first start fails before the VM ever ran
    const first = (vm as any).ensureRunning();
    status("stopped");
    await tick();
    assert.equal(boots(), 1);
    status("starting");
    status("stopped");
    onMessage!(
      JSON.stringify({
        type: "error",
        code: "sandbox_start_failed",
        message: "cannot start the sandbox: the runner's probe failed",
      }),
      false,
    );
    await assert.rejects(first, /sandbox_start_failed/);
    // a new client: an implicit exec tries again (it never ran)
    await (vm as any).ensureConnection();
    const again = (vm as any).ensureRunning(false);
    status("stopped");
    await tick();
    assert.equal(boots(), 2, "boots again");
    status("running");
    await again;
  } finally {
    cleanup();
  }
});

test("vm internals: stdin the server refuses fails the exec and kills the command", async () => {
  const { vm, cleanup } = makeVm({ autoStart: true, vfs: null });
  try {
    const sent: any[] = [];
    let onMessage: ((data: any, isBinary: boolean) => void) | null = null;
    (vm as any).server = {
      start: async () => {},
      connect: (m: any) => {
        onMessage = m;
        return { send: (msg: any) => sent.push(msg), close: () => {} };
      },
    };
    await (vm as any).ensureConnection();
    (vm as any).ensureVmmAvailable = () => {};
    (vm as any).ensureRunning = async () => {};
    (vm as any).ensureVfsReady = async () => {};
    (vm as any).ensureSessionIpc = async () => {};
    const proc = vm.exec(["wc", "-c"], { stdin: true });
    await new Promise((r) => setTimeout(r, 10));
    const exec = sent.find((m) => m.type === "exec");
    assert.ok(exec, JSON.stringify(sent));
    proc.write("hello");
    const failed = proc.result.then(
      () => "resolved",
      (e: Error) => e.message,
    );
    onMessage!(
      JSON.stringify({
        type: "error",
        id: exec.id,
        code: "payload_too_large",
        message: "queued stdin exceeds limit",
        final: false,
      }),
      false,
    );
    assert.match(await failed, /stdin was refused: payload_too_large/);
    assert.ok(
      sent.some(
        (m) => m.type === "exec_signal" && m.id === exec.id && m.signal === 9,
      ),
      JSON.stringify(sent),
    );
    // other refusals leave the command running
    const other = vm.exec(["sleep", "1"]);
    await new Promise((r) => setTimeout(r, 10));
    const second = sent.filter((m) => m.type === "exec").at(-1);
    onMessage!(
      JSON.stringify({
        type: "error",
        id: second.id,
        code: "invalid_request",
        message: "invalid pty size",
        final: false,
      }),
      false,
    );
    onMessage!(
      JSON.stringify({ type: "exec_response", id: second.id, exit_code: 0 }),
      false,
    );
    assert.equal((await other).exitCode, 0);
  } finally {
    cleanup();
  }
});

test("vm internals: an exec ended here is drained until it ends there", async () => {
  const { vm, cleanup } = makeVm({ autoStart: true, vfs: null });
  try {
    const sent: any[] = [];
    let onMessage: ((data: any, isBinary: boolean) => void) | null = null;
    (vm as any).server = {
      start: async () => {},
      connect: (m: any) => {
        onMessage = m;
        return { send: (msg: any) => sent.push(msg), close: () => {} };
      },
    };
    await (vm as any).ensureConnection();
    (vm as any).ensureVmmAvailable = () => {};
    (vm as any).ensureRunning = async () => {};
    (vm as any).ensureVfsReady = async () => {};
    (vm as any).ensureSessionIpc = async () => {};
    const output = (id: number, bytes: number) => {
      const frame = Buffer.alloc(5 + bytes);
      frame.writeUInt8(1, 0);
      frame.writeUInt32BE(id, 1);
      onMessage!(frame, true);
    };
    const windows = (id: number) =>
      sent.filter((m) => m.type === "exec_window" && m.id === id);

    // aborted with its output window full: the window is handed back and
    // every later output byte too, its stdin ends, until its response
    const ac = new AbortController();
    const proc = vm.exec(["cat"], { stdin: true, signal: ac.signal });
    const aborted = proc.result.catch((e: Error) => e.message);
    await new Promise((r) => setTimeout(r, 10));
    const first = sent.filter((m) => m.type === "exec").at(-1);
    proc.write(Buffer.alloc(4096));
    ac.abort();
    assert.equal(String(await aborted), "exec aborted");
    assert.ok(windows(first.id).length >= 1, JSON.stringify(sent));
    assert.ok(
      sent.some((m) => m.type === "stdin" && m.id === first.id && m.eof),
    );
    const before = windows(first.id).length;
    output(first.id, 1000);
    assert.equal(windows(first.id).length, before + 1);
    assert.equal(windows(first.id).at(-1).stdout, 1000);
    assert.ok((vm as any).stdinInFlightTotal > 0, "its stdin stays charged");
    onMessage!(
      JSON.stringify({ type: "exec_response", id: first.id, exit_code: 137 }),
      false,
    );
    assert.equal((vm as any).stdinInFlightTotal, 0);
    output(first.id, 1000);
    assert.equal(windows(first.id).length, before + 1, "no longer drained");

    // stdin refused under output pressure: drained too, released at its end
    const second = vm.exec(["yes"], { stdin: true });
    const refused = second.result.catch((e: Error) => e.message);
    await new Promise((r) => setTimeout(r, 10));
    const exec = sent.filter((m) => m.type === "exec").at(-1);
    second.write(Buffer.alloc(4096));
    onMessage!(
      JSON.stringify({
        type: "error",
        id: exec.id,
        code: "payload_too_large",
        message: "total queued stdin exceeds limit",
        final: false,
      }),
      false,
    );
    assert.match(String(await refused), /stdin was refused/);
    output(exec.id, 8192);
    assert.equal(windows(exec.id).at(-1).stdout, 8192);
    onMessage!(
      JSON.stringify({ type: "exec_response", id: exec.id, exit_code: 137 }),
      false,
    );
    assert.equal((vm as any).stdinInFlightTotal, 0);
    assert.equal((vm as any).drainingExecs.size, 0);
  } finally {
    cleanup();
  }
});

test("vm internals: ensureRunning throws when stopped and autoStart disabled", async () => {
  const { vm, cleanup } = makeVm({ autoStart: false, vfs: null });
  try {
    const sent: any[] = [];
    const fakeConn = {
      send: (msg: any) => sent.push(msg),
      close: () => {},
    };

    let onMessage: ((data: any, isBinary: boolean) => void) | null = null;

    const fakeServer = {
      start: async () => {},
      connect: (m: any) => {
        onMessage = m;
        return fakeConn;
      },
    };

    (vm as any).server = fakeServer;
    await (vm as any).ensureConnection();

    const p = (vm as any).ensureRunning();
    onMessage!(JSON.stringify({ type: "status", state: "stopped" }), false);

    await assert.rejects(p, /sandbox is stopped/);
    assert.equal(sent.filter((m) => m.type === "boot").length, 0);
  } finally {
    cleanup();
  }
});

test("vm internals: handleDisconnect rejects pending state waiters and sessions", async () => {
  const { vm, cleanup } = makeVm({ vfs: null });
  try {
    const waiter = (vm as any).waitForState("running");

    const session1 = createExecSession(1, {
      stdinEnabled: false,
      stdout: { mode: "buffer" },
      stderr: { mode: "buffer" },
    });
    const session2 = createExecSession(2, {
      stdinEnabled: false,
      stdout: { mode: "buffer" },
      stderr: { mode: "buffer" },
    });
    (vm as any).sessions.set(1, session1);
    (vm as any).sessions.set(2, session2);

    (vm as any).handleDisconnect(new Error("bye"));

    await assert.rejects(waiter, /bye/);
    await assert.rejects(session1.resultPromise, /bye/);
    await assert.rejects(session2.resultPromise, /bye/);
  } finally {
    cleanup();
  }
});
