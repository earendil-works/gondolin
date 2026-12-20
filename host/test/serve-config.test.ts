import assert from "node:assert/strict";
import test from "node:test";

import { parseServeConfig } from "../src/serve-config.ts";

const noEnv = () => undefined;

test("serve config: every setting", () => {
  const cfg = parseServeConfig(
    JSON.stringify({
      image: "alpine-base:latest",
      vmm: "krun",
      cpus: 4,
      memory: "2G",
      rootfs: { mode: "cow", size: "4G" },
      rootDisk: { path: "/boxes/a/disk.qcow2", format: "qcow2" },
      mounts: [
        { host: "/src", guest: "/workspace" },
        { host: "/opt/tool", guest: "/opt/tool", readOnly: true },
      ],
      memoryMounts: ["/scratch"],
      network: {
        allowedHosts: ["api.github.com"],
        secrets: {
          GITHUB_TOKEN: { hosts: ["api.github.com"], fromEnv: "TOKEN" },
          OTHER: { hosts: ["example.com"], value: "v" },
        },
      },
      env: { FOO: "bar" },
      label: "box=a",
    }),
    (name) => (name === "TOKEN" ? "t0k" : undefined),
  );
  assert.equal(cfg.label, "box=a");
  assert.equal(cfg.cpus, 4);
  assert.equal(cfg.memory, "2G");
  assert.equal(cfg.rootfsMode, "cow");
  assert.equal(cfg.rootfsSize, "4G");
  assert.deepEqual(cfg.rootDisk, {
    path: "/boxes/a/disk.qcow2",
    format: "qcow2",
    readOnly: false,
  });
  assert.equal(cfg.mounts.length, 2);
  assert.equal(cfg.mounts[1]!.readOnly, true);
  assert.deepEqual(cfg.memoryMounts, ["/scratch"]);
  assert.deepEqual(cfg.allowedHosts, ["api.github.com"]);
  assert.equal(cfg.secrets[0]!.value, "t0k");
  assert.equal(cfg.secrets[1]!.name, "OTHER");
  assert.deepEqual(cfg.env, ["FOO=bar"]);
});

test("serve config: network off, open and closed", () => {
  assert.equal(
    parseServeConfig('{ "network": { "enabled": false } }', noEnv)
      .networkEnabled,
    false,
  );
  assert.equal(
    parseServeConfig('{ "network": {} }', noEnv).allowedHosts,
    undefined,
  );
  assert.deepEqual(
    parseServeConfig('{ "network": { "allowedHosts": [] } }', noEnv)
      .allowedHosts,
    [],
  );
});

test("serve config: tmpfs (as VMOptions.tmpfs)", () => {
  assert.equal(parseServeConfig("{}", noEnv).tmpfs, undefined);
  assert.deepEqual(parseServeConfig('{ "tmpfs": {} }', noEnv).tmpfs, {});
  assert.deepEqual(
    parseServeConfig(
      '{ "tmpfs": { "/tmp": { "size": 1048576, "mode": "1777" }, "/var/log": null } }',
      noEnv,
    ).tmpfs,
    { "/tmp": { size: "1048576", mode: "1777" }, "/var/log": {} },
  );
  const err = (doc: string, match: RegExp) =>
    assert.throws(() => parseServeConfig(doc, noEnv), match);
  err('{ "tmpfs": { "/tmp/": {} } }', /normalized/);
  err('{ "tmpfs": { "/a/../b": {} } }', /normalized/);
  err('{ "tmpfs": { "/a b": {} } }', /cannot pass/);
  err('{ "tmpfs": { "/proc": {} } }', /reserved/);
  err('{ "tmpfs": { "/tmp": { "size": -1 } } }', /positive/);
  err('{ "tmpfs": { "/tmp": { "size": "12x" } } }', /k\/m\/g/);
  err('{ "tmpfs": { "/tmp": { "mode": "999" } } }', /octal/);
});

test("serve config: refusals", () => {
  const err = (doc: string, match: RegExp) =>
    assert.throws(() => parseServeConfig(doc, noEnv), match);
  err("not json", /not JSON/);
  err('{ "netwrok": {} }', /config\.netwrok is not a known setting/);
  err('{ "network": { "alowedHosts": [] } }', /network\.alowedHosts/);
  err('{ "cpus": 0 }', /cpus/);
  err('{ "rootDisk": {} }', /rootDisk\.path/);
  err('{ "mounts": [ { "host": "/a" } ] }', /mounts\[0\]/);
  err('{ "env": ["NOEQUALS"] }', /env/);
  // the same refusals as the static CLI's parser (serve.rs)
  err('{ "vmm": "QEMU" }', /vmm must be qemu, krun or firecracker/);
  err('{ "memory": "lots" }', /memory must be a size/);
  err('{ "rootfs": { "mode": "ram" } }', /cow, readonly or memory/);
  err('{ "rootfs": { "size": "4 G" } }', /rootfs\.size must be a size/);
  err('{ "rootDisk": { "path": "/x", "format": "vmdk" } }', /raw or qcow2/);
  err('{ "network": { "dns": "bogus" } }', /synthetic, trusted or open/);
  err('{ "network": { "dnsTrustedServers": ["dns.example"] } }', /IPv4/);
  err(
    '{ "network": { "enabled": false, "allowedHosts": [] } }',
    /network\.allowedHosts needs the network/,
  );
  err(
    '{ "network": { "disableWebSockets": true, "enabled": false } }',
    /network\.disableWebSockets needs the network/,
  );
  assert.doesNotThrow(() =>
    parseServeConfig('{ "memory": "1536M", "vmm": "qemu" }', noEnv),
  );
  const secret = (s: string, match: RegExp) =>
    err(`{ "network": { "secrets": { "T": ${s} } } }`, match);
  secret('{ "hosts": ["a"] }', /exactly one/);
  secret('{ "hosts": ["a"], "value": "x", "fromEnv": "Y" }', /exactly one/);
  secret('{ "value": "x" }', /hosts/);
  secret('{ "hosts": ["a"], "fromEnv": "UNSET" }', /unset variable/);
  secret('{ "hosts": ["a"], "value": "x", "colour": 1 }', /colour/);
});
