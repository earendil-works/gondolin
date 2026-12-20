/**
 * The rootfs image is journaled (one 16 MiB journal rule, fixed sizes
 * checked), and the guest's init mounts the root read-only only when asked
 * (`ro`) or when the device is read-only, never without replaying the
 * journal, and fails the boot rather than coming up stale or read-only.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { INITRAMFS_INIT_SCRIPT } from "../src/alpine/init-scripts.ts";
import {
  ROOTFS_JOURNAL_MB,
  ROOTFS_MIN_FIXED_MB,
  createRootfsImage,
  ext4HasJournal,
  findMke2fs,
} from "../src/alpine/utils.ts";

function findE2fsTools(): { mke2fs: string; dumpe2fs: string } | null {
  let mke2fs: string;
  try {
    mke2fs = findMke2fs();
  } catch {
    return null;
  }
  const dumpe2fs = mke2fs.includes("/")
    ? path.join(path.dirname(mke2fs), "dumpe2fs")
    : "dumpe2fs";
  try {
    execFileSync(dumpe2fs, ["-V"], { stdio: "pipe" });
  } catch {
    return null;
  }
  return { mke2fs, dumpe2fs };
}

const e2fs = findE2fsTools();

test("rootfs image: ext4 with a journal", {
  skip: e2fs ? false : "mke2fs/dumpe2fs (e2fsprogs) unavailable",
}, (t) => {
  const tmp = fs.mkdtempSync(
    path.join(os.tmpdir(), "gondolin-rootfs-journal-"),
  );
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const src = path.join(tmp, "rootfs");
  fs.mkdirSync(path.join(src, "etc"), { recursive: true });
  fs.writeFileSync(path.join(src, "etc", "hostname"), "gondolin\n");
  const image = path.join(tmp, "rootfs.ext4");

  createRootfsImage(e2fs!.mke2fs, image, src, "gondolin-root");

  const header = execFileSync(e2fs!.dumpe2fs, ["-h", image], {
    stdio: ["ignore", "pipe", "pipe"],
  }).toString();
  const features = /^Filesystem features:\s*(.*)$/m.exec(header)?.[1] ?? "";
  assert.ok(features.split(/\s+/).includes("has_journal"), header);
  const journalSize = /journal size:\s*(\S+)/i.exec(header)?.[1];
  assert.equal(journalSize, `${ROOTFS_JOURNAL_MB}M`, header);
});

test("rootfs image: a fixed size holds the 16 MiB journal or fails clearly", {
  skip: e2fs ? false : "mke2fs/dumpe2fs (e2fsprogs) unavailable",
}, (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-rootfs-fixed-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const src = path.join(tmp, "rootfs");
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, "init"), "hello\n");
  const image = path.join(tmp, "rootfs.ext4");

  createRootfsImage(e2fs!.mke2fs, image, src, "root", ROOTFS_MIN_FIXED_MB);
  assert.equal(ext4HasJournal(image), true);
  const header = execFileSync(e2fs!.dumpe2fs, ["-h", image], {
    stdio: ["ignore", "pipe", "pipe"],
  }).toString();
  assert.equal(/journal size:\s*(\S+)/i.exec(header)?.[1], "16M", header);

  // too small for the journal: refused before mke2fs (which would silently
  // leave the journal out of a 4 MiB filesystem)
  assert.throws(
    () => createRootfsImage(e2fs!.mke2fs, image, src, "root", 4),
    /rootfs\.sizeMb 4 is too small.*at least 48 MiB/,
  );
  // files and journal do not fit: mke2fs's error, with the reason
  fs.writeFileSync(path.join(src, "big"), Buffer.alloc(40 * 1024 * 1024, 1));
  assert.throws(
    () => createRootfsImage(e2fs!.mke2fs, image, src, "root", 48),
    /mke2fs failed \(rootfs\.sizeMb 48 must hold the files and a 16 MiB journal\)/,
  );
});

test("ext4HasJournal reads the superblock's compat flags", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-sb-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const image = path.join(tmp, "x.ext4");
  const sb = Buffer.alloc(2048);
  fs.writeFileSync(image, sb);
  assert.equal(ext4HasJournal(image), false);
  sb.writeUInt32LE(0x4 | 0x10, 1024 + 0x5c);
  fs.writeFileSync(image, sb);
  assert.equal(ext4HasJournal(image), true);
});

/** Extracts a shell function from the initramfs init */
function shellFunction(name: string): string {
  const start = INITRAMFS_INIT_SCRIPT.indexOf(`${name}() {`);
  const end = INITRAMFS_INIT_SCRIPT.indexOf("\n}\n", start) + 3;
  assert.ok(start >= 0 && end > start, name);
  return INITRAMFS_INIT_SCRIPT.slice(start, end);
}

/**
 * The initramfs's `mount_root` with `mount` replaced by `mountStub` and the
 * device's read-only flag by `deviceRo`; `setup` runs first.
 */
function runMountRoot(opts: {
  mountStub: string;
  deviceRo?: boolean;
  setup?: string;
  args?: string;
}): { status: number; calls: string[]; errors: string } {
  // mount runs in a command substitution: it logs to a file
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-mount-root-"));
  const callsFile = path.join(dir, "calls");
  fs.writeFileSync(callsFile, "");
  const script = [
    'errors=""',
    'log_error() { errors="$errors[$*]"; }',
    `mount() { printf '%s\\n' "$*" >> '${callsFile}'; ${opts.mountStub}; }`,
    `root_device_ro() { ${opts.deviceRo ? "return 0" : "return 1"}; }`,
    "root_fstype=ext4; root_device=/dev/vda; root_ro=0",
    opts.setup ?? "",
    shellFunction("mount_root"),
    `if mount_root /newroot ${opts.args ?? ""}; then rc=0; else rc=1; fi`,
    'printf "%s\\n%s\\n" "$rc" "$errors"',
  ].join("\n");
  const [status, errors = ""] = execFileSync("sh", ["-c", script])
    .toString()
    .split("\n");
  const calls = fs.readFileSync(callsFile, "utf8").split("\n").filter(Boolean);
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: Number(status), calls, errors };
}

test("initramfs: the root is mounted read-only only when asked or forced", () => {
  const rw = runMountRoot({ mountStub: "return 0" });
  assert.equal(rw.status, 0);
  assert.deepEqual(rw.calls, ["-t ext4 -o rw /dev/vda /newroot"]);

  // `ro` on the command line (gondolind's read-only views)
  const ro = runMountRoot({ mountStub: "return 0", setup: "root_ro=1" });
  assert.deepEqual(ro.calls, ["-t ext4 -o ro /dev/vda /newroot"]);
  // a read-only device (rootfs.mode readonly) and the overlay's lower
  assert.deepEqual(
    runMountRoot({ mountStub: "return 0", deviceRo: true }).calls,
    ["-t ext4 -o ro /dev/vda /newroot"],
  );
  assert.deepEqual(runMountRoot({ mountStub: "return 0", args: "ro" }).calls, [
    "-t ext4 -o ro /dev/vda /newroot",
  ]);
});

test("initramfs: a root that does not mount fails the boot, never comes up stale", () => {
  // a writable disk whose journal is corrupt: no read-only or noload retry
  const broken = runMountRoot({
    mountStub:
      "echo 'mount: mounting /dev/vda failed: Invalid argument' >&2; return 1",
  });
  assert.equal(broken.status, 1);
  assert.deepEqual(broken.calls, ["-t ext4 -o rw /dev/vda /newroot"]);
  assert.match(
    broken.errors,
    /cannot mount \/dev\/vda \(rw\): mount: mounting/,
  );

  // a read-only device that needs recovery: says why
  const dirty = runMountRoot({ mountStub: "return 1", deviceRo: true });
  assert.equal(dirty.status, 1);
  assert.deepEqual(dirty.calls, ["-t ext4 -o ro /dev/vda /newroot"]);
  assert.match(dirty.errors, /journal needs replaying/);

  assert.doesNotMatch(INITRAMFS_INIT_SCRIPT, /noload/);
});
