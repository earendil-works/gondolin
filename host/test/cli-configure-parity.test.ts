/**
 * Parity of the Node CLI and the static native CLI: both print the native
 * engine's `configure` payload for the same arguments (`--print-configure`)
 * and must agree, apart from what differs by design (normalised below).
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { loadOrCreateMitmCaSync } from "../src/mitm.ts";
import { checkoutGuestDir, resolveNativeCli } from "./helpers/native-cli.ts";

const cli = resolveNativeCli();
const guestDir = process.env.GONDOLIN_GUEST_DIR ?? checkoutGuestDir();
const skip = !cli
  ? "static gondolin CLI not built (cargo build -p gondolin-cli)"
  : !guestDir
    ? "no local guest assets (GONDOLIN_GUEST_DIR)"
    : false;

const nodeCli = path.resolve(import.meta.dirname, "..", "bin", "gondolin.ts");

type Run = { code: number; stdout: string; stderr: string };

function run(
  command: string,
  args: string[],
  env: Record<string, string>,
): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      // the default backend depends on where each CLI finds a krun runner
      // (node also checks the npm runner packages): compare qemu payloads
      env: {
        ...process.env,
        GONDOLIN_VMM: "qemu",
        ...env,
        ...(guestDir ? { GONDOLIN_GUEST_DIR: guestDir } : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

/** Removes what differs by design between the two CLIs */
function normalize(text: string, args: string[]): unknown {
  const out = JSON.parse(text) as any;
  const net = out.configure?.net;
  if (net) {
    // upstream trust: node's CA store vs the system/webpki roots
    delete net.upstream_ca_pems;
    delete net.use_system_roots;
    delete net.use_webpki_roots;
    // resolvers of this machine: node's dns.getServers() vs the daemon's own
    delete net.system_resolvers;
    if (!args.includes("--dns-trusted-server")) {
      delete net.stack?.dns?.trusted_servers;
    }
  }
  let json = JSON.stringify(out);
  // random secret marker
  json = json.replace(/[0-9a-f]{48}/g, "<MARKER>");
  json = json.split(os.homedir()).join("<HOME>");
  return JSON.parse(json);
}

const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-parity-"));
const knownHosts = path.join(hostDir, "known_hosts");
fs.writeFileSync(knownHosts, "");
const hooksScript = path.join(hostDir, "policy.js");
fs.writeFileSync(
  hooksScript,
  "function onRequest(req) { req.headers.set('x-policy', 'v1'); }\n",
);
fs.mkdirSync(path.join(hostDir, "lib"));
const hooksTs = path.join(hostDir, "policy.ts");
fs.writeFileSync(
  hooksTs,
  "import { ok } from './lib/hosts.ts';\nimport deny from './deny.json' with { type: 'json' };\nimport './missing.js';\nexport function onRequest(req: Request) {}\n",
);
fs.writeFileSync(
  path.join(hostDir, "lib", "hosts.ts"),
  "export { x } from './util.js';\nexport const ok = (h: string) => true;\n",
);
fs.writeFileSync(path.join(hostDir, "lib", "util.js"), "export const x = 1;\n");
fs.writeFileSync(path.join(hostDir, "deny.json"), "[]");
const hooksModule = path.join(hostDir, "policy.mjs");
fs.writeFileSync(
  hooksModule,
  "export function isRequestAllowed(req) { return !req.url.includes('deny'); }\n",
);
// created up front: both CLIs run concurrently and must load the same CA
const mitmDir = path.join(hostDir, "mitm");
loadOrCreateMitmCaSync(mitmDir);
const mitmCertPem = fs.readFileSync(path.join(mitmDir, "ca.crt"), "utf8");
test.after(() => fs.rmSync(hostDir, { recursive: true, force: true }));

/** A `gondolin serve` configuration file in `hostDir` */
function serveConfig(name: string, config: unknown): string {
  return serveConfigText(name, JSON.stringify(config));
}

/** A `gondolin serve` configuration file with exactly this JSON text */
function serveConfigText(name: string, text: string): string {
  const file = path.join(hostDir, `${name}.json`);
  fs.writeFileSync(file, text);
  return file;
}
const rootDisk = path.join(hostDir, "box.raw");
fs.writeFileSync(rootDisk, "");
const qcowDisk = path.join(hostDir, "box.qcow");
fs.writeFileSync(qcowDisk, "");

type Case = {
  name: string;
  args: string[];
  env?: Record<string, string>;
  /** both CLIs must fail with this message */
  error?: string;
  /** extra assertion on each CLI's parsed output */
  check?: (out: any) => void;
};

const cases: Case[] = [
  { name: "exec defaults", args: ["exec", "--print-configure"] },
  {
    name: "bash defaults",
    args: ["bash", "--print-configure", "--env", "A=1", "--cwd", "/tmp"],
  },
  {
    name: "host and memory mounts",
    args: [
      "exec",
      "--print-configure",
      "--mount-hostfs",
      `${hostDir}:/work:ro`,
      "--mount-hostfs",
      `${hostDir}:/aaa`,
      "--mount-memfs",
      "/scratch",
      "--mount-memfs",
      "/x//y/",
    ],
  },
  {
    name: "user /etc/gondolin replaces the injected mounts",
    args: [
      "exec",
      "--print-configure",
      "--mount-hostfs",
      `${hostDir}:/etc/gondolin`,
    ],
  },
  {
    name: "allowlist and secrets",
    args: [
      "exec",
      "--print-configure",
      "--allow-host",
      "example.com",
      "--allow-host",
      "*.github.com",
      "--host-secret",
      "TOKEN@api.github.com=x",
      "--host-secret",
      "OTHER@example.com,api.github.com",
    ],
    env: { OTHER: "from-env" },
  },
  {
    name: "tier-2 hooks script",
    args: ["exec", "--print-configure", "--hooks-script", hooksScript],
  },
  {
    name: "tier-2 hooks module with an allowlist",
    args: [
      "bash",
      "--print-configure",
      "--allow-host",
      "example.com",
      "--hooks-script",
      hooksModule,
    ],
  },
  {
    name: "tier-2 hooks in TypeScript with imports from disk",
    args: ["exec", "--print-configure", "--hooks-script", hooksTs],
  },
  {
    name: "websockets off",
    args: ["bash", "--print-configure", "--disable-websockets"],
  },
  {
    name: "trusted dns",
    args: [
      "exec",
      "--print-configure",
      "--dns",
      "trusted",
      "--dns-trusted-server",
      "8.8.8.8",
    ],
  },
  {
    name: "open dns",
    args: ["exec", "--print-configure", "--dns", "open"],
  },
  {
    name: "tcp map",
    args: [
      "exec",
      "--print-configure",
      "--tcp-map",
      "pg.internal=127.0.0.1:5432",
      "--tcp-map",
      "pg.internal:6543=127.0.0.1:6543",
    ],
  },
  {
    name: "ssh egress",
    args: [
      "exec",
      "--print-configure",
      "--ssh-allow-host",
      "github.com",
      "--ssh-allow-host",
      "ssh.example.com:2222",
      "--ssh-known-hosts",
      knownHosts,
    ],
  },
  {
    name: "rootfs size",
    args: ["exec", "--print-configure", "--rootfs-size", "2G"],
  },
  {
    name: "environment",
    args: ["exec", "--print-configure"],
    env: {
      GONDOLIN_DEBUG: "exec,fs",
      GONDOLIN_CPU: "max",
      GONDOLIN_VIRTIOFS: "0",
    },
  },
  {
    name: "GONDOLIN_MITM_CERT_DIR",
    args: ["exec", "--print-configure"],
    env: { GONDOLIN_MITM_CERT_DIR: mitmDir },
    check: (out) => {
      assert.equal(out.configure.net.mitm.cert_pem, mitmCertPem);
    },
  },
  {
    name: "serve configuration",
    args: [
      "serve",
      "--print-configure",
      "--config",
      serveConfig("serve-full", {
        cpus: 3,
        memory: "1536M",
        rootfs: { mode: "memory" },
        mounts: [
          { host: hostDir, guest: "/work", readOnly: true },
          { host: hostDir, guest: "/rw" },
        ],
        memoryMounts: ["/scratch"],
        network: {
          allowedHosts: ["example.com"],
          secrets: {
            TOKEN: { hosts: ["example.com"], value: "x" },
            OTHER: { hosts: ["api.github.com"], fromEnv: "OTHER" },
          },
        },
        env: { A: "1", TOKEN: "overridden-by-env" },
        label: "box=a",
      }),
    ],
    env: { OTHER: "from-env" },
    check: (out) => {
      assert.equal(out.configure.vm.cpus, 3);
      assert.equal(out.configure.vm.memory, "1536M");
      assert.ok(out.env.includes("A=1"));
    },
  },
  {
    name: "serve without a network",
    args: [
      "serve",
      "--print-configure",
      "--config",
      serveConfig("serve-nonet", { network: { enabled: false } }),
    ],
    check: (out) => {
      assert.equal(out.configure.net, undefined);
    },
  },
  {
    name: "serve allowing no host",
    args: [
      "serve",
      "--print-configure",
      "--config",
      serveConfig("serve-deny", { network: { allowedHosts: [] } }),
    ],
    check: (out) => {
      assert.deepEqual(out.configure.net.policy.rules.allowed_hosts, []);
    },
  },
  {
    name: "serve with a persistent root disk",
    args: [
      "serve",
      "--print-configure",
      "--config",
      serveConfig("serve-disk", {
        rootDisk: { path: rootDisk, format: "raw", readOnly: true },
      }),
    ],
    check: (out) => {
      const disk = out.configure.vm.root_disk;
      assert.equal(disk.path, rootDisk);
      assert.equal(disk.read_only, true);
      assert.equal(disk.mode, undefined);
    },
  },
  {
    name: "serve takes a root disk's format from its extension",
    args: [
      "serve",
      "--print-configure",
      "--config",
      serveConfig("serve-disk-format", { rootDisk: { path: rootDisk } }),
    ],
    check: (out) => {
      assert.equal(out.configure.vm.root_disk.format, "raw");
    },
  },
  {
    name: "serve takes .qcow as qcow2 (as the SDK and gondolind do)",
    args: [
      "serve",
      "--print-configure",
      "--config",
      serveConfig("serve-disk-qcow", { rootDisk: { path: qcowDisk } }),
    ],
    check: (out) => {
      assert.equal(out.configure.vm.root_disk.format, "qcow2");
    },
  },
  {
    name: "serve tmpfs replaces the image's scratch mounts",
    args: [
      "serve",
      "--print-configure",
      "--config",
      serveConfig("serve-tmpfs", {
        tmpfs: { "/tmp": {}, "/var/cache": { size: "64m", mode: "0755" } },
      }),
    ],
    check: (out) => {
      assert.deepEqual(out.configure.vm.append_extra, [
        "gondolin.tmpfs=/tmp,/var/cache:size=64m:mode=0755",
      ]);
    },
  },
  {
    name: "serve with no tmpfs at all",
    args: [
      "serve",
      "--print-configure",
      "--config",
      serveConfig("serve-tmpfs-none", { tmpfs: {} }),
    ],
    check: (out) => {
      assert.deepEqual(out.configure.vm.append_extra, ["gondolin.tmpfs=none"]);
    },
  },
  {
    name: "serve reads cpus 2.0 as 2 (as JavaScript does)",
    args: [
      "serve",
      "--print-configure",
      "--config",
      serveConfigText("serve-cpus-float", '{ "cpus": 2.0 }'),
    ],
    check: (out) => {
      assert.equal(out.configure.vm.cpus, 2);
    },
  },
  {
    name: "serve reads whole tmpfs sizes written as floats as whole",
    args: [
      "serve",
      "--print-configure",
      "--config",
      serveConfigText(
        "serve-tmpfs-floats",
        '{ "tmpfs": { "/tmp": { "size": 1024.0 }, "/b": { "size": 1e3 } } }',
      ),
    ],
    check: (out) => {
      assert.deepEqual(out.configure.vm.append_extra, [
        "gondolin.tmpfs=/b:size=1000,/tmp:size=1024",
      ]);
    },
  },
  {
    name: "serve sorts tmpfs paths as the SDK does",
    args: [
      "serve",
      "--print-configure",
      "--config",
      serveConfig("serve-tmpfs-unicode", {
        tmpfs: { "/\u{1F600}": {}, "/\uFF21": {}, "/z": {} },
      }),
    ],
  },
  {
    name: "serve on firecracker",
    args: [
      "serve",
      "--print-configure",
      "--config",
      serveConfig("serve-firecracker", { vmm: "firecracker" }),
    ],
    check: (out) => {
      assert.equal(out.configure.vm.firecracker_path, "firecracker");
    },
  },
  {
    name: "serve refuses memory beyond what a VMM takes",
    args: [
      "serve",
      "--print-configure",
      "--config",
      serveConfig("serve-memory-huge", { memory: "9999999999G" }),
    ],
    error: 'invalid memory: "9999999999G"',
  },
  // the image's own rootfs is known only with guest assets
  ...(guestDir
    ? [
        {
          name: "serve never grows the image's own rootfs",
          args: [
            "serve",
            "--print-configure",
            "--config",
            serveConfig("serve-base-grow", {
              rootDisk: { path: path.join(guestDir, "rootfs.ext4") },
              rootfs: { size: "4G" },
            }),
          ],
          error: "rootfs.size refuses to resize the base rootfs image",
        },
      ]
    : []),
  {
    name: "serve refuses unknown settings",
    args: [
      "serve",
      "--print-configure",
      "--config",
      serveConfig("serve-typo", { netwrok: {} }),
    ],
    error: "invalid serve configuration: config.netwrok is not a known setting",
  },
  {
    name: "missing host dir",
    args: [
      "exec",
      "--print-configure",
      "--mount-hostfs",
      `${hostDir}/missing:/x`,
    ],
    error: `Host path does not exist: ${hostDir}/missing`,
  },
  {
    name: "trusted server without trusted dns",
    args: ["exec", "--print-configure", "--dns-trusted-server", "8.8.8.8"],
    error: "--dns-trusted-server requires --dns trusted",
  },
  {
    name: "missing hooks script",
    args: ["exec", "--print-configure", "--hooks-script", `${hostDir}/nope.js`],
    error: `cannot read --hooks-script ${hostDir}/nope.js`,
  },
  {
    name: "duplicate mount paths",
    args: [
      "exec",
      "--print-configure",
      "--mount-memfs",
      "/a",
      "--mount-memfs",
      "/a/",
    ],
    error: "duplicate mount path: /a",
  },
];

for (const c of cases) {
  test(`cli configure parity: ${c.name}`, {
    skip,
    timeout: 120_000,
  }, async () => {
    const [node, native] = await Promise.all([
      run(process.execPath, [nodeCli, ...c.args], c.env ?? {}),
      run(cli!, c.args, c.env ?? {}),
    ]);
    if (c.error) {
      assert.notEqual(node.code, 0, `node CLI should fail: ${node.stdout}`);
      assert.notEqual(
        native.code,
        0,
        `native CLI should fail: ${native.stdout}`,
      );
      assert.match(node.stderr, new RegExp(escapeRegExp(c.error)));
      assert.match(native.stderr, new RegExp(escapeRegExp(c.error)));
      return;
    }
    assert.equal(node.code, 0, `node CLI failed: ${node.stderr}`);
    assert.equal(native.code, 0, `native CLI failed: ${native.stderr}`);
    assert.deepEqual(
      normalize(native.stdout, c.args),
      normalize(node.stdout, c.args),
    );
    if (c.check) {
      c.check(JSON.parse(node.stdout));
      c.check(JSON.parse(native.stdout));
    }
  });
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Serve configurations both CLIs refuse with the same message. They are
 * refused before any image is resolved, so these run without guest assets.
 */
const serveRefusals: Array<[string, unknown, string]> = [
  ["unknown vmm", { vmm: "qeum" }, "vmm must be qemu, krun or firecracker"],
  [
    "vmm is case-sensitive",
    { vmm: "QEMU" },
    "vmm must be qemu, krun or firecracker",
  ],
  ["memory", { memory: "lots" }, "memory must be a size such as 512M or 2G"],
  [
    "rootfs size",
    { rootfs: { size: "big" } },
    "rootfs.size must be a size such as 512M or 2G",
  ],
  [
    "rootfs mode",
    { rootfs: { mode: "ram" } },
    "rootfs.mode must be cow, readonly or memory",
  ],
  [
    "root disk format",
    { rootDisk: { path: "/x.img", format: "vmdk" } },
    "rootDisk.format must be raw or qcow2",
  ],
  [
    "dns",
    { network: { dns: "bogus" } },
    "network.dns must be synthetic, trusted or open",
  ],
  [
    "trusted servers",
    { network: { dns: "trusted", dnsTrustedServers: ["dns.example"] } },
    "network.dnsTrustedServers must list IPv4 addresses",
  ],
  [
    "an empty allowlist without a network",
    { network: { enabled: false, allowedHosts: [] } },
    "network.allowedHosts needs the network (network.enabled is false)",
  ],
  [
    "dns without a network",
    { network: { enabled: false, dns: "open" } },
    "network.dns needs the network (network.enabled is false)",
  ],
  ["a misspelt key", { netwrok: {} }, "config.netwrok is not a known setting"],
  ["a non-integer cpu count", { cpus: 2.5 }, "cpus must be a whole number"],
  ["tmpfs as a list", { tmpfs: ["/tmp"] }, "tmpfs must be an object"],
  [
    "a relative tmpfs path",
    { tmpfs: { tmp: {} } },
    "tmpfs.tmp must be an absolute, normalized guest path other than /",
  ],
  [
    "tmpfs over /",
    { tmpfs: { "/": {} } },
    "tmpfs./ must be an absolute, normalized guest path other than /",
  ],
  [
    "a tmpfs path /init cannot pass",
    { tmpfs: { "/a,b": {} } },
    "tmpfs./a,b has characters /init cannot pass",
  ],
  [
    "a reserved tmpfs path",
    { tmpfs: { "/run/x": {} } },
    "tmpfs./run/x is a reserved path",
  ],
  [
    "a tmpfs size",
    { tmpfs: { "/tmp": { size: "0" } } },
    "tmpfs./tmp.size must be bytes, a k/m/g suffixed size or a percentage",
  ],
  [
    "a fractional tmpfs size",
    { tmpfs: { "/tmp": { size: 1.5 } } },
    "tmpfs./tmp.size must be a positive size",
  ],
  [
    "a tmpfs mode",
    { tmpfs: { "/tmp": { mode: "rwx" } } },
    "tmpfs./tmp.mode must be an octal string such as 1777",
  ],
  [
    "an unknown tmpfs option",
    { tmpfs: { "/tmp": { uid: 0 } } },
    "tmpfs./tmp.uid is not a known setting",
  ],
];

for (const [name, config, message] of serveRefusals) {
  test(`cli configure parity: serve refuses ${name}`, {
    skip: cli
      ? false
      : "static gondolin CLI not built (cargo build -p gondolin-cli)",
    timeout: 60_000,
  }, async () => {
    const file = serveConfig(`refuse-${name.replace(/\W+/g, "-")}`, config);
    const args = ["serve", "--print-configure", "--config", file];
    const [node, native] = await Promise.all([
      run(process.execPath, [nodeCli, ...args], {}),
      run(cli!, args, {}),
    ]);
    for (const [which, r] of [
      ["node", node],
      ["native", native],
    ] as const) {
      assert.notEqual(r.code, 0, `${which} accepted it: ${r.stdout}`);
      assert.match(
        r.stderr,
        new RegExp(escapeRegExp(`invalid serve configuration: ${message}`)),
        `${which}: ${r.stderr}`,
      );
    }
  });
}
