import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import assert from "node:assert/strict";
import test from "node:test";

import {
  __test as ociTest,
  buildOciCreateArgs,
  exportOciRootfs,
} from "../src/alpine/oci.ts";
import {
  assertSafeWritePath,
  ensureRootfsShell,
  hardenExtractedRootfs,
} from "../src/alpine/rootfs.ts";
import { syncKernelModules } from "../src/alpine/kernel-modules.ts";

interface TarFixtureEntry {
  /** tar entry path */
  name: string;
  /** tar entry type flag */
  type: "0" | "2" | "5";
  /** permission bits (default: 0755 for directories, else 0644) */
  mode?: number;
  /** symlink target */
  linkName?: string;
  /** tar entry owner uid */
  uid: number;
  /** tar entry owner gid */
  gid: number;
  /** file payload */
  content?: string;
}

function createTarArchive(entries: TarFixtureEntry[]): Buffer {
  const blocks: Buffer[] = [];

  for (const entry of entries) {
    const payload = Buffer.from(entry.content ?? "", "utf8");
    const size = entry.type === "0" ? payload.length : 0;
    const header = Buffer.alloc(512, 0);

    writeTarString(header, 0, 100, entry.name);
    writeTarOctal(
      header,
      100,
      8,
      entry.mode ?? (entry.type === "5" ? 0o755 : 0o644),
    );
    writeTarOctal(header, 108, 8, entry.uid);
    writeTarOctal(header, 116, 8, entry.gid);
    writeTarOctal(header, 124, 12, size);
    writeTarOctal(header, 136, 12, 0);
    header[156] = entry.type.charCodeAt(0);
    writeTarString(header, 157, 100, entry.linkName ?? "");
    writeTarString(header, 257, 6, "ustar");
    writeTarString(header, 263, 2, "00");

    for (let idx = 148; idx < 156; idx += 1) {
      header[idx] = 0x20;
    }
    let checksum = 0;
    for (const byte of header) {
      checksum += byte;
    }
    const checksumField = `${checksum.toString(8).padStart(6, "0")}\0 `;
    writeTarString(header, 148, 8, checksumField);

    blocks.push(header);
    if (size > 0) {
      blocks.push(payload);
      const pad = (512 - (size % 512)) % 512;
      if (pad > 0) {
        blocks.push(Buffer.alloc(pad, 0));
      }
    }
  }

  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

function writeTarString(
  header: Buffer,
  offset: number,
  length: number,
  value: string,
): void {
  const encoded = Buffer.from(value, "utf8");
  encoded.copy(header, offset, 0, Math.min(encoded.length, length));
}

function writeTarOctal(
  header: Buffer,
  offset: number,
  length: number,
  value: number,
): void {
  const encoded = `${value.toString(8).padStart(length - 1, "0")}\0`;
  writeTarString(header, offset, length, encoded);
}

function writeCreateFailRuntime(binDir: string): void {
  const runtimePath = path.join(binDir, "docker");
  fs.writeFileSync(
    runtimePath,
    `#!/bin/sh
set -eu

cmd="\${1:-}"
if [ "$cmd" = "--version" ]; then
  printf "Docker fake 1.0\\n"
  exit 0
fi

if [ "$cmd" = "create" ]; then
  printf "daemon unavailable\\n" >&2
  exit 125
fi

exit 0
`,
    { mode: 0o755 },
  );
}

function writeLargePullRuntime(binDir: string): void {
  const runtimePath = path.join(binDir, "docker");
  fs.writeFileSync(
    runtimePath,
    `#!/bin/sh
set -eu

cmd="\${1:-}"
if [ "$cmd" = "--version" ]; then
  printf "Docker fake 1.0\\n"
  exit 0
fi

if [ "$cmd" = "pull" ]; then
  # Emit >1MB to stderr to verify maxBuffer handling
  i=0
  while [ "$i" -lt 20000 ]; do
    printf "layer output line %05d: abcdefghijklmnopqrstuvwxyz0123456789\\n" "$i" >&2
    i=$((i + 1))
  done
  exit 0
fi

if [ "$cmd" = "create" ]; then
  printf "cid-large-pull\\n"
  exit 0
fi

if [ "$cmd" = "export" ]; then
  shift
  out=""
  while [ "$#" -gt 0 ]; do
    if [ "$1" = "-o" ]; then
      shift
      out="\${1:-}"
      break
    fi
    shift || true
  done

  tmpdir="$(mktemp -d)"
  mkdir -p "$tmpdir/bin"
  printf "#!/bin/sh\\n" > "$tmpdir/bin/sh"
  chmod +x "$tmpdir/bin/sh"
  tar -cf "$out" -C "$tmpdir" .
  rm -rf "$tmpdir"
  exit 0
fi

if [ "$cmd" = "image" ]; then
  sub="\${2:-}"
  if [ "$sub" = "inspect" ]; then
    if [ -n "\${FAKE_REPO_DIGEST:-}" ]; then
      printf "[\\"%s\\"]\\n" "$FAKE_REPO_DIGEST"
    else
      printf "[]\\n"
    fi
    exit 0
  fi
fi

if [ "$cmd" = "rm" ]; then
  exit 0
fi

exit 0
`,
    { mode: 0o755 },
  );
}

test("oci rootfs: buildOciCreateArgs includes dummy command", () => {
  const args = buildOciCreateArgs(
    "docker.io/library/debian:bookworm-slim",
    "linux/amd64",
    "never",
  ) as string[];

  assert.deepEqual(args, [
    "create",
    "--platform",
    "linux/amd64",
    "--pull=never",
    "docker.io/library/debian:bookworm-slim",
    "true",
  ]);
});

test("oci rootfs: tar ownership parser preserves uid/gid/mode metadata", () => {
  const tmp = fs.mkdtempSync(
    path.join(os.tmpdir(), "gondolin-oci-tar-owners-"),
  );
  const tarPath = path.join(tmp, "rootfs.tar");

  try {
    const archive = createTarArchive([
      {
        name: "etc/",
        type: "5",
        uid: 0,
        gid: 0,
      },
      {
        name: "home/myuser/",
        type: "5",
        uid: 1001,
        gid: 1001,
      },
      {
        name: "home/myuser/.profile",
        type: "0",
        uid: 1001,
        gid: 1001,
        content: "export PATH=/usr/bin\n",
      },
      {
        name: "home/bad\npath",
        type: "0",
        uid: 1337,
        gid: 1337,
        content: "ignored\n",
      },
    ]);

    fs.writeFileSync(tarPath, archive);

    const ownership = ociTest.readTarMetadataEntries(tarPath);
    ownership.sort((a, b) => a.path.localeCompare(b.path));

    assert.deepEqual(ownership, [
      { path: "etc", uid: 0, gid: 0, mode: 0o755 },
      { path: "home/myuser", uid: 1001, gid: 1001, mode: 0o755 },
      { path: "home/myuser/.profile", uid: 1001, gid: 1001, mode: 0o644 },
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// https://github.com/earendil-works/gondolin/issues/164
test("oci rootfs: extraction keeps archived modes under a strict umask", (t) => {
  // World-writable parent with a foreign group on macOS, where setgid needs care
  const tmp = fs.mkdtempSync("/tmp/gondolin-oci-modes-");
  const binDir = path.join(tmp, "bin");
  const rootfsDir = path.join(tmp, "rootfs");
  const outside = path.join(tmp, "outside");
  const oldPath = process.env.PATH;
  const oldUmask = process.umask(0o077);
  t.after(() => {
    process.umask(oldUmask);
    process.env.PATH = oldPath;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const modes: Record<string, number> = {
    usr: 0o755,
    "usr/su": 0o4755,
    "usr/wall": 0o2755,
    "usr/secret": 0o640,
    tmp: 0o1777,
  };
  const owner = { uid: 0, gid: 0 };
  const archive = createTarArchive([
    { name: "usr/", type: "5", mode: modes.usr, ...owner },
    { name: "usr/su", type: "0", mode: modes["usr/su"], ...owner },
    { name: "usr/wall", type: "0", mode: modes["usr/wall"], ...owner },
    { name: "usr/secret", type: "0", mode: modes["usr/secret"], ...owner },
    { name: "tmp/", type: "5", mode: modes.tmp, ...owner },
    // A symlink's own mode must not reach the host file it points to
    { name: "link", type: "2", mode: 0o777, linkName: outside, ...owner },
  ]);

  fs.mkdirSync(binDir);
  fs.mkdirSync(rootfsDir);
  fs.writeFileSync(outside, "host file\n", { mode: 0o600 });
  fs.writeFileSync(path.join(tmp, "image.tar"), archive);
  fs.writeFileSync(
    path.join(binDir, "docker"),
    `#!/bin/sh
case "$1" in
  create) echo container-id ;;
  image) echo '["alpine@sha256:${"4".repeat(64)}"]' ;;
  export) cp "${tmp}/image.tar" "$4" ;;
esac
`,
    { mode: 0o755 },
  );
  process.env.PATH = `${binDir}:${oldPath ?? ""}`;

  exportOciRootfs({
    arch: "x86_64",
    image: "alpine",
    runtime: "docker",
    pullPolicy: "never",
    workDir: tmp,
    targetDir: rootfsDir,
    log: () => {},
  });

  const modeOf = (file: string) => fs.statSync(file).mode & 0o7777;
  const extracted = Object.fromEntries(
    Object.keys(modes).map((name) => [
      name,
      modeOf(path.join(rootfsDir, name)),
    ]),
  );
  assert.deepEqual(extracted, modes);
  assert.equal(modeOf(outside), 0o600);
});

test("oci rootfs: pullPolicy always tolerates large pull output", () => {
  const tmp = fs.mkdtempSync(
    path.join(os.tmpdir(), "gondolin-oci-large-pull-"),
  );
  const binDir = path.join(tmp, "bin");
  const rootfsDir = path.join(tmp, "rootfs");

  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(rootfsDir, { recursive: true });
  writeLargePullRuntime(binDir);

  const oldPath = process.env.PATH;
  const oldRepoDigest = process.env.FAKE_REPO_DIGEST;

  try {
    process.env.PATH = `${binDir}:${oldPath ?? ""}`;
    process.env.FAKE_REPO_DIGEST =
      "docker.io/library/debian@sha256:4444444444444444444444444444444444444444444444444444444444444444";

    exportOciRootfs({
      arch: "x86_64",
      image: "docker.io/library/debian:bookworm-slim",
      runtime: "docker",
      platform: "linux/amd64",
      pullPolicy: "always",
      workDir: tmp,
      targetDir: rootfsDir,
      log: () => {},
    });

    assert.equal(fs.existsSync(path.join(rootfsDir, "bin", "sh")), true);
  } finally {
    process.env.PATH = oldPath;
    if (oldRepoDigest === undefined) {
      delete process.env.FAKE_REPO_DIGEST;
    } else {
      process.env.FAKE_REPO_DIGEST = oldRepoDigest;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("oci rootfs: pullPolicy never propagates non-missing runtime errors", () => {
  const tmp = fs.mkdtempSync(
    path.join(os.tmpdir(), "gondolin-oci-runtime-fail-"),
  );
  const binDir = path.join(tmp, "bin");
  const rootfsDir = path.join(tmp, "rootfs");

  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(rootfsDir, { recursive: true });
  writeCreateFailRuntime(binDir);

  const oldPath = process.env.PATH;

  try {
    process.env.PATH = `${binDir}:${oldPath ?? ""}`;

    assert.throws(
      () =>
        exportOciRootfs({
          arch: "x86_64",
          image: "docker.io/library/debian:bookworm-slim",
          runtime: "docker",
          platform: "linux/amd64",
          pullPolicy: "never",
          workDir: tmp,
          targetDir: rootfsDir,
          log: () => {},
        }),
      /daemon unavailable/,
    );
  } finally {
    process.env.PATH = oldPath;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("oci rootfs: hardenExtractedRootfs rejects escaping relative symlinks", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-oci-symlink-"));
  const rootfsDir = path.join(tmp, "rootfs");

  fs.mkdirSync(rootfsDir, { recursive: true });
  fs.symlinkSync("../../../../tmp/escape", path.join(rootfsDir, "usr"));

  try {
    assert.throws(
      () => hardenExtractedRootfs(rootfsDir),
      /escaping the rootfs/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("oci rootfs: hardenExtractedRootfs rewrites absolute symlinks", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-oci-symlink-"));
  const rootfsDir = path.join(tmp, "rootfs");

  fs.mkdirSync(path.join(rootfsDir, "tmp", "hostdir"), { recursive: true });
  fs.symlinkSync("/tmp/hostdir", path.join(rootfsDir, "usr"));

  try {
    hardenExtractedRootfs(rootfsDir);

    assert.equal(fs.readlinkSync(path.join(rootfsDir, "usr")), "tmp/hostdir");
    assert.throws(
      () =>
        assertSafeWritePath(
          path.join(rootfsDir, "usr", "bin", "sandboxd"),
          rootfsDir,
        ),
      /symlinked path/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("oci rootfs: syncKernelModules handles /lib -> usr/lib symlink", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-oci-modules-"));
  const rootfsDir = path.join(tmp, "rootfs");
  const initramfsDir = path.join(tmp, "initramfs");
  const kernelVersion = "6.18.9-0-virt";

  fs.mkdirSync(path.join(rootfsDir, "usr", "lib"), { recursive: true });
  fs.symlinkSync("usr/lib", path.join(rootfsDir, "lib"));

  const initModuleDir = path.join(
    initramfsDir,
    "lib",
    "modules",
    kernelVersion,
    "kernel",
    "drivers",
    "block",
  );
  fs.mkdirSync(initModuleDir, { recursive: true });
  fs.writeFileSync(path.join(initModuleDir, "virtio_blk.ko"), "module");

  try {
    syncKernelModules(rootfsDir, initramfsDir, () => {}, {
      copyRootfsToInitramfs: false,
    });

    assert.equal(
      fs.existsSync(
        path.join(
          rootfsDir,
          "usr",
          "lib",
          "modules",
          kernelVersion,
          "kernel",
          "drivers",
          "block",
          "virtio_blk.ko",
        ),
      ),
      true,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("oci rootfs: ensureRootfsShell bootstraps busybox from initramfs", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-oci-shell-"));
  const rootfsDir = path.join(tmp, "rootfs");
  const initramfsDir = path.join(tmp, "initramfs");

  fs.mkdirSync(path.join(rootfsDir, "usr", "bin"), { recursive: true });
  fs.symlinkSync("usr/bin", path.join(rootfsDir, "bin"));

  fs.mkdirSync(path.join(initramfsDir, "bin"), { recursive: true });
  fs.mkdirSync(path.join(initramfsDir, "sbin"), { recursive: true });
  fs.writeFileSync(path.join(initramfsDir, "bin", "busybox"), "busybox");
  fs.symlinkSync("/bin/busybox", path.join(initramfsDir, "bin", "sh"));
  fs.symlinkSync("/bin/busybox", path.join(initramfsDir, "bin", "grep"));
  fs.symlinkSync("../bin/busybox", path.join(initramfsDir, "sbin", "modprobe"));

  try {
    ensureRootfsShell(
      rootfsDir,
      "gcr.io/distroless/nodejs24-debian12",
      initramfsDir,
      () => {},
    );

    assert.equal(fs.existsSync(path.join(rootfsDir, "bin", "sh")), true);
    assert.equal(fs.existsSync(path.join(rootfsDir, "bin", "busybox")), true);
    assert.equal(fs.existsSync(path.join(rootfsDir, "sbin", "modprobe")), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("oci rootfs: ensureRootfsShell accepts absolute /bin/sh symlink", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-oci-shell-"));
  const rootfsDir = path.join(tmp, "rootfs");

  fs.mkdirSync(path.join(rootfsDir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(rootfsDir, "bin", "busybox"), "busybox");
  fs.symlinkSync("/bin/busybox", path.join(rootfsDir, "bin", "sh"));

  try {
    assert.doesNotThrow(() => {
      ensureRootfsShell(rootfsDir, "alpine:3.23", undefined, () => {});
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("syncKernelModules copies the overlay module when the kernel has one", () => {
  const kernelVersion = "6.18.9-0-virt";
  const setup = (withOverlay: boolean) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-modules-"));
    const rootfsDir = path.join(tmp, "rootfs");
    const initramfsDir = path.join(tmp, "initramfs");
    const modules = path.join(rootfsDir, "lib", "modules", kernelVersion);
    const files = [
      "kernel/drivers/block/virtio_blk.ko",
      "kernel/fs/ext4/ext4.ko",
      "kernel/fs/jbd2/jbd2.ko",
      ...(withOverlay ? ["kernel/fs/overlayfs/overlay.ko"] : []),
    ];
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(modules, file)), { recursive: true });
      fs.writeFileSync(path.join(modules, file), "module");
    }
    fs.writeFileSync(
      path.join(modules, "modules.dep"),
      files
        .map((f) =>
          f.endsWith("ext4.ko") ? `${f}: kernel/fs/jbd2/jbd2.ko` : `${f}:`,
        )
        .join("\n"),
    );
    fs.mkdirSync(initramfsDir, { recursive: true });
    return { tmp, rootfsDir, initramfsDir };
  };
  const copied = (initramfsDir: string, file: string) =>
    fs.existsSync(
      path.join(initramfsDir, "lib", "modules", kernelVersion, file),
    );

  for (const withOverlay of [true, false]) {
    const { tmp, rootfsDir, initramfsDir } = setup(withOverlay);
    try {
      syncKernelModules(rootfsDir, initramfsDir, () => {});
      assert.equal(copied(initramfsDir, "kernel/fs/ext4/ext4.ko"), true);
      assert.equal(copied(initramfsDir, "kernel/fs/jbd2/jbd2.ko"), true);
      assert.equal(
        copied(initramfsDir, "kernel/fs/overlayfs/overlay.ko"),
        withOverlay,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});
