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

test("aborted stdin uploads give their room back", {
  skip,
  timeout: 120_000,
}, async () => {
  await withVm(vmKey, vmOptions, async (vm) => {
    // each aborted mid-upload: their stdin in flight must not stay counted
    for (let i = 0; i < 32; i++) {
      const ac = new AbortController();
      const proc = vm.exec(["/bin/sh", "-c", "sleep 5; wc -c"], {
        stdin: true,
        signal: ac.signal,
      });
      const ended = proc.result.catch(() => undefined);
      await new Promise((r) => setTimeout(r, 20));
      proc.write(Buffer.alloc(1024 * 1024));
      ac.abort();
      await ended;
    }
    const result = await vm.exec(["/bin/sh", "-c", "wc -c"], {
      stdin: Buffer.alloc(64 * 1024),
    });
    assert.equal(result.stdout.trim(), String(64 * 1024));
  });
});

const smallKey = "exec-stdin-tiny-limits";
const smallOptions = {
  sandbox: {
    console: "none" as const,
    maxStdinBytes: 16384,
    maxQueuedStdinBytes: 16384,
    maxTotalQueuedStdinBytes: 16384,
  },
};

test("with small limits an abort or a failed input leaves room for the next command", {
  skip,
  timeout: 120_000,
}, async () => {
  await withVm(smallKey, smallOptions, async (vm) => {
    const ac = new AbortController();
    const aborted = vm.exec(["/bin/sh", "-c", "sleep 5; wc -c"], {
      stdin: true,
      signal: ac.signal,
    });
    const ended = aborted.result.catch(() => undefined);
    await new Promise((r) => setTimeout(r, 20));
    aborted.write(Buffer.alloc(1024 * 1024));
    ac.abort();
    await ended;
    const first = await vm.exec(["/bin/sh", "-c", "wc -c"], {
      stdin: Buffer.alloc(100_000),
    });
    assert.equal(first.stdout.trim(), "100000");

    // an input that fails: the exec fails and its command is ended
    async function* failing() {
      yield Buffer.alloc(16384);
      throw new Error("producer failed");
    }
    await assert.rejects(
      vm.exec(["/bin/sh", "-c", "wc -c; echo ran > /tmp/failed-input"], {
        stdin: failing(),
      }).result,
      /producer failed/,
    );
    const second = await vm.exec(["/bin/sh", "-c", "wc -c"], {
      stdin: Buffer.alloc(100_000),
    });
    assert.equal(second.stdout.trim(), "100000");
    // the command did not go on with half its input, and file operations
    // are not held by it
    const ran = await vm.exec([
      "/bin/sh",
      "-c",
      "cat /tmp/failed-input 2>/dev/null || echo none",
    ]);
    assert.equal(ran.stdout.trim(), "none");
    await vm.fs.readFile("/etc/hostname");
  });
});

test("a command that ends wakes stdin waiting behind it", {
  skip,
  timeout: 120_000,
}, async () => {
  await withVm(smallKey, smallOptions, async (vm) => {
    // takes the session's whole stdin room and never reads it
    const sleeper = vm.exec(["/bin/sh", "-c", "sleep 30"], { stdin: true });
    const sleeperEnded = sleeper.result.catch(() => undefined);
    sleeper.write(Buffer.alloc(8 * 1024 * 1024));
    sleeper.end();
    await new Promise((r) => setTimeout(r, 1000));
    const waiting = vm.exec(["/bin/sh", "-c", "wc -c"], { stdin: "data" });
    await new Promise((r) => setTimeout(r, 300));
    sleeper.kill("SIGKILL");
    await sleeperEnded;
    const result = await Promise.race([
      waiting.result,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("still waiting")), 10_000),
      ),
    ]);
    assert.equal(result.stdout.trim(), "4");
  });
  await closeVm(smallKey);
});

test("cancelled bidirectional commands neither hold file operations nor exec slots", {
  skip,
  timeout: 240_000,
}, async () => {
  await withVm(vmKey, vmOptions, async (vm) => {
    // more than the session's 64 exec slots: each must end in the guest
    for (let i = 0; i < 80; i++) {
      const ac = new AbortController();
      const proc = vm.exec(["cat"], {
        stdin: Buffer.alloc(8 << 20),
        signal: ac.signal,
      });
      const ended = proc.result.catch(() => undefined);
      await new Promise((r) => setTimeout(r, 17));
      ac.abort();
      await ended;
    }
    // and a failed input, its command's output pending
    async function* failing() {
      yield Buffer.alloc(8 << 20);
      throw new Error("producer failed");
    }
    for (let i = 0; i < 4; i++) {
      await assert.rejects(
        vm.exec(["cat"], { stdin: failing() }).result,
        /producer failed/,
      );
    }
    const text = await Promise.race([
      vm.fs.readFile("/etc/hostname", { encoding: "utf8" }),
      new Promise<string>((r) => setTimeout(() => r("timed out"), 10_000)),
    ]);
    assert.notEqual(text, "timed out", "file operations are held");
    const plain = await vm.exec(["/bin/echo", "ok"]);
    assert.equal(plain.stdout, "ok\n");
  });
});
