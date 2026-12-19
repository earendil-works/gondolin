/**
 * The rootfs image is journaled, so a persistent root disk survives a crash
 * of its VM, and the guest's init still mounts a read-only disk whose journal
 * needs recovery (it cannot be replayed there).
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
  createRootfsImage,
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

/** The initramfs's `mount_root_readonly` with `mount` replaced by `mountStub`. */
function runMountRootReadonly(mountStub: string): {
  status: number;
  calls: string[];
} {
  const start = INITRAMFS_INIT_SCRIPT.indexOf("mount_root_readonly() {");
  const end = INITRAMFS_INIT_SCRIPT.indexOf("\n}\n", start) + 3;
  assert.ok(start >= 0 && end > start);
  const fn = INITRAMFS_INIT_SCRIPT.slice(start, end);
  const script = [
    "log() { :; }",
    'calls=""',
    `mount() { calls="$calls|$*"; ${mountStub}; }`,
    "root_fstype=ext4; root_device=/dev/vda",
    fn,
    "if mount_root_readonly /newroot; then rc=0; else rc=1; fi",
    'printf "%s\\n" "$rc$calls"',
  ].join("\n");
  const out = execFileSync("sh", ["-c", script]).toString().trim();
  const [status, ...calls] = out.split("|");
  return { status: Number(status), calls };
}

test("initramfs: read-only root mounts without journal replay when it must", () => {
  // a clean disk mounts read-only as is
  const clean = runMountRootReadonly("return 0");
  assert.equal(clean.status, 0);
  assert.deepEqual(clean.calls, ["-t ext4 -o ro /dev/vda /newroot"]);

  // a disk that needs recovery on a read-only device: only noload mounts it
  const dirty = runMountRootReadonly(
    'case "$*" in *noload*) return 0 ;; *) return 1 ;; esac',
  );
  assert.equal(dirty.status, 0);
  assert.deepEqual(dirty.calls, [
    "-t ext4 -o ro /dev/vda /newroot",
    "-t ext4 -o ro,noload /dev/vda /newroot",
  ]);

  const broken = runMountRootReadonly("return 1");
  assert.equal(broken.status, 1);
});
