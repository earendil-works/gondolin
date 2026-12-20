import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";

import {
  closeVm,
  withVm,
  shouldSkipVmTests,
  scheduleForceExit,
} from "./helpers/vm-fixture.ts";

const vmKey = "exec-stdin-backpressure";
const vmOptions = { sandbox: { console: "none" as const } };
const skip = shouldSkipVmTests()
  ? "hardware virtualization unavailable"
  : false;
const SIZE = 48 * 1024 * 1024; // well above the 8 MiB per-exec stdin queue

test.after(async () => {
  await closeVm(vmKey);
  scheduleForceExit();
});

test("exec stdin from a large buffer is flow controlled", {
  skip,
  timeout: 120_000,
}, async () => {
  await withVm(vmKey, vmOptions, async (vm) => {
    const result = await vm.exec(["/bin/sh", "-c", "wc -c"], {
      stdin: Buffer.alloc(SIZE, 0x61),
    });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout.trim(), String(SIZE));
  });
});

test("exec stdin from a fast stream is flow controlled", {
  skip,
  timeout: 120_000,
}, async () => {
  await withVm(vmKey, vmOptions, async (vm) => {
    const chunk = Buffer.alloc(1024 * 1024, 0x62);
    const stream = Readable.from(
      (function* () {
        for (let i = 0; i < SIZE / chunk.length; i += 1) yield chunk;
      })(),
    );
    const result = await vm.exec(["/bin/sh", "-c", "wc -c"], { stdin: stream });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout.trim(), String(SIZE));
  });
});

test("exec write() reports backpressure and drain() releases it", {
  skip,
  timeout: 120_000,
}, async () => {
  await withVm(vmKey, vmOptions, async (vm) => {
    const proc = vm.exec(["/bin/sh", "-c", "sleep 1; wc -c"], { stdin: true });
    const chunk = Buffer.alloc(256 * 1024, 0x63);
    let sawBackpressure = false;
    for (let sent = 0; sent < SIZE; sent += chunk.length) {
      if (!proc.write(chunk)) {
        sawBackpressure = true;
        await proc.drain();
      }
    }
    proc.end();
    const result = await proc;
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout.trim(), String(SIZE));
    assert.ok(sawBackpressure, "expected write() to signal backpressure");
  });
});

test("one large write() reaches the command whole", {
  skip,
  timeout: 120_000,
}, async () => {
  await withVm(vmKey, vmOptions, async (vm) => {
    const proc = vm.exec(["/bin/sh", "-c", "sleep 1; wc -c"], { stdin: true });
    // far beyond what the session queues per command: paced, not refused
    proc.write(Buffer.alloc(16 * 1024 * 1024));
    proc.end();
    const result = await proc;
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout.trim(), String(16 * 1024 * 1024));
  });
});

test("automatic stdin with small session limits arrives whole", {
  skip,
  timeout: 120_000,
}, async () => {
  await withVm(
    "exec-stdin-small-limits",
    {
      sandbox: {
        console: "none" as const,
        maxStdinBytes: 16384,
        maxQueuedStdinBytes: 16384,
      },
    },
    async (vm) => {
      const n = 6 * 1024 * 1024;
      const result = await vm.exec(["/bin/sh", "-c", "sleep 1; wc -c"], {
        stdin: Buffer.alloc(n),
      });
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(result.stdout.trim(), String(n));
    },
  );
  await closeVm("exec-stdin-small-limits");
});
