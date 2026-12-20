/**
 * The SDK refuses configurations an older daemon would run less safely
 * than asked (it cannot check that itself on a remote machine).
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { assertDaemonSupports } from "../src/native/server.ts";

test("krun without a network needs a daemon that refuses TSI runners", () => {
  const noNet = { vm: { vmm: "krun" } };
  assert.throws(
    () => assertDaemonSupports(noNet, ["exec", "djs_hooks"]),
    /krun\.no_tsi/,
  );
  assert.doesNotThrow(() => assertDaemonSupports(noNet, ["krun.no_tsi"]));
  // a network device: libkrun adds no TSI next to it
  assert.doesNotThrow(() =>
    assertDaemonSupports({ vm: { vmm: "krun" }, net: { stack: {} } }, []),
  );
  // other backends have no TSI
  assert.doesNotThrow(() => assertDaemonSupports({ vm: { vmm: "qemu" } }, []));
});

test("tier-2 hooks need a daemon with djs_hooks", () => {
  const cfg = { vm: { vmm: "qemu" }, net: { djs_hooks: { source: "" } } };
  assert.throws(() => assertDaemonSupports(cfg, ["krun.no_tsi"]), /djs_hooks/);
  assert.doesNotThrow(() => assertDaemonSupports(cfg, ["djs_hooks"]));
});

/**
 * The wiring: against a daemon that announces no `krun.no_tsi` (a fake one
 * speaking the controller protocol), starting a krun VM without a network
 * fails before `configure` is ever sent.
 */
test("the SDK refuses before configure on a daemon without krun.no_tsi", {
  timeout: 30_000,
}, async (t) => {
  const { VM } = await import("../src/vm/core.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-fake-daemon-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, "messages");
  const transport = path.resolve(
    import.meta.dirname,
    "../src/native/transport.ts",
  );
  const daemon = path.join(dir, "daemon.mjs");
  fs.writeFileSync(
    daemon,
    `import fs from "node:fs";
import { encodeNativeFrame, decodeNativeFrame, NativeFrameReader } from ${JSON.stringify(transport)};
const send = (t, id, p) => process.stdout.write(encodeNativeFrame({ v: 1, t, id, p }));
send("hello", 0, { protocol: 1, version: "0.15.0", features: ["exec", "files", "image", "net.native"], pid: process.pid });
const reader = new NativeFrameReader();
process.stdin.on("data", (chunk) => reader.push(chunk, (frame) => {
  const m = decodeNativeFrame(frame);
  fs.appendFileSync(${JSON.stringify(log)}, m.t + "\\n");
  if (m.id) send(m.t + "_result", m.id, { ok: false, code: "unsupported", message: "fake daemon" });
}));
process.stdin.on("end", () => process.exit(0));
`,
  );
  const vm = await VM.create({
    native: { command: [process.execPath, daemon], remote: true, image: "x" },
    sandbox: { vmm: "krun", netEnabled: false },
    vfs: null,
    startTimeoutMs: 10_000,
  });
  try {
    await assert.rejects(vm.start(), /krun\.no_tsi/);
  } finally {
    await vm.close().catch(() => {});
  }
  const sent = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
  assert.doesNotMatch(sent, /^configure$/m, sent);
});
