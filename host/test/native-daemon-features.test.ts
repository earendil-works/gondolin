/**
 * The SDK refuses configurations an older daemon would run less safely
 * than asked (it cannot check that itself on a remote machine).
 */

import assert from "node:assert/strict";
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
