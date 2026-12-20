import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createHttpHooks } from "../src/http/hooks.ts";
import { VM } from "../src/vm/core.ts";
import { MemoryProvider } from "../src/vfs/node/index.ts";
import {
  scheduleForceExit,
  shouldSkipVmTests,
  resolveKrunRunnerPath,
  getKrunRuntimeSkipReason,
} from "./helpers/vm-fixture.ts";

const timeoutMs = Number(process.env.WS_TIMEOUT ?? 120000);
const backendStartTimeoutMs = Math.max(
  1,
  Number(process.env.GONDOLIN_BACKEND_PARITY_START_TIMEOUT_MS ?? 30000),
);
const ingressFetchTimeoutMs = Math.max(
  100,
  Number(process.env.GONDOLIN_BACKEND_PARITY_INGRESS_FETCH_TIMEOUT_MS ?? 1500),
);
const requireKrun = process.env.GONDOLIN_REQUIRE_KRUN === "1";
const requireQemu = process.env.GONDOLIN_REQUIRE_QEMU !== "0";
const runIngressParity = process.env.GONDOLIN_BACKEND_PARITY_INGRESS === "1";

const ALL_BACKENDS = ["qemu", "krun"] as const;
type BackendName = (typeof ALL_BACKENDS)[number];

function resolveRequestedBackends(): BackendName[] {
  const raw = process.env.GONDOLIN_TEST_VM_BACKENDS?.trim();
  if (!raw) {
    return [...ALL_BACKENDS];
  }

  const parsed = raw
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part): part is BackendName =>
      (ALL_BACKENDS as readonly string[]).includes(part),
    );

  if (parsed.length > 0) {
    return parsed;
  }

  return [...ALL_BACKENDS];
}

const backends = resolveRequestedBackends();

function backendSandboxOptions(backend: BackendName) {
  if (backend === "krun") {
    return {
      vmm: "krun" as const,
      krunRunnerPath: resolveKrunRunnerPath() ?? undefined,
      console: "none" as const,
    };
  }
  return {
    vmm: "qemu" as const,
    console: "none" as const,
  };
}

let qemuRuntimeSkipCheck: Promise<string | false> | null = null;
const resize2fsSkipChecks = new Map<BackendName, Promise<string | false>>();

async function getQemuRuntimeSkipReason(): Promise<string | false> {
  if (!qemuRuntimeSkipCheck) {
    qemuRuntimeSkipCheck = (async () => {
      const vm = await VM.create({
        startTimeoutMs: backendStartTimeoutMs,
        sandbox: {
          vmm: "qemu",
          console: "none",
        },
      });

      try {
        await vm.start();
        const probe = await vm.exec(["/bin/sh", "-lc", "echo preflight-ok"]);
        if (probe.exitCode !== 0) {
          return `qemu runtime preflight exec failed (exit ${probe.exitCode})`;
        }
        return false;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return `qemu runtime unavailable: ${message}`;
      } finally {
        await vm.close();
      }
    })();
  }

  return await qemuRuntimeSkipCheck;
}

async function skipIfBackendUnavailable(
  t: test.TestContext,
  backend: BackendName,
): Promise<boolean> {
  if (shouldSkipVmTests()) {
    t.skip("hardware virtualization unavailable");
    return true;
  }

  if (backend === "qemu") {
    const qemuSkipReason = await getQemuRuntimeSkipReason();
    if (!qemuSkipReason) {
      return false;
    }
    if (requireQemu) {
      throw new Error(qemuSkipReason);
    }
    t.skip(qemuSkipReason);
    return true;
  }

  const krunSkipReason = await getKrunRuntimeSkipReason();
  if (!krunSkipReason) {
    return false;
  }

  if (requireKrun) {
    throw new Error(krunSkipReason);
  }

  t.skip(krunSkipReason);
  return true;
}

async function getResize2fsSkipReason(
  backend: BackendName,
): Promise<string | false> {
  let check = resize2fsSkipChecks.get(backend);
  if (!check) {
    check = (async () => {
      const vm = await VM.create({
        startTimeoutMs: backendStartTimeoutMs,
        sandbox: backendSandboxOptions(backend),
      });

      try {
        const probe = await vm.exec([
          "/bin/sh",
          "-lc",
          "command -v resize2fs >/dev/null 2>&1",
        ]);
        return probe.exitCode === 0
          ? false
          : "guest image does not include resize2fs";
      } finally {
        await vm.close();
      }
    })();
    resize2fsSkipChecks.set(backend, check);
  }
  return await check;
}

function hasSshClient(): boolean {
  try {
    execFileSync("ssh", ["-V"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const skipIfNoSshClient = !hasSshClient();

/** The host's first non-loopback IPv4 address, or null without one. */
function hostLanAddress(): string | null {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const addr of addrs ?? []) {
      if (addr.family === "IPv4" && !addr.internal) return addr.address;
    }
  }
  return null;
}

/**
 * An HTTP server on all host interfaces that counts the connections it gets,
 * for proving that a guest cannot reach the host's network.
 */
async function startCanaryServer(t: test.TestContext) {
  let connections = 0;
  const server = http.createServer((_req, res) => {
    res.end("canary\n");
  });
  server.on("connection", () => {
    connections += 1;
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "0.0.0.0", () => resolve());
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    port: (server.address() as AddressInfo).port,
    connections: () => connections,
  };
}

test.after(() => {
  scheduleForceExit();
});

for (const backend of backends) {
  test(`backend parity (${backend}): boot and vm.exec smoke`, {
    timeout: timeoutMs,
  }, async (t) => {
    if (await skipIfBackendUnavailable(t, backend)) return;

    const vm = await VM.create({
      startTimeoutMs: backendStartTimeoutMs,
      sandbox: backendSandboxOptions(backend),
    });

    t.after(async () => {
      await vm.close();
    });

    const result = await vm.exec("echo backend-ok");
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout.trim(), "backend-ok");
  });

  test(`backend parity (${backend}): rootfs size grows filesystem`, {
    timeout: timeoutMs,
  }, async (t) => {
    if (await skipIfBackendUnavailable(t, backend)) return;

    const resize2fsSkipReason = await getResize2fsSkipReason(backend);
    if (resize2fsSkipReason) {
      t.skip(resize2fsSkipReason);
      return;
    }

    const vm = await VM.create({
      startTimeoutMs: backendStartTimeoutMs,
      sandbox: backendSandboxOptions(backend),
      rootfs: { size: "768M" },
    });

    t.after(async () => {
      await vm.close();
    });

    const result = await vm.exec([
      "/bin/sh",
      "-lc",
      "df -k / | awk 'NR == 2 { print $2 }'",
    ]);
    assert.equal(result.exitCode, 0, result.stderr);

    const sizeKb = Number(result.stdout.trim());
    assert.ok(
      Number.isFinite(sizeKb) && sizeKb >= 700 * 1024,
      `expected rootfs >= 700MiB, got ${result.stdout.trim()} KiB`,
    );
  });

  test(`backend parity (${backend}): vfs mount is ready and serves guest reads`, {
    timeout: timeoutMs,
  }, async (t) => {
    if (await skipIfBackendUnavailable(t, backend)) return;

    const provider = new MemoryProvider();
    const hostFile = await provider.open("/from-host.txt", "w+");
    await hostFile.writeFile("vfs-ok");
    await hostFile.close();

    const vm = await VM.create({
      startTimeoutMs: backendStartTimeoutMs,
      sandbox: backendSandboxOptions(backend),
      vfs: {
        mounts: {
          "/": provider,
        },
      },
    });

    t.after(async () => {
      await vm.close();
    });

    await vm.start();
    const result = await vm.exec(["/bin/sh", "-lc", "cat /data/from-host.txt"]);
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout.trim(), "vfs-ok");
  });

  test(`backend parity (${backend}): network egress request is mediated via httpHooks`, {
    timeout: timeoutMs,
  }, async (t) => {
    if (await skipIfBackendUnavailable(t, backend)) return;

    const vm = await VM.create({
      startTimeoutMs: backendStartTimeoutMs,
      sandbox: backendSandboxOptions(backend),
      httpHooks: {
        onRequest: () => new Response("network-ok\n", { status: 200 }),
      },
    });

    t.after(async () => {
      await vm.close();
    });

    const result = await vm.exec([
      "/bin/sh",
      "-lc",
      "curl -fsS http://example.com/ || wget -qO- http://example.com/",
    ]);

    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout.trim(), "network-ok");
  });

  // krun regression: libkrun's implicit vsock with TSI turned the guest's
  // inet sockets into unmediated host sockets when no network device was added
  test(`backend parity (${backend}): netEnabled false gives the guest no network`, {
    timeout: timeoutMs,
  }, async (t) => {
    if (await skipIfBackendUnavailable(t, backend)) return;
    // without a LAN address only the vsock assertion is meaningful (a
    // TEST-NET address never reaches the canary)
    const lan = hostLanAddress() ?? "203.0.113.1";
    const canary = await startCanaryServer(t);

    const vm = await VM.create({
      startTimeoutMs: backendStartTimeoutMs,
      sandbox: { ...backendSandboxOptions(backend), netEnabled: false },
    });

    t.after(async () => {
      await vm.close();
    });

    const result = await vm.exec([
      "/bin/sh",
      "-c",
      `ip -o link | cut -d: -f2 | tr -d ' ' | tr '\\n' ' '; echo; curl -sS -m 5 -o /dev/null -w 'canary %{http_code}\\n' http://${lan}:${canary.port}/ 2>&1; echo "exit $?"; echo "virtio: $(cat /sys/bus/virtio/devices/*/device | tr '\\n' ' ')"`,
    ]);
    const lines = result.stdout.trim().split("\n");
    assert.equal(lines[0]?.trim(), "lo", result.stdout);
    // virtio device id 0x0013: vsock, the device libkrun's TSI rides on
    // (0x0002, the root disk, shows the listing worked)
    assert.match(result.stdout, /0x0002/, result.stdout);
    assert.doesNotMatch(result.stdout, /0x0013/, result.stdout);
    assert.match(result.stdout, /canary 000/, result.stdout);
    assert.doesNotMatch(result.stdout, /exit 0/, result.stdout);
    assert.equal(canary.connections(), 0, "guest reached the host's network");
  });

  // policy smoke next to the network device (libkrun never added TSI
  // there); also checks that no vsock device appears
  test(`backend parity (${backend}): denied hosts stay denied next to the network device`, {
    timeout: timeoutMs,
  }, async (t) => {
    if (await skipIfBackendUnavailable(t, backend)) return;
    // without a LAN address the policy still refuses a TEST-NET address,
    // and the vsock assertion holds
    const lan = hostLanAddress() ?? "203.0.113.1";
    const canary = await startCanaryServer(t);
    const { httpHooks, env } = createHttpHooks({ allowedHosts: [] });

    const vm = await VM.create({
      startTimeoutMs: backendStartTimeoutMs,
      sandbox: backendSandboxOptions(backend),
      httpHooks,
      env,
    });

    t.after(async () => {
      await vm.close();
    });

    const result = await vm.exec([
      "/bin/sh",
      "-c",
      `curl -sS -m 5 -o /dev/null -w 'canary %{http_code}\\n' http://${lan}:${canary.port}/ 2>&1; echo "virtio: $(cat /sys/bus/virtio/devices/*/device | tr '\\n' ' ')"`,
    ]);
    assert.match(result.stdout, /canary 403/, result.stdout);
    assert.match(result.stdout, /0x0002/, result.stdout);
    assert.doesNotMatch(result.stdout, /0x0013/, result.stdout);
    assert.equal(canary.connections(), 0, "guest bypassed the network policy");
  });

  test(`backend parity (${backend}): enableSsh smoke`, {
    skip: skipIfNoSshClient && "host ssh client unavailable",
    timeout: timeoutMs,
  }, async (t) => {
    if (await skipIfBackendUnavailable(t, backend)) return;

    const vm = await VM.create({
      startTimeoutMs: backendStartTimeoutMs,
      sandbox: backendSandboxOptions(backend),
    });

    t.after(async () => {
      await vm.close();
    });

    await vm.start();

    const probe = await vm.exec([
      "sh",
      "-c",
      "command -v sshd >/dev/null 2>&1 && command -v sandboxssh >/dev/null 2>&1 && ps | grep -q '[s]andboxssh'",
    ]);
    if (probe.exitCode !== 0) {
      t.skip(
        "guest image does not include sshd/sandboxssh or sandboxssh is not running",
      );
      return;
    }

    const access = await vm.enableSsh();
    t.after(async () => {
      await access.close();
    });

    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(
        "ssh",
        [
          "-p",
          String(access.port),
          "-i",
          access.identityFile,
          "-o",
          "StrictHostKeyChecking=no",
          "-o",
          "UserKnownHostsFile=/dev/null",
          "-o",
          "BatchMode=yes",
          "-o",
          "ConnectTimeout=5",
          "-o",
          "IdentitiesOnly=yes",
          "-o",
          "ForwardAgent=no",
          "-o",
          "ClearAllForwardings=yes",
          "-o",
          "LogLevel=ERROR",
          `${access.user}@${access.host}`,
          "echo",
          "ssh-ok",
        ],
        { timeout: 20000 },
        (err, stdout) => {
          if (err) reject(err);
          else resolve(stdout);
        },
      );
    });

    assert.equal(stdout.trim(), "ssh-ok");
  });

  test(`backend parity (${backend}): enableIngress smoke`, {
    skip:
      !runIngressParity &&
      "set GONDOLIN_BACKEND_PARITY_INGRESS=1 to enable ingress parity smoke",
    timeout: timeoutMs,
  }, async (t) => {
    if (await skipIfBackendUnavailable(t, backend)) return;

    const vm = await VM.create({
      startTimeoutMs: backendStartTimeoutMs,
      sandbox: backendSandboxOptions(backend),
    });

    // Single teardown hook so ordering is explicit: the ingress listener must
    // be closed before the vm, and nothing may touch the vm after close().
    let access: Awaited<ReturnType<VM["enableIngress"]>> | null = null;
    t.after(async () => {
      if (access) {
        await access.close();
      }
      await vm.close();
    });

    await vm.start();

    // Alpine's busybox does not ship the httpd applet, so prefer python3.
    const serverProbe = await vm.exec([
      "/bin/sh",
      "-lc",
      [
        "if command -v python3 >/dev/null 2>&1; then echo python3;",
        "elif busybox --list 2>/dev/null | grep -qx httpd; then echo busybox;",
        "else exit 1; fi",
      ].join(" "),
    ]);
    const serverKind = serverProbe.stdout.trim();
    if (serverProbe.exitCode !== 0 || !serverKind) {
      t.skip("guest image does not include a supported local HTTP server");
      return;
    }

    const launchCommand =
      serverKind === "python3"
        ? "python3 -m http.server 18080 --bind 127.0.0.1 --directory /tmp/ingress-www"
        : "busybox httpd -f -p 127.0.0.1:18080 -h /tmp/ingress-www";

    const launch = await vm.exec([
      "/bin/sh",
      "-lc",
      [
        "mkdir -p /tmp/ingress-www",
        "printf ingress-ok > /tmp/ingress-www/index.html",
        `${launchCommand} >/tmp/ingress-httpd.log 2>&1 &`,
      ].join("; "),
    ]);
    assert.equal(
      launch.exitCode,
      0,
      launch.stderr || "failed to launch ingress httpd",
    );

    // Wait until the guest server answers locally so failures below are
    // attributable to the ingress path rather than server startup.
    const ready = await vm.exec([
      "/bin/sh",
      "-lc",
      [
        "for i in $(seq 1 100); do",
        "  if wget -qO- http://127.0.0.1:18080/ 2>/dev/null | grep -q ingress-ok; then exit 0; fi;",
        "  sleep 0.1;",
        "done;",
        "cat /tmp/ingress-httpd.log >&2; exit 1",
      ].join(" "),
    ]);
    assert.equal(
      ready.exitCode,
      0,
      `guest http server did not become ready: ${ready.stderr}`,
    );

    vm.setIngressRoutes([{ prefix: "/", port: 18080, stripPrefix: true }]);
    access = await vm.enableIngress();

    let status = 0;
    let body = "";
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        const response = await fetch(new URL("/", access.url), {
          signal: AbortSignal.timeout(ingressFetchTimeoutMs),
        });
        status = response.status;
        body = await response.text();
        if (status === 200 && body.includes("ingress-ok")) {
          break;
        }
      } catch (error) {
        // ingress gateway may still be starting
        lastError = error;
      }
      await delay(50);
    }

    assert.equal(
      status,
      200,
      `ingress proxy path failed (status=${status}, body=${JSON.stringify(body.slice(0, 200))}, error=${String(lastError)})`,
    );
    assert.match(body, /ingress-ok/);
  });
}
