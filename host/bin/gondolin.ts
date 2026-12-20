#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

import { VmCheckpoint } from "../src/checkpoint.ts";
import { gondolinCacheDir } from "../src/cache.ts";
import {
  inferDiskFormatFromPath,
  parseDiskSizeToBytes,
} from "../src/vm/disk.ts";
import { GUEST_SYNC_SCRIPT, VM } from "../src/vm/core.ts";
import {
  nativeDaemonCommand,
  resolveNativeBinary,
} from "../src/native/binary.ts";
import type { VirtualProvider } from "../src/vfs/node/index.ts";
import { RealFSProvider } from "../src/vfs/node/index.ts";
import { nativeMounts } from "../src/native/vfs.ts";
import { ReadonlyProvider } from "../src/vfs/readonly.ts";
import { createHttpHooks } from "../src/http/hooks.ts";
import {
  createDjsHooks,
  djsHooksOptionsFromFile,
} from "../src/http/djs-hooks.ts";
import type { HttpHooks } from "../src/net/types.ts";
import { suggestHostsForSecret } from "../src/secret-host-suggestions.ts";
import {
  ensureTrufflehogBinary,
  getTrufflehogStatus,
} from "../src/build/trufflehog.ts";
import { attachTty } from "../src/utils/tty-attach.ts";
import { STDIN_HIGH_WATER_BYTES } from "../src/exec.ts";
import { type ServeConfig, parseServeConfig } from "../src/serve-config.ts";
import {
  getDefaultBuildConfig,
  serializeBuildConfig,
  parseBuildConfig,
  type BuildConfig,
} from "../src/build/config.ts";
import { buildAssets, verifyAssets } from "../src/build/index.ts";
import {
  alpineBuildCacheDirectory,
  inspectAlpineBuildCache,
  removeAlpineBuildCache,
  updateAlpineBuildCache,
} from "../src/build/cache.ts";
import { loadAssetManifest } from "../src/assets.ts";
import {
  ensureImageSelector,
  importImageFromDirectory,
  listImageRefs,
  listUntaggedImages,
  setImageRef,
  tagImage,
  removeImage,
  removeUntaggedImages,
  removeAllImages,
  type ImageArch,
} from "../src/images.ts";
import {
  connectToSession,
  findSession,
  gcSessions,
  getSession,
  sessionSocketFeatures,
  listSessions,
} from "../src/session-registry.ts";
import {
  decodeOutputFrame,
  type ServerMessage,
  type SnapshotResponseMessage,
} from "../src/sandbox/control-protocol.ts";
import { errorMessage } from "../src/utils/error.ts";

type Command = {
  cmd: string;
  argv: string[];
  env: string[];
  cwd?: string;
  id: number;
};

type ExecArgs = {
  sock?: string;
  /** stream this process's stdin to the command (socket mode, one command) */
  stdin?: boolean;
  commands: Command[];
  common: CommonOptions;
};

function getDefaultInteractiveShellCommand(): string[] {
  return [
    "/bin/sh",
    "-lc",
    "if command -v bash >/dev/null 2>&1; then exec bash -i; else exec /bin/sh -i; fi",
  ];
}

function checkpointBaseDir(): string {
  return process.env.GONDOLIN_CHECKPOINT_DIR ?? gondolinCacheDir("checkpoints");
}

function sanitizeCheckpointName(name: string): string {
  const trimmed = name.trim();
  const safe = trimmed
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return safe.length > 0 ? safe : "snapshot";
}

function resolveSnapshotPath(args: { output?: string; name?: string }): string {
  if (args.output) {
    return path.resolve(args.output);
  }

  const checkpointDir = checkpointBaseDir();
  const stem = args.name ? sanitizeCheckpointName(args.name) : randomUUID();
  return path.resolve(checkpointDir, `${stem}.qcow2`);
}

/** Device and inode of `file` (`dev:ino`), or null when it does not exist */
function fileIdentity(file: string): string | null {
  try {
    const st = fs.statSync(file);
    return `${st.dev}:${st.ino}`;
  } catch {
    return null;
  }
}

/**
 * Waits for a complete checkpoint at `checkpointPath` that is not the file
 * that was there before the request (`before`, from {@link fileIdentity}):
 * exports rename a new file over the path, so an older checkpoint left in
 * place proves nothing.
 */
async function waitForCheckpointReady(
  checkpointPath: string,
  before: string | null,
  timeoutMs = 2000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const identity = fileIdentity(checkpointPath);
    if (identity !== null && identity !== before) {
      try {
        VmCheckpoint.load(checkpointPath);
        return true;
      } catch {
        // keep polling
      }
    }
    if (Date.now() >= deadline) return false;
    await delay(50);
  }
}

function resolveResumeCheckpoint(resume: string): string {
  const value = resume.trim();
  if (!value) {
    throw new Error("--resume requires a non-empty checkpoint id or path");
  }

  const resolvedPath = path.resolve(value);
  if (fs.existsSync(resolvedPath)) {
    return resolvedPath;
  }

  if (value.includes(path.sep) || value.includes("/") || value.includes("\\")) {
    throw new Error(`checkpoint not found: ${value}`);
  }

  const dir = checkpointBaseDir();
  if (!fs.existsSync(dir)) {
    throw new Error(`checkpoint not found: ${value}`);
  }

  const normalized = value.endsWith(".qcow2") ? value.slice(0, -6) : value;
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".qcow2"))
    .map((entry) => entry.name);

  const matches = entries.filter((file) => {
    const stem = file.slice(0, -6);
    return stem === normalized || stem.startsWith(normalized);
  });

  if (matches.length === 0) {
    throw new Error(`checkpoint not found: ${value}`);
  }

  if (matches.length > 1) {
    throw new Error(
      `ambiguous checkpoint id '${value}' matches ${matches.length} snapshots:\n` +
        matches.map((file) => `  ${file.slice(0, -6)}`).join("\n"),
    );
  }

  return path.join(dir, matches[0]!);
}

function renderCliError(err: unknown) {
  const code = (err as any)?.code;
  const binary = (err as any)?.path;

  if (code === "ENOENT" && typeof binary === "string") {
    if (binary.includes("qemu")) {
      console.error(`Error: QEMU binary '${binary}' not found.`);
      console.error("Please install QEMU to run the sandbox.");
      if (process.platform === "darwin") {
        console.error("  brew install qemu");
      } else {
        // Debian/Ubuntu package the aarch64 and x86_64 emulators separately
        const pkg = binary.includes("x86_64")
          ? "qemu-system-x86"
          : "qemu-system-arm";
        console.error(
          `  sudo apt install ${pkg} (Debian/Ubuntu, or equivalent for your distro)`,
        );
      }
      return;
    }

    if (binary.includes("krun-runner") || binary.includes("libkrun")) {
      console.error(`Error: krun runner binary '${binary}' not found.`);
      console.error(
        "Build/install gondolin-krun-runner (auto-detected from local build or runner package) or set sandbox.krunRunnerPath / GONDOLIN_KRUN_RUNNER.",
      );
      return;
    }
  }

  const message = errorMessage(err);
  console.error(message);
}

function usage() {
  console.log("Usage: gondolin [engine options] <command> [options]");
  console.log("Commands:");
  console.log(
    "  exec         Run a command via a session IPC socket or in-process VM",
  );
  console.log(
    "  bash         Start an interactive shell session in the VM (bash -> sh fallback)",
  );
  console.log(
    "  serve        Keep a VM running without a terminal (JSON configuration)",
  );
  console.log("  list         List running VM sessions");
  console.log("  attach       Attach to a running VM session");
  console.log("  snapshot     Snapshot a running VM session");
  console.log(
    "  build        Build custom guest assets (kernel, initramfs, rootfs)",
  );
  console.log("  image        Manage local image refs and objects");
  console.log("  tools        Inspect/download managed helper tools");
  console.log("  help         Show this help");
  console.log(
    "  version      Print the package version and the gondolind it would use (also --version)",
  );
  console.log("\nEngine options (before the command):");
  console.log(
    "  --engine native|auto     Host engine; both select the native engine (gondolind), kept for compatibility",
  );
  console.log(
    "  --native-command CMD     Start gondolind with CMD (e.g. 'ssh host gondolind')",
  );
  console.log(
    "  --remote                 gondolind runs on another machine (no shared files)",
  );
  console.log("\nRun gondolin <command> --help for command-specific flags.");
}

function bashUsage() {
  console.log("Usage: gondolin bash [options] [-- COMMAND [ARGS...]]");
  console.log();
  console.log(
    "Start an interactive shell session in the sandbox (bash -> sh fallback).",
  );
  console.log("Press Ctrl-] to detach and force-close the session locally.");
  console.log();
  console.log("Command Options:");
  console.log(
    "  --                              Everything after -- is treated as command + args",
  );
  console.log(
    "  --cwd PATH                      Working directory for the command",
  );
  console.log(
    "  --env KEY=VALUE                 Set environment variable (can repeat)",
  );
  console.log(
    "  --resume ID_OR_PATH             Resume from a snapshot ID or .qcow2 path",
  );
  console.log(
    "  --image IMAGE                   Guest image selector (asset dir, build id, or name:tag)",
  );
  console.log(
    "  --vmm BACKEND                   VM backend: qemu|krun|firecracker (default: krun when usable, else qemu)",
  );
  console.log(
    "  --rootfs-size SIZE              Ensure rootfs virtual disk is at least SIZE",
  );
  console.log();
  console.log("VFS Options:");
  console.log(
    "  --mount-hostfs HOST:GUEST[:ro]  Mount host directory at guest path",
  );
  console.log(
    "                                  Append :ro for read-only mount",
  );
  console.log(
    "  --mount-memfs PATH              Create memory-backed mount at path",
  );
  console.log();
  console.log("Network Options:");
  console.log(
    "  --allow-host HOST               Allow HTTP requests to host (can repeat)",
  );
  console.log(
    "  --hooks-script FILE             Tier-2 hook policy (.js script, .mjs module, .ts TypeScript)",
  );
  console.log("  --host-secret NAME[=VALUE] | NAME@HOST[,HOST...][=VALUE]");
  console.log(
    "                                  Add secret with explicit hosts or discover suggestions",
  );
  console.log(
    "                                  If =VALUE is omitted, reads from $NAME",
  );
  console.log(
    "  --secret-marker-env NAME        Guest env var with the secret marker ($NAME.foo = secret FOO;",
  );
  console.log(
    "                                  default: GONDOLIN_SECRET, empty = not exposed)",
  );
  console.log(
    "  --dns MODE                      DNS mode: synthetic|trusted|open (default: synthetic)",
  );
  console.log(
    "  --dns-trusted-server IP         Trusted resolver IPv4 (repeatable; trusted mode)",
  );
  console.log(
    "  --dns-synthetic-host-mapping M  Synthetic DNS mapping: single|per-host",
  );
  console.log(
    "  --tcp-map SPEC                  Map guest HOST[:PORT] to upstream HOST:PORT",
  );
  console.log(
    "                                  Format: GUEST_HOST[:PORT]=UPSTREAM_HOST:PORT",
  );
  console.log(
    "  --ssh-allow-host HOST[:PORT]     Allow outbound SSH to host (repeatable; default port: 22)",
  );
  console.log(
    "  --ssh-agent [SOCK]              Use ssh-agent for host-side SSH auth (defaults to $SSH_AUTH_SOCK)",
  );
  console.log(
    "  --ssh-known-hosts PATH          OpenSSH known_hosts file for upstream verification (repeatable)",
  );
  console.log(
    "  --ssh-credential SPEC           Host-side SSH key (HOST[:PORT]=PATH or USER@HOST[:PORT]=PATH)",
  );
  console.log(
    "                                  Optional: append ,passphrase-env=ENV or ,passphrase=...",
  );
  console.log(
    "  --disable-websockets            Disable WebSocket upgrades (egress + ingress)",
  );
  console.log(
    "  --print-configure               Print the native engine's session configuration (JSON) and exit",
  );
  console.log();
  console.log("Ingress:");
  console.log(
    "  --listen [HOST:PORT]            Start host ingress gateway (default: 127.0.0.1:0)",
  );
  console.log();
  console.log("Debugging:");
  console.log(
    "  --ssh                           Enable SSH access via a localhost port forward",
  );
  console.log("  --ssh-user USER                 SSH username (default: root)");
  console.log(
    "  --ssh-port PORT                 Local listen port (default: 0 = ephemeral)",
  );
  console.log(
    "  --ssh-listen HOST               Local listen host (default: 127.0.0.1)",
  );
  console.log();
  console.log("Examples:");
  console.log("  gondolin bash --mount-hostfs /home/user/project:/workspace");
  console.log(
    "  gondolin bash --mount-hostfs /data:/data:ro --mount-memfs /tmp",
  );
  console.log("  gondolin bash --allow-host api.github.com");
  console.log("  gondolin bash --host-secret GITHUB_TOKEN@api.github.com");
  console.log("  gondolin bash --cwd /workspace -- claude");
  console.log("  gondolin bash --listen");
  console.log("  gondolin bash --listen 127.0.0.1:3000");
  console.log("  gondolin bash --resume 4a8f2b0c");
  console.log("  gondolin bash --resume /tmp/my-snapshot.qcow2");
  console.log("  gondolin bash --vmm krun");
  console.log("  gondolin bash --ssh");
}

function listUsage() {
  console.log("Usage: gondolin list [options]");
  console.log();
  console.log("List active VM sessions registered in the local cache.");
  console.log();
  console.log("Options:");
  console.log("  --all        Show stale/dead sessions too");
  console.log("  --help, -h   Show this help");
}

function attachUsage() {
  console.log(
    "Usage: gondolin attach <SESSION_ID> [options] [-- COMMAND [ARGS...]]",
  );
  console.log();
  console.log(
    "Attach to an already-running VM and run an interactive command.",
  );
  console.log(
    "Press Ctrl-] to leave: the attached command is hung up, the VM keeps running.",
  );
  console.log();
  console.log("Options:");
  console.log("  --cwd PATH      Working directory for the command");
  console.log("  --env KEY=VALUE Set environment variable (repeatable)");
  console.log("  --help, -h      Show this help");
  console.log();
  console.log("Default command: bash -i (fallback: /bin/sh -i)");
}

function snapshotUsage() {
  console.log("Usage: gondolin snapshot <SESSION_ID> [options]");
  console.log();
  console.log("Create a disk snapshot of a running VM session and stop it.");
  console.log();
  console.log("Options:");
  console.log(
    "  --output PATH   Absolute or relative path for the snapshot .qcow2 file",
  );
  console.log("  --name NAME     Snapshot name (default output path only)");
  console.log("  --help, -h      Show this help");
}

function execUsage() {
  console.log("Usage:");
  console.log("  gondolin exec --sock PATH|ID -- CMD [ARGS...]");
  console.log(
    "  gondolin exec --sock PATH|ID --cmd CMD [--arg ARG] [--env KEY=VALUE] [--cwd PATH] [--cmd CMD ...]",
  );
  console.log(
    "  gondolin exec [options] -- CMD [ARGS...]  (in-process VM mode, no --sock)",
  );
  console.log();
  console.log(
    "  --sock PATH|ID uses a Gondolin session IPC socket path or session id.",
  );
  console.log(
    "  --stdin        streams stdin to the command (with --sock, one command).",
  );
  console.log(
    "  The command is hung up (stdin closed, SIGHUP, later SIGKILL) when this process goes away.",
  );
  console.log("Use -- to pass a command and its arguments directly.");
  console.log("Arguments apply to the most recent --cmd.");
  console.log();
  console.log("VFS Options (VM mode only):");
  console.log(
    "  --mount-hostfs HOST:GUEST[:ro]  Mount host directory at guest path",
  );
  console.log(
    "  --mount-memfs PATH              Create memory-backed mount at path",
  );
  console.log(
    "  --image IMAGE                   Guest image selector (asset dir, build id, or name:tag)",
  );
  console.log(
    "  --vmm BACKEND                   VM backend: qemu|krun|firecracker (default: krun when usable, else qemu)",
  );
  console.log(
    "  --rootfs-size SIZE              Ensure rootfs virtual disk is at least SIZE",
  );
  console.log();
  console.log("Network Options (VM mode only):");
  console.log("  --allow-host HOST               Allow HTTP requests to host");
  console.log(
    "  --hooks-script FILE             Tier-2 hook policy (.js script, .mjs module, .ts TypeScript)",
  );
  console.log("  --host-secret NAME[=VALUE] | NAME@HOST[,HOST...][=VALUE]");
  console.log(
    "                                  Add secret with explicit hosts or discover suggestions",
  );
  console.log(
    "  --secret-marker-env NAME        Guest env var with the secret marker ($NAME.foo = secret FOO;",
  );
  console.log(
    "                                  default: GONDOLIN_SECRET, empty = not exposed)",
  );
  console.log(
    "  --dns MODE                      DNS mode: synthetic|trusted|open (default: synthetic)",
  );
  console.log(
    "  --dns-trusted-server IP         Trusted resolver IPv4 (repeatable; trusted mode)",
  );
  console.log(
    "  --dns-synthetic-host-mapping M  Synthetic DNS mapping: single|per-host",
  );
  console.log(
    "  --tcp-map SPEC                  Map guest HOST[:PORT] to upstream HOST:PORT",
  );
  console.log(
    "                                  Format: GUEST_HOST[:PORT]=UPSTREAM_HOST:PORT",
  );
  console.log(
    "  --ssh-allow-host HOST[:PORT]     Allow outbound SSH to host (repeatable; default port: 22)",
  );
  console.log(
    "  --ssh-agent [SOCK]              Use ssh-agent for host-side SSH auth (defaults to $SSH_AUTH_SOCK)",
  );
  console.log(
    "  --ssh-known-hosts PATH          OpenSSH known_hosts file for upstream verification (repeatable)",
  );
  console.log(
    "  --ssh-credential SPEC           Host-side SSH key (HOST[:PORT]=PATH or USER@HOST[:PORT]=PATH)",
  );
  console.log(
    "                                  Optional: append ,passphrase-env=ENV or ,passphrase=...",
  );
  console.log(
    "  --disable-websockets            Disable WebSocket upgrades (egress + ingress)",
  );
  console.log(
    "  --print-configure               Print the native engine's session configuration (JSON) and exit",
  );
}

type MountSpec = {
  hostPath: string;
  guestPath: string;
  readonly: boolean;
};

type SecretSpec = {
  name: string;
  value: string;
  hosts: string[];
};

type SshCredentialSpec = {
  host: string;
  username?: string;
  keyPath: string;
  /** private key passphrase (optional) */
  passphrase?: string;
};

type CommonOptions = {
  mounts: MountSpec[];
  memoryMounts: string[];
  allowedHosts: string[];
  secrets: SecretSpec[];

  /** guest env var exposing the shared secret marker (empty = not exposed) */
  secretMarkerEnv?: string;

  /** tier-2 hook policy file (`createDjsHooks`) */
  hooksScript?: string;

  /** image selector (asset dir, build id, or name:tag) */
  image?: string;

  /** vm backend selection */
  vmm?: "qemu" | "krun" | "firecracker";

  /** minimum rootfs virtual disk size */
  rootfsSize?: string;

  /** disable WebSocket upgrades (both egress and ingress) */
  disableWebSockets?: boolean;

  /** dns mode (synthetic|trusted|open) */
  dnsMode?: "synthetic" | "trusted" | "open";

  /** trusted dns server ipv4 addresses */
  dnsTrustedServers: string[];

  /** synthetic dns hostname mapping mode */
  dnsSyntheticHostMapping?: "single" | "per-host";

  /** guest host[:port] -> upstream host:port tcp mappings */
  tcpHostMappings: Record<string, string>;

  /** allowed ssh host patterns for outbound ssh */
  sshAllowedHosts: string[];

  /** ssh-agent socket path (defaults to $SSH_AUTH_SOCK) */
  sshAgent?: string;

  /** OpenSSH known_hosts file paths for upstream host key verification */
  sshKnownHostsFiles: string[];

  /** ssh credentials for host-side proxy auth */
  sshCredentials: SshCredentialSpec[];

  /** print the native engine's configure payload instead of starting a VM */
  printConfigure?: boolean;

  /** an empty `allowedHosts` allows no host instead of every host (`serve`) */
  denyUnlistedHosts?: boolean;

  /** enable ssh (bash command only) */
  ssh?: boolean;
  /** ssh user (bash command only) */
  sshUser?: string;
  /** local ssh listen port (bash command only) */
  sshPort?: number;
  /** local ssh listen host (bash command only) */
  sshListen?: string;
};

function parseMount(spec: string): MountSpec {
  const parts = spec.split(":");
  if (parts.length < 2) {
    throw new Error(`Invalid mount format: ${spec} (expected HOST:GUEST[:ro])`);
  }

  // Handle Windows paths like C:\path by checking if the second part looks like a path
  let hostPath: string;
  let rest: string[];

  // Check if this looks like a Windows drive letter (single letter followed by nothing before the colon)
  if (
    parts[0].length === 1 &&
    /^[a-zA-Z]$/.test(parts[0]) &&
    parts.length >= 3
  ) {
    hostPath = `${parts[0]}:${parts[1]}`;
    rest = parts.slice(2);
  } else {
    hostPath = parts[0];
    rest = parts.slice(1);
  }

  if (rest.length === 0) {
    throw new Error(`Invalid mount format: ${spec} (missing guest path)`);
  }

  // Similar check for guest path (though unlikely to be Windows in a VM)
  let guestPath: string;
  let options: string[];

  if (rest[0].length === 1 && /^[a-zA-Z]$/.test(rest[0]) && rest.length >= 2) {
    guestPath = `${rest[0]}:${rest[1]}`;
    options = rest.slice(2);
  } else {
    guestPath = rest[0];
    options = rest.slice(1);
  }

  const readonly = options.includes("ro");

  return { hostPath, guestPath, readonly };
}

function parseHostSecret(spec: string): SecretSpec {
  // Formats:
  //   NAME
  //   NAME=VALUE
  //   NAME@HOST[,HOST...]
  //   NAME@HOST[,HOST...]=VALUE
  const atIndex = spec.indexOf("@");

  if (atIndex === -1) {
    const eqIndex = spec.indexOf("=");
    const name = (eqIndex === -1 ? spec : spec.slice(0, eqIndex)).trim();
    if (!name) {
      throw new Error(`Invalid host-secret format: ${spec} (empty name)`);
    }

    const value = eqIndex === -1 ? process.env[name] : spec.slice(eqIndex + 1);
    if (value === undefined) {
      throw new Error(`Environment variable ${name} not set for host-secret`);
    }

    return { name, value, hosts: [] };
  }

  const name = spec.slice(0, atIndex);
  if (!name) {
    throw new Error(`Invalid host-secret format: ${spec} (empty name)`);
  }

  const afterAt = spec.slice(atIndex + 1);
  const eqIndex = afterAt.indexOf("=");

  let hostsStr: string;
  let value: string;

  if (eqIndex === -1) {
    hostsStr = afterAt;
    const envValue = process.env[name];
    if (envValue === undefined) {
      throw new Error(`Environment variable ${name} not set for host-secret`);
    }
    value = envValue;
  } else {
    hostsStr = afterAt.slice(0, eqIndex);
    value = afterAt.slice(eqIndex + 1);
  }

  const hosts = hostsStr.split(",").filter(Boolean);
  if (hosts.length === 0) {
    throw new Error(`Invalid host-secret format: ${spec} (no hosts specified)`);
  }

  return { name, value, hosts };
}

async function promptForSuggestedSecretHosts(
  secret: SecretSpec,
  suggestions: Array<{
    host: string;
    file: string;
    line: number;
    snippet: string;
    count: number;
  }>,
): Promise<string[]> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new Error(
      `Suggested hosts were found for ${secret.name}, but interactive confirmation requires a TTY. Re-run with --host-secret ${secret.name}@HOST[,HOST...]`,
    );
  }

  process.stderr.write(`Suggested hosts for ${secret.name}:\n`);
  suggestions.forEach((suggestion, index) => {
    process.stderr.write(
      `  [${index + 1}] ${suggestion.host}  (${suggestion.file}:${suggestion.line}, hits=${suggestion.count})\n`,
    );
    if (suggestion.snippet) {
      process.stderr.write(`      ${suggestion.snippet}\n`);
    }
  });

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  try {
    const answer = (
      await rl.question(
        "Accept all suggested hosts? [Y/n] (or enter comma-separated numbers): ",
      )
    )
      .trim()
      .toLowerCase();

    if (!answer || answer === "y" || answer === "yes" || answer === "a") {
      return suggestions.map((suggestion) => suggestion.host);
    }
    if (answer === "n" || answer === "no") {
      return [];
    }

    const indexes = answer
      .split(",")
      .map((part) => Number(part.trim()))
      .filter((value) => Number.isInteger(value));
    if (indexes.length === 0) {
      return [];
    }

    const selected = new Set<string>();
    for (const index of indexes) {
      const suggestion = suggestions[index - 1];
      if (!suggestion) {
        return [];
      }
      selected.add(suggestion.host);
    }
    return [...selected];
  } finally {
    rl.close();
  }
}

async function resolveSecretHosts(
  secrets: SecretSpec[],
): Promise<SecretSpec[]> {
  const resolved: SecretSpec[] = [];

  for (const secret of secrets) {
    if (secret.hosts.length > 0) {
      resolved.push(secret);
      continue;
    }

    process.stderr.write(
      `Discovering suggested hosts for secret ${secret.name} with trufflehog...\n`,
    );
    const suggestions = await suggestHostsForSecret({
      secretValue: secret.value,
    });

    if (suggestions.length === 0) {
      throw new Error(
        `No suggested hosts were found for secret ${secret.name}. Provide hosts explicitly with --host-secret ${secret.name}@HOST[,HOST...]`,
      );
    }

    const acceptedHosts = await promptForSuggestedSecretHosts(
      secret,
      suggestions,
    );
    if (acceptedHosts.length === 0) {
      throw new Error(
        `No hosts were accepted for secret ${secret.name}. Re-run with --host-secret ${secret.name}@HOST[,HOST...]`,
      );
    }

    resolved.push({
      ...secret,
      hosts: acceptedHosts,
    });
  }

  return resolved;
}

function parseSshCredential(spec: string): SshCredentialSpec {
  // Format:
  //   HOST=KEY_PATH[,passphrase=...][,passphrase-env=ENV]
  //   USER@HOST=KEY_PATH[,passphrase=...][,passphrase-env=ENV]
  //
  // Prefer passphrase-env to avoid leaking secrets into shell history.
  const eq = spec.indexOf("=");
  if (eq === -1) {
    throw new Error(
      `Invalid --ssh-credential format: ${spec} (expected HOST=KEY_PATH)`,
    );
  }

  const left = spec.slice(0, eq).trim();
  const right = spec.slice(eq + 1).trim();
  if (!left || !right) {
    throw new Error(
      `Invalid --ssh-credential format: ${spec} (expected HOST=KEY_PATH)`,
    );
  }

  const [keyPathRaw, ...opts] = right.split(",");
  const keyPath = keyPathRaw.trim();
  if (!keyPath) {
    throw new Error(
      `Invalid --ssh-credential format: ${spec} (missing KEY_PATH)`,
    );
  }

  let passphrase: string | undefined;
  let passphraseEnv: string | undefined;

  for (const optRaw of opts) {
    const opt = optRaw.trim();
    if (!opt) continue;

    if (opt.startsWith("passphrase-env=")) {
      passphraseEnv = opt.slice("passphrase-env=".length);
      if (!passphraseEnv) {
        throw new Error(
          `Invalid --ssh-credential option: ${opt} (missing env var name)`,
        );
      }
      continue;
    }

    if (opt === "passphrase-ask") {
      throw new Error(
        `Invalid --ssh-credential option: ${opt} (interactive prompting is not supported; use passphrase-env=ENV)`,
      );
    }

    if (opt.startsWith("passphrase=")) {
      passphrase = opt.slice("passphrase=".length);
      continue;
    }

    throw new Error(`Invalid --ssh-credential option: ${opt}`);
  }

  if (passphraseEnv && passphrase !== undefined) {
    throw new Error(
      `Invalid --ssh-credential format: ${spec} (cannot combine passphrase and passphrase-env)`,
    );
  }

  if (passphraseEnv) {
    const envValue = process.env[passphraseEnv];
    if (envValue === undefined) {
      throw new Error(
        `--ssh-credential passphrase env var '${passphraseEnv}' is not set (for ${left})`,
      );
    }
    passphrase = envValue;
  }

  const at = left.indexOf("@");
  if (at === -1) {
    return { host: left, keyPath, passphrase };
  }

  const username = left.slice(0, at).trim();
  const host = left.slice(at + 1).trim();
  if (!username || !host) {
    throw new Error(
      `Invalid --ssh-credential format: ${spec} (expected USER@HOST=KEY_PATH)`,
    );
  }

  return { host, username, keyPath, passphrase };
}

function parseTcpMapSpec(spec: string): { key: string; value: string } {
  const trimmed = spec.trim();
  const eq = trimmed.indexOf("=");
  if (eq <= 0 || eq === trimmed.length - 1) {
    throw new Error(
      `Invalid --tcp-map format: ${spec} (expected GUEST_HOST[:PORT]=UPSTREAM_HOST:PORT)`,
    );
  }

  const key = trimmed.slice(0, eq).trim();
  const value = trimmed.slice(eq + 1).trim();
  if (!key || !value) {
    throw new Error(
      `Invalid --tcp-map format: ${spec} (expected GUEST_HOST[:PORT]=UPSTREAM_HOST:PORT)`,
    );
  }

  return { key, value };
}

function resolveSshAgent(explicit?: string): string {
  const sock = (explicit ?? process.env.SSH_AUTH_SOCK)?.trim();
  if (!sock) {
    throw new Error("--ssh-agent requires a socket path or $SSH_AUTH_SOCK");
  }
  return sock;
}

function parseVmmOption(value: string): "qemu" | "krun" | "firecracker" {
  const normalized = value.trim().toLowerCase();
  if (
    normalized === "qemu" ||
    normalized === "krun" ||
    normalized === "firecracker"
  ) {
    return normalized;
  }
  throw new Error("--vmm must be one of: qemu, krun, firecracker");
}

function parseRootfsSizeOption(
  value: string | undefined,
  fail: (message: string) => never,
): string {
  if (!value) fail("--rootfs-size requires an argument");
  try {
    parseDiskSizeToBytes(value);
  } catch (err) {
    const message = errorMessage(err);
    fail(`invalid --rootfs-size: ${message}`);
  }
  return value;
}

function parseListenSpec(spec: string): { host: string; port: number } {
  const trimmed = spec.trim();
  if (!trimmed) {
    throw new Error("--listen requires a non-empty value");
  }

  let host = "127.0.0.1";
  let portStr = trimmed;

  // Support IPv6 bracket form: [::1]:1234
  if (portStr.startsWith("[")) {
    const bracketEnd = portStr.indexOf("]");
    if (bracketEnd === -1) {
      throw new Error(`Invalid --listen value: ${spec} (missing ']')`);
    }
    host = portStr.slice(1, bracketEnd);
    if (!host) {
      throw new Error(
        `Invalid --listen value: ${spec} (empty host in brackets)`,
      );
    }
    const rest = portStr.slice(bracketEnd + 1);
    if (!rest.startsWith(":")) {
      throw new Error(
        `Invalid --listen value: ${spec} (expected :PORT after ])`,
      );
    }
    portStr = rest.slice(1);
  } else if (portStr.includes(":")) {
    // HOST:PORT or :PORT
    const idx = portStr.lastIndexOf(":");
    const rawHost = portStr.slice(0, idx);
    if (rawHost) host = rawHost;
    portStr = portStr.slice(idx + 1);
  }

  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid --listen value: ${spec} (port must be 0-65535)`);
  }

  return { host, port };
}

/** `--hooks-script FILE`: a tier-2 policy (`.mjs` module, `.ts`/`.mts` TypeScript), with its relative imports */
function loadHooksScript(file: string): HttpHooks {
  return createDjsHooks(djsHooksOptionsFromFile(file));
}

function buildVmOptions(common: CommonOptions) {
  const mounts: Record<string, VirtualProvider> = {};

  // Add host filesystem mounts
  for (const mount of common.mounts) {
    // Resolve and validate host path
    const resolvedHostPath = path.resolve(mount.hostPath);
    if (!fs.existsSync(resolvedHostPath)) {
      throw new Error(`Host path does not exist: ${mount.hostPath}`);
    }
    const stat = fs.statSync(resolvedHostPath);
    if (!stat.isDirectory()) {
      throw new Error(`Host path is not a directory: ${mount.hostPath}`);
    }

    let provider: VirtualProvider = new RealFSProvider(resolvedHostPath);
    if (mount.readonly) {
      provider = new ReadonlyProvider(provider);
    }
    mounts[mount.guestPath] = provider;
  }

  // Add memory mounts
  for (const path of common.memoryMounts) {
    // a daemon-side memory filesystem on the native engine
    mounts[path] = nativeMounts.memory();
  }

  // Build HTTP hooks if we have network options
  let httpHooks: HttpHooks | undefined;
  let env: Record<string, string> | undefined;

  const djsHooks = common.hooksScript
    ? loadHooksScript(common.hooksScript)
    : undefined;
  if (
    common.allowedHosts.length > 0 ||
    common.secrets.length > 0 ||
    common.denyUnlistedHosts
  ) {
    const secrets: Record<string, { hosts: string[]; value: string }> = {};
    for (const secret of common.secrets) {
      secrets[secret.name] = { hosts: secret.hosts, value: secret.value };
    }

    const result = createHttpHooks({
      allowedHosts:
        common.allowedHosts.length > 0 || common.denyUnlistedHosts
          ? common.allowedHosts
          : undefined,
      secrets,
      ...(common.secretMarkerEnv !== undefined
        ? { secretMarkerEnv: common.secretMarkerEnv || null }
        : {}),
      ...djsHooks,
    });
    httpHooks = result.httpHooks;
    env = result.env;
  } else if (djsHooks) {
    httpHooks = djsHooks;
  }

  if (common.dnsTrustedServers.length > 0) {
    if (common.dnsMode === undefined) {
      throw new Error("--dns-trusted-server requires --dns trusted");
    }
    if (common.dnsMode !== "trusted") {
      throw new Error(
        "--dns-trusted-server can only be used with --dns trusted",
      );
    }
  }

  if (
    common.dnsSyntheticHostMapping &&
    common.dnsMode &&
    common.dnsMode !== "synthetic"
  ) {
    throw new Error("--dns-synthetic-host-mapping requires --dns synthetic");
  }

  if (common.sshCredentials.length > 0) {
    for (const credential of common.sshCredentials) {
      if (!common.sshAllowedHosts.includes(credential.host)) {
        common.sshAllowedHosts.push(credential.host);
      }
    }
  }

  if (common.sshAgent && common.sshAllowedHosts.length === 0) {
    throw new Error(
      "--ssh-agent requires at least one --ssh-allow-host (or --ssh-credential)",
    );
  }

  if (common.sshAllowedHosts.length > 0) {
    if (common.dnsMode && common.dnsMode !== "synthetic") {
      throw new Error("--ssh-allow-host requires --dns synthetic");
    }
    if (!common.dnsMode) {
      common.dnsMode = "synthetic";
    }
    if (!common.dnsSyntheticHostMapping) {
      common.dnsSyntheticHostMapping = "per-host";
    }
  }

  if (Object.keys(common.tcpHostMappings).length > 0) {
    if (common.dnsMode && common.dnsMode !== "synthetic") {
      throw new Error("--tcp-map requires --dns synthetic");
    }
    if (!common.dnsMode) {
      common.dnsMode = "synthetic";
    }
    if (!common.dnsSyntheticHostMapping) {
      common.dnsSyntheticHostMapping = "per-host";
    }
  }

  const sshCredentials =
    common.sshCredentials.length > 0
      ? Object.fromEntries(
          common.sshCredentials.map((credential) => {
            const resolvedPath = path.resolve(credential.keyPath);
            if (!fs.existsSync(resolvedPath)) {
              throw new Error(
                `SSH key file does not exist: ${credential.keyPath}`,
              );
            }
            return [
              credential.host,
              {
                username: credential.username,
                privateKey: fs.readFileSync(resolvedPath, "utf8"),
                passphrase: credential.passphrase,
              },
            ];
          }),
        )
      : undefined;

  const dns =
    common.dnsMode ||
    common.dnsTrustedServers.length > 0 ||
    common.dnsSyntheticHostMapping
      ? {
          mode: common.dnsMode,
          trustedServers: common.dnsTrustedServers,
          syntheticHostMapping: common.dnsSyntheticHostMapping,
        }
      : undefined;

  const vmOptions: any = {
    vfs: Object.keys(mounts).length > 0 ? { mounts } : undefined,
    httpHooks,
    dns,
    ssh:
      common.sshAllowedHosts.length > 0
        ? {
            allowedHosts: common.sshAllowedHosts,
            credentials: sshCredentials,
            agent: common.sshAgent,
            knownHostsFile:
              common.sshKnownHostsFiles.length > 0
                ? common.sshKnownHostsFiles
                : undefined,
          }
        : undefined,
    tcp:
      Object.keys(common.tcpHostMappings).length > 0
        ? {
            hosts: common.tcpHostMappings,
          }
        : undefined,
    env,
  };

  if (common.image || common.vmm) {
    vmOptions.sandbox = {
      ...(vmOptions.sandbox ?? {}),
      ...(common.image ? { imagePath: common.image } : {}),
      ...(common.vmm ? { vmm: common.vmm } : {}),
    };
  }

  if (common.rootfsSize !== undefined) {
    vmOptions.rootfs = {
      ...(vmOptions.rootfs ?? {}),
      size: common.rootfsSize,
    };
  }

  if (common.disableWebSockets) {
    vmOptions.allowWebSockets = false;
  }

  return vmOptions;
}

function parseExecArgs(argv: string[]): ExecArgs {
  const args: ExecArgs = {
    commands: [],
    common: {
      mounts: [],
      memoryMounts: [],
      allowedHosts: [],
      secrets: [],
      dnsTrustedServers: [],
      tcpHostMappings: {},
      sshAllowedHosts: [],
      sshCredentials: [],
      sshAgent: undefined,
      sshKnownHostsFiles: [],
    },
  };
  let current: Command | null = null;
  let nextId = 1;

  const fail = (message: string): never => {
    console.error(message);
    execUsage();
    process.exit(1);
  };

  const parseId = (value: string) => {
    const id = Number(value);
    if (!Number.isFinite(id)) fail("--id must be a number");
    if (id >= nextId) nextId = id + 1;
    return id;
  };

  const parseCommonOption = (optionArgs: string[], i: number): number => {
    const arg = optionArgs[i];

    if (arg.startsWith("--vmm=")) {
      const raw = arg.slice("--vmm=".length);
      args.common.vmm = parseVmmOption(raw);
      return i;
    }
    if (arg.startsWith("--rootfs-size=")) {
      args.common.rootfsSize = parseRootfsSizeOption(
        arg.slice("--rootfs-size=".length),
        fail,
      );
      return i;
    }

    switch (arg) {
      case "--mount-hostfs": {
        const spec = optionArgs[++i];
        if (!spec) fail("--mount-hostfs requires an argument");
        args.common.mounts.push(parseMount(spec));
        return i;
      }
      case "--mount-memfs": {
        const path = optionArgs[++i];
        if (!path) fail("--mount-memfs requires a path argument");
        args.common.memoryMounts.push(path);
        return i;
      }
      case "--image": {
        const image = optionArgs[++i];
        if (!image) fail("--image requires an argument");
        args.common.image = image;
        return i;
      }
      case "--vmm": {
        const value = optionArgs[++i];
        if (!value) fail("--vmm requires an argument");
        args.common.vmm = parseVmmOption(value);
        return i;
      }
      case "--rootfs-size": {
        args.common.rootfsSize = parseRootfsSizeOption(optionArgs[++i], fail);
        return i;
      }
      case "--print-configure": {
        args.common.printConfigure = true;
        return i;
      }
      case "--allow-host": {
        const host = optionArgs[++i];
        if (!host) fail("--allow-host requires a host argument");
        args.common.allowedHosts.push(host);
        return i;
      }
      case "--hooks-script": {
        const file = optionArgs[++i];
        if (!file) fail("--hooks-script requires a file argument");
        args.common.hooksScript = file;
        return i;
      }
      case "--host-secret": {
        const spec = optionArgs[++i];
        if (!spec) fail("--host-secret requires an argument");
        args.common.secrets.push(parseHostSecret(spec));
        return i;
      }
      case "--secret-marker-env": {
        const name = optionArgs[++i];
        if (name === undefined) {
          fail("--secret-marker-env requires an argument");
        }
        args.common.secretMarkerEnv = name;
        return i;
      }
      case "--dns": {
        const mode = optionArgs[++i] as any;
        if (mode !== "synthetic" && mode !== "trusted" && mode !== "open") {
          fail("--dns must be one of: synthetic, trusted, open");
        }
        args.common.dnsMode = mode;
        return i;
      }
      case "--dns-trusted-server": {
        const ip = optionArgs[++i];
        if (!ip) fail("--dns-trusted-server requires an argument");
        if (net.isIP(ip) !== 4)
          fail("--dns-trusted-server must be a valid IPv4 address");
        args.common.dnsTrustedServers.push(ip);
        return i;
      }
      case "--dns-synthetic-host-mapping": {
        const mode = optionArgs[++i] as any;
        if (mode !== "single" && mode !== "per-host") {
          fail("--dns-synthetic-host-mapping must be one of: single, per-host");
        }
        args.common.dnsSyntheticHostMapping = mode;
        return i;
      }
      case "--tcp-map": {
        const spec = optionArgs[++i];
        if (!spec) fail("--tcp-map requires an argument");
        try {
          const mapping = parseTcpMapSpec(spec);
          args.common.tcpHostMappings[mapping.key] = mapping.value;
        } catch (err) {
          fail(errorMessage(err));
        }
        return i;
      }
      case "--ssh-allow-host": {
        const host = optionArgs[++i];
        if (!host) fail("--ssh-allow-host requires a host argument");
        args.common.sshAllowedHosts.push(host);
        return i;
      }
      case "--ssh-agent": {
        const next = optionArgs[i + 1];
        if (next && !next.startsWith("--") && next !== "-h" && next !== "--") {
          i += 1;
          args.common.sshAgent = resolveSshAgent(next);
        } else {
          args.common.sshAgent = resolveSshAgent();
        }
        return i;
      }
      case "--ssh-known-hosts": {
        const file = optionArgs[++i];
        if (!file) fail("--ssh-known-hosts requires a path argument");
        args.common.sshKnownHostsFiles.push(file);
        return i;
      }
      case "--ssh-credential": {
        const spec = optionArgs[++i];
        if (!spec) fail("--ssh-credential requires an argument");
        try {
          args.common.sshCredentials.push(parseSshCredential(spec));
        } catch (err) {
          fail(errorMessage(err));
        }
        return i;
      }
      case "--disable-websockets": {
        args.common.disableWebSockets = true;
        return i;
      }
    }
    return -1; // Not a common option
  };

  const separatorIndex = argv.indexOf("--");
  if (separatorIndex !== -1) {
    const optionArgs = argv.slice(0, separatorIndex);
    const commandArgs = argv.slice(separatorIndex + 1);
    if (commandArgs.length === 0) fail("missing command after --");

    current = {
      cmd: commandArgs[0],
      argv: commandArgs.slice(1),
      env: [],
      id: nextId++,
    };
    args.commands.push(current);

    for (let i = 0; i < optionArgs.length; i += 1) {
      const arg = optionArgs[i];

      // Try parsing as common option first
      const newIndex = parseCommonOption(optionArgs, i);
      if (newIndex >= 0) {
        i = newIndex;
        continue;
      }

      switch (arg) {
        case "--sock":
          args.sock = optionArgs[++i];
          break;
        case "--stdin":
          args.stdin = true;
          break;
        case "--env":
          current.env.push(optionArgs[++i]);
          break;
        case "--cwd":
          current.cwd = optionArgs[++i];
          break;
        case "--id":
          current.id = parseId(optionArgs[++i]);
          break;
        case "--help":
        case "-h":
          execUsage();
          process.exit(0);
        default:
          fail(`Unknown argument: ${arg}`);
      }
    }

    return args;
  }

  const requireCurrent = (flag: string): Command => {
    if (!current) fail(`${flag} requires --cmd`);
    return current!;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];

    // Try parsing as common option first
    const newIndex = parseCommonOption(argv, i);
    if (newIndex >= 0) {
      i = newIndex;
      continue;
    }

    switch (arg) {
      case "--sock":
        args.sock = argv[++i];
        break;
      case "--stdin":
        args.stdin = true;
        break;
      case "--cmd":
        current = { cmd: argv[++i], argv: [], env: [], id: nextId++ };
        args.commands.push(current);
        break;
      case "--arg": {
        const command = requireCurrent("--arg");
        command.argv.push(argv[++i]);
        break;
      }
      case "--env": {
        const command = requireCurrent("--env");
        command.env.push(argv[++i]);
        break;
      }
      case "--cwd": {
        const command = requireCurrent("--cwd");
        command.cwd = argv[++i];
        break;
      }
      case "--id": {
        const command = requireCurrent("--id");
        command.id = parseId(argv[++i]);
        break;
      }
      case "--help":
      case "-h":
        execUsage();
        process.exit(0);
      default:
        fail(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

function buildCommandPayload(command: Command) {
  const payload: {
    cmd: string;
    argv?: string[];
    env?: string[];
    cwd?: string;
  } = {
    cmd: command.cmd,
  };

  if (command.argv.length > 0) payload.argv = command.argv;
  if (command.env.length > 0) payload.env = command.env;
  if (command.cwd) payload.cwd = command.cwd;

  return payload;
}

/**
 * Print the native engine's `configure` payload and default guest env for
 * the given VM options without starting a VM (`--print-configure`; the
 * static native CLI prints the same, see `test/cli-configure-parity.test.ts`).
 * Byte strings are printed as `{ "$base64": "..." }`; the MITM CA key and
 * secret values as `"<redacted>"`.
 */
async function printNativeConfigure(
  vmOptions: Record<string, unknown>,
  resume?: string,
) {
  let vm: VM | null = null;
  try {
    if (resume) {
      const checkpoint = VmCheckpoint.load(resolveResumeCheckpoint(resume));
      vm = (await checkpoint.resume({
        ...vmOptions,
        engine: "native",
        autoStart: false,
      } as any)) as VM;
    } else {
      vm = await VM.create({ ...vmOptions, engine: "native" });
    }
    const described = await vm.describeNativeConfigure();
    const text = `${JSON.stringify(
      described,
      function (this: any, key: string, value: unknown) {
        const raw = this[key];
        // secrets: the MITM CA key and secret values
        if (
          (key === "key_pem" || key === "value" || key === "revoked_values") &&
          raw !== undefined
        ) {
          return "<redacted>";
        }
        if (raw instanceof Uint8Array) {
          return { $base64: Buffer.from(raw).toString("base64") };
        }
        return value;
      },
      2,
    )}\n`;
    // flushed before the caller exits (pipes are asynchronous)
    await new Promise<void>((resolve) =>
      process.stdout.write(text, () => resolve()),
    );
  } finally {
    await vm?.close();
  }
}

async function runExecVm(args: ExecArgs) {
  const vmOptions = buildVmOptions(args.common);
  if (args.common.printConfigure) {
    try {
      await printNativeConfigure(vmOptions);
    } catch (err) {
      renderCliError(err);
      process.exit(1);
    }
    process.exit(0);
  }
  let vm: VM | null = null;
  let exitCode = 0;

  try {
    // Use VM.create() to ensure guest assets are available
    vm = await VM.create({
      ...vmOptions,
    });

    for (const command of args.commands) {
      const result = await vm.exec([command.cmd, ...command.argv], {
        env: command.env.length > 0 ? command.env : undefined,
        cwd: command.cwd,
      });

      process.stdout.write(result.stdout);
      process.stderr.write(result.stderr);

      if (result.signal !== undefined) {
        process.stderr.write(`process exited due to signal ${result.signal}\n`);
      }

      if (result.exitCode !== 0 && exitCode === 0) {
        exitCode = result.exitCode;
      }
    }
  } catch (err) {
    renderCliError(err);
    exitCode = 1;
  } finally {
    if (vm) {
      try {
        await vm.close();
      } catch {
        // ignore close errors
      }
    }
  }

  process.exit(exitCode);
}

const EXEC_OUTPUT_WINDOW_BYTES = 1024 * 1024;
/** stdin message size of `exec --sock --stdin` in `bytes` (the session splits it by its own limit) */
const STDIN_CHUNK_BYTES = 64 * 1024;
/**
 * Time `exec --sock --stdin` waits for the session's first `stdin_ack` once
 * 1 MiB is unacknowledged, in `ms`: owners before 0.15.0 never acknowledge,
 * a current one acknowledges what reached the guest even if nobody reads it
 */
const FIRST_STDIN_ACK_TIMEOUT_MS = 10_000;

function runExecSocket(args: ExecArgs, sockPath: string) {
  // The session socket uses the 5-byte framed JSON/binary IPC protocol, not virtio CBOR.
  // The session hangs up a command whose client disconnects, so exiting (or
  // being killed) also ends the command (and what it ends on a hang-up).
  let currentIndex = 0;
  let inflightId: number | null = null;
  let exitCode = 0;
  let closing = false;
  // stdin handed to the session and not yet acknowledged, in `bytes`
  let stdinPending = 0;
  let stdinPaused = false;
  // a current owner says in its metadata that it acknowledges stdin: no
  // guessing from silence then
  let stdinAcked =
    sessionSocketFeatures(sockPath)?.includes("stdin_ack") ?? false;
  // fires when a session never acknowledges stdin (owners before 0.15.0)
  let firstAckTimer: NodeJS.Timeout | null = null;

  const stopStdin = () => {
    if (!args.stdin) return;
    if (firstAckTimer) clearTimeout(firstAckTimer);
    process.stdin.off("data", onStdinData);
    process.stdin.off("end", onStdinEnd);
    process.stdin.off("error", onStdinError);
    // nothing more to forward; a pending read must not keep this process up
    process.stdin.destroy();
  };

  const onStdinData = (chunk: Buffer) => {
    if (closing || inflightId === null) return;
    for (let off = 0; off < chunk.length; off += STDIN_CHUNK_BYTES) {
      const part = chunk.subarray(off, off + STDIN_CHUNK_BYTES);
      client.send({
        type: "stdin",
        id: inflightId,
        data: part.toString("base64"),
      });
      stdinPending += part.length;
    }
    if (stdinPending >= STDIN_HIGH_WATER_BYTES && !stdinPaused) {
      stdinPaused = true;
      process.stdin.pause();
      if (!stdinAcked && !firstAckTimer) {
        firstAckTimer = setTimeout(() => {
          console.error(
            "error: the session acknowledged no stdin within 10 s (session owners before Gondolin 0.15.0 never do); --stdin needs a newer session owner",
          );
          finish(1);
        }, FIRST_STDIN_ACK_TIMEOUT_MS);
      }
    }
  };

  // never pass a truncated input off as complete: leaving hangs the command up
  const onStdinError = (err: Error) => {
    console.error(`cannot read stdin: ${err.message}`);
    finish(1);
  };

  const onStdinEnd = () => {
    if (closing || inflightId === null) return;
    client.send({ type: "stdin", id: inflightId, eof: true });
  };

  const finish = (code?: number) => {
    if (code !== undefined && exitCode === 0) exitCode = code;
    if (closing) return;
    closing = true;
    stopStdin();
    process.exitCode = exitCode;
    client.close();
  };

  const sendNext = () => {
    if (currentIndex >= args.commands.length) {
      finish();
      return;
    }
    const command = args.commands[currentIndex]!;
    inflightId = command.id;
    const payload = buildCommandPayload(command);
    client.send({
      type: "exec",
      id: command.id,
      cmd: payload.cmd,
      ...(payload.argv ? { argv: payload.argv } : {}),
      ...(payload.env ? { env: payload.env } : {}),
      ...(payload.cwd ? { cwd: payload.cwd } : {}),
      ...(args.stdin ? { stdin: true } : {}),
      stdout_window: EXEC_OUTPUT_WINDOW_BYTES,
      stderr_window: EXEC_OUTPUT_WINDOW_BYTES,
    });
    if (args.stdin) {
      process.stdin.on("data", onStdinData);
      process.stdin.on("end", onStdinEnd);
      process.stdin.on("error", onStdinError);
      process.stdin.resume();
    }
  };

  const client = connectToSession(sockPath, {
    onConnect() {
      sendNext();
    },
    onJson(message: ServerMessage) {
      if (closing) return;
      if (message.type === "status") return;
      if (message.type === "stdin_ack") {
        if (message.id !== inflightId) return;
        stdinPending = Math.max(0, stdinPending - (Number(message.bytes) || 0));
        stdinAcked = true;
        if (firstAckTimer) {
          clearTimeout(firstAckTimer);
          firstAckTimer = null;
        }
        if (stdinPaused && stdinPending < STDIN_HIGH_WATER_BYTES) {
          stdinPaused = false;
          process.stdin.resume();
        }
        return;
      }
      if (message.type === "exec_response") {
        if (inflightId === null || message.id !== inflightId) return;
        stopStdin();
        const code = message.exit_code ?? 1;
        const signal = message.signal;
        if (signal !== undefined) {
          console.error(`process exited due to signal ${signal}`);
        }
        if (code !== 0 && exitCode === 0) exitCode = code;
        currentIndex += 1;
        inflightId = null;
        if (currentIndex < args.commands.length) {
          sendNext();
        } else {
          finish();
        }
        return;
      }
      if (message.type === "error") {
        if (message.id !== undefined && message.id !== inflightId) return;
        // advisory: the session queued too much stdin; the ack resumes it
        if (
          message.code === "stdin_backpressure" ||
          message.code === "stdin_chunk_too_large"
        ) {
          return;
        }
        console.error(`error ${message.code}: ${message.message}`);
        finish(1);
        return;
      }
    },
    onBinary(frame: Buffer) {
      if (closing) return;
      const decoded = decodeOutputFrame(frame);
      if (inflightId === null || decoded.id !== inflightId) return;
      if (decoded.stream === "stdout") {
        process.stdout.write(decoded.data);
        client.send({
          type: "exec_window",
          id: decoded.id,
          stdout: decoded.data.length,
        });
      } else {
        process.stderr.write(decoded.data);
        client.send({
          type: "exec_window",
          id: decoded.id,
          stderr: decoded.data.length,
        });
      }
    },
    onClose(err?: Error) {
      if (closing) return;
      if (err) {
        console.error(`socket error: ${err.message}`);
        finish(1);
        return;
      }
      console.error("session connection closed before the command finished");
      finish(1);
    },
  });
}

/** Resolve `--sock` as a socket path, falling back to a session id (or prefix) */
async function resolveExecSocketPath(value: string): Promise<string> {
  if (value.includes("/") || fs.existsSync(value)) return value;
  await gcSessions().catch(() => {
    // ignore
  });
  const session = await findSession(value);
  if (!session?.alive) {
    throw new Error(`session not found or not running: ${value}`);
  }
  return session.socketPath;
}

async function runExec(argv: string[] = process.argv.slice(2)) {
  const args = parseExecArgs(argv);

  if (args.commands.length === 0 && !args.common.printConfigure) {
    execUsage();
    process.exit(1);
  }

  if (args.stdin && (!args.sock || args.commands.length !== 1)) {
    console.error("--stdin requires --sock and exactly one command");
    process.exit(1);
  }

  if (args.sock) {
    // Socket mode (session IPC)
    runExecSocket(args, await resolveExecSocketPath(args.sock));
  } else {
    args.common.secrets = await resolveSecretHosts(args.common.secrets);

    // VM mode (in-process server)
    await runExecVm(args);
  }
}

type ServeArgs = {
  /** configuration file (`-` or absent: stdin) */
  config?: string;
  /** file holding the ready line while the VM runs (removed at exit) */
  stateFile?: string;
  detach: boolean;
  /** stderr of a detached serve (absent: discarded) */
  log?: string;
  printConfigure: boolean;
  /** the process `--detach` started (stdio already redirected) */
  detachedChild: boolean;
};

const SERVE_DETACHED_CHILD_FLAG = "--detached-child";
/** Time the guest gets to flush its disks at a stop in `ms` */
const SERVE_STOP_SYNC_TIMEOUT_MS = 10_000;
/** Largest serve configuration in `bytes` */
const SERVE_MAX_CONFIG_BYTES = 1024 * 1024;

function serveUsage() {
  console.log(
    "Usage: gondolin serve [--config FILE|-] [--state-file FILE] [--detach [--log FILE]]",
  );
  console.log();
  console.log(
    "Keep one VM running without a terminal. The configuration is a JSON document",
  );
  console.log(
    "(stdin, or --config FILE). Once the VM runs, serve prints one JSON line",
  );
  console.log(
    '({"session","socket","pid","vmmPid"}) and registers the session:',
  );
  console.log(
    "gondolin exec --sock, gondolin attach and gondolin list reach it. SIGTERM or",
  );
  console.log(
    "SIGINT (also to the process group) syncs the guest's disks and stops the VM",
  );
  console.log(
    "(status 1 if the sync failed); SIGHUP is ignored; a snapshot of the session",
  );
  console.log("ends serve once it is written.");
  console.log();
  console.log("Options:");
  console.log("  --config FILE      Configuration file (- or absent: stdin)");
  console.log(
    "  --state-file FILE  Write the ready line to FILE while the VM runs",
  );
  console.log(
    "  --detach           Run in a new session; return once the VM runs",
  );
  console.log(
    "  --log FILE         stderr of the detached serve (default: discarded)",
  );
  console.log(
    "  --print-configure  Print the native configure payload and exit",
  );
  console.log("  --help, -h         Show this help");
  console.log();
  console.log("Configuration (every key optional):");
  console.log("  image, vmm, cpus, memory, label");
  console.log("  rootfs: { mode: cow|readonly|memory, size }");
  console.log(
    "  rootDisk: { path, format: raw|qcow2, readOnly }    persistent root disk",
  );
  console.log("  mounts: [{ host, guest, readOnly }], memoryMounts: [path]");
  console.log(
    "  network: { enabled, allowedHosts, secrets: { NAME: { hosts, value|fromEnv|fromFile } },",
  );
  console.log(
    "             secretMarkerEnv, dns, dnsTrustedServers, disableWebSockets }",
  );
  console.log(
    '  env: ["KEY=VALUE"] or { KEY: VALUE }             default env of every command',
  );
  console.log(
    '  tmpfs: { "/path": { size, mode } }                 guest tmpfs mounts ({}: none)',
  );
  console.log("See docs/cli.md (gondolin serve).");
}

function parseServeArgs(argv: string[]): ServeArgs {
  const args: ServeArgs = {
    detach: false,
    printConfigure: false,
    detachedChild: false,
  };
  const fail = (message: string): never => {
    console.error(message);
    serveUsage();
    process.exit(1);
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const value = () => {
      const v = argv[++i];
      if (!v) fail(`${arg} requires a value`);
      return v!;
    };
    switch (arg) {
      case "--config":
        args.config = value();
        break;
      case "--state-file":
        args.stateFile = value();
        break;
      case "--log":
        args.log = value();
        break;
      case "--detach":
        args.detach = true;
        break;
      case "--print-configure":
        args.printConfigure = true;
        break;
      case SERVE_DETACHED_CHILD_FLAG:
        args.detachedChild = true;
        break;
      case "--help":
      case "-h":
        serveUsage();
        process.exit(0);
      default:
        fail(`Unknown argument: ${arg}`);
    }
  }
  if (args.log && !args.detach && !args.detachedChild) {
    fail("--log requires --detach");
  }
  return args;
}

/** Reads the serve configuration (stdin or a file) up to the size limit */
async function readServeConfig(file: string | undefined): Promise<string> {
  const stream =
    file === undefined || file === "-"
      ? process.stdin
      : fs.createReadStream(file);
  if (stream === process.stdin && process.stdin.isTTY) {
    throw new Error(
      "serve reads its configuration from stdin (or --config FILE); stdin is a terminal",
    );
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > SERVE_MAX_CONFIG_BYTES) {
      stream.destroy();
      throw new Error(
        `the configuration exceeds ${SERVE_MAX_CONFIG_BYTES} bytes`,
      );
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function serveVmOptions(cfg: ServeConfig): Record<string, any> {
  const common: CommonOptions = {
    mounts: cfg.mounts.map((m) => ({
      hostPath: m.host,
      guestPath: m.guest,
      readonly: m.readOnly,
    })),
    memoryMounts: cfg.memoryMounts,
    allowedHosts: cfg.allowedHosts ?? [],
    denyUnlistedHosts: cfg.allowedHosts !== undefined,
    secrets: cfg.secrets,
    secretMarkerEnv: cfg.secretMarkerEnv,
    image: cfg.image,
    vmm: cfg.vmm,
    rootfsSize: cfg.rootfsSize,
    disableWebSockets: cfg.disableWebSockets,
    dnsMode: cfg.dnsMode,
    dnsTrustedServers: cfg.dnsTrustedServers,
    tcpHostMappings: {},
    sshAllowedHosts: [],
    sshKnownHostsFiles: [],
    sshCredentials: [],
  };
  const options = buildVmOptions(common);
  if (!cfg.networkEnabled) {
    // no network device; the hooks above were never built
    options.httpHooks = undefined;
    options.env = undefined;
  }
  const sandbox: Record<string, unknown> = { ...(options.sandbox ?? {}) };
  if (!cfg.networkEnabled) sandbox.netEnabled = false;
  if (cfg.rootDisk) {
    if (
      cfg.rootDisk.format &&
      !["raw", "qcow2"].includes(cfg.rootDisk.format)
    ) {
      throw new Error(
        `invalid root disk format: ${cfg.rootDisk.format} (expected raw or qcow2)`,
      );
    }
    const diskPath = path.resolve(cfg.rootDisk.path);
    if (!fs.existsSync(diskPath)) {
      throw new Error(`root disk does not exist: ${cfg.rootDisk.path}`);
    }
    sandbox.rootDiskPath = diskPath;
    // like the static CLI, gondolind and the SDK: from the extension
    // (`.qcow2`, `.qcow`) when not given
    sandbox.rootDiskFormat =
      cfg.rootDisk.format ?? inferDiskFormatFromPath(diskPath);
    if (cfg.rootDisk.readOnly) sandbox.rootDiskReadOnly = true;
  }
  if (Object.keys(sandbox).length > 0) options.sandbox = sandbox;
  if (cfg.rootfsMode) {
    if (!["cow", "readonly", "memory"].includes(cfg.rootfsMode)) {
      throw new Error(
        `invalid rootfs mode: ${cfg.rootfsMode} (expected cow, readonly or memory)`,
      );
    }
    options.rootfs = { ...(options.rootfs ?? {}), mode: cfg.rootfsMode };
  }
  if (cfg.cpus !== undefined) options.cpus = cfg.cpus;
  if (cfg.memory !== undefined) {
    // the static CLI's bound (a VMM's memory in MiB fits 32 bits)
    const m = /^([0-9]+)([kKmMgGtT]?)$/.exec(cfg.memory)!;
    const unit = {
      "": 2n ** 20n,
      k: 2n ** 10n,
      m: 2n ** 20n,
      g: 2n ** 30n,
      t: 2n ** 40n,
    }[m[2]!.toLowerCase() as "" | "k" | "m" | "g" | "t"];
    if ((BigInt(m[1]!) * unit + 2n ** 20n - 1n) / 2n ** 20n > 0xffffffffn) {
      throw new Error(`invalid memory: ${JSON.stringify(cfg.memory)}`);
    }
    options.memory = cfg.memory;
  }
  if (cfg.tmpfs !== undefined) options.tmpfs = cfg.tmpfs;
  if (cfg.env.length > 0) {
    const env: Record<string, string> = { ...(options.env ?? {}) };
    for (const entry of cfg.env) {
      const eq = entry.indexOf("=");
      env[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    options.env = env;
  }
  if (cfg.label !== undefined) options.sessionLabel = cfg.label;
  return options;
}

/** The detached child's descriptor for the ready line's acknowledgement */
const SERVE_DETACH_ACK_FD = 3;
/** The detached child's private log until its handoff (without `--log`) */
const SERVE_DETACH_LOG_FD = 4;

/** Writes all of `data` to `fd`, also a non-blocking one; false on failure */
function writeAllSync(fd: number, data: Buffer): boolean {
  let offset = 0;
  while (offset < data.length) {
    try {
      offset += fs.writeSync(fd, data, offset);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EAGAIN") return false;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  return true;
}

/**
 * `--detach`: serve again in a new session; returns once it is ready. The
 * child's ready line is printed here, and only once that worked the child
 * hears so (fd 3) and stays; otherwise it stops. Until then the child's
 * messages go to `--log` or to a private temporary file (created
 * exclusively, mode `0600`, removed as soon as the child has it; fd 4 in the
 * child) and are printed here when it fails to start.
 */
async function detachServe(args: ServeArgs, doc: string): Promise<number> {
  // a broken configuration fails here, not in the child
  parseServeConfig(doc);
  const { spawn } = await import("node:child_process");
  const { randomBytes } = await import("node:crypto");
  let logFd: number;
  let temporary: string | null = null;
  if (args.log) {
    logFd = fs.openSync(path.resolve(args.log), "a+");
  } else {
    temporary = path.join(
      os.tmpdir(),
      `gondolin-serve-${process.pid}-${randomBytes(12).toString("hex")}.log`,
    );
    logFd = fs.openSync(
      temporary,
      fs.constants.O_RDWR |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        fs.constants.O_NOFOLLOW,
      0o600,
    );
  }
  const start = fs.fstatSync(logFd).size;
  const childArgs = [
    ...process.execArgv,
    process.argv[1]!,
    "serve",
    "--config",
    "-",
    SERVE_DETACHED_CHILD_FLAG,
  ];
  if (args.stateFile) {
    childArgs.push("--state-file", path.resolve(args.stateFile));
  }
  if (args.log) childArgs.push("--log", path.resolve(args.log));
  let child: import("node:child_process").ChildProcess;
  try {
    // without --log the child's stderr is discarded after its handoff
    // (Node cannot point fd 2 elsewhere); until then it logs to fd 4
    child = spawn(process.execPath, childArgs, {
      detached: true,
      stdio: [
        "pipe",
        "pipe",
        args.log ? logFd : "ignore",
        "pipe",
        ...(temporary ? [logFd] : []),
      ],
    });
  } finally {
    // read through logFd from here on; nobody else can open it
    if (temporary) fs.rmSync(temporary, { force: true });
  }
  const ack = child.stdio[SERVE_DETACH_ACK_FD] as net.Socket;
  ack.on("error", () => {});
  child.stdin!.on("error", () => {});
  child.stdout!.on("error", () => {});
  child.stdin!.end(doc);
  const exited = new Promise<number>((resolve) => {
    if (child.exitCode !== null) resolve(child.exitCode);
    else child.on("exit", (c) => resolve(c ?? 1));
  });
  const printMessages = () => {
    const size = fs.fstatSync(logFd).size;
    const buf = Buffer.alloc(Math.max(0, size - start));
    fs.readSync(logFd, buf, 0, buf.length, start);
    writeAllSync(2, buf);
  };
  // the ready line, then (after the acknowledgement) the child's
  // confirmation that its VM still ran: one more byte
  let resolveConfirmed!: (confirmed: boolean) => void;
  const confirmed = new Promise<boolean>((resolve) => {
    resolveConfirmed = resolve;
  });
  const line = await new Promise<string | null>((resolve) => {
    let buffered = "";
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      buffered += chunk;
      const nl = buffered.indexOf("\n");
      if (nl === -1) return;
      resolve(buffered.slice(0, nl));
      if (buffered.length > nl + 1) resolveConfirmed(true);
    });
    child.stdout!.on("end", () => {
      resolve(null);
      resolveConfirmed(false);
    });
    child.on("error", () => {
      resolve(null);
      resolveConfirmed(false);
    });
  });
  if (line === null) {
    ack.destroy();
    const code = await exited;
    printMessages();
    fs.closeSync(logFd);
    console.error("Error: serve failed to start");
    return code === 0 ? 1 : code;
  }
  if (!writeAllSync(1, Buffer.from(`${line}\n`))) {
    // the child hears nothing and stops
    ack.destroy();
    await exited;
    fs.closeSync(logFd);
    console.error("Error: cannot deliver the ready line; serve stopped");
    return 1;
  }
  const acked = await new Promise<boolean>((resolve) => {
    ack.end("1", () => resolve(true));
    ack.once("error", () => resolve(false));
  });
  if (!acked) {
    await exited;
    printMessages();
    fs.closeSync(logFd);
    console.error("Error: serve went away after its ready line");
    return 1;
  }
  if (!(await confirmed)) {
    // its VM stopped during the handoff: the line printed is void
    await exited;
    printMessages();
    fs.closeSync(logFd);
    console.error("Error: serve stopped right after its ready line");
    return 1;
  }
  child.stdout!.destroy();
  fs.closeSync(logFd);
  ack.destroy();
  child.unref();
  return 0;
}

/** Removes the state file if it still holds this serve's ready line */
function removeOwnStateFile(file: string, line: string) {
  try {
    if (fs.readFileSync(file, "utf8").trimEnd() === line) fs.rmSync(file);
  } catch {
    // gone or replaced
  }
}

/** Publishes the ready line atomically; the temporary file never stays */
function writeServeStateFile(file: string, line: string) {
  const tmp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.tmp-${process.pid}`,
  );
  try {
    fs.writeFileSync(tmp, `${line}\n`);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * A detached child's stderr until its handoff: without `--log` its fd 2 is
 * discarded, so what it says (also an uncaught error) goes to the private
 * log the starting process reads (fd 4); the returned function ends that.
 */
function redirectDetachedChildStderr(): () => void {
  const original = process.stderr.write.bind(process.stderr);
  let logFd: number | null = SERVE_DETACH_LOG_FD;
  process.stderr.write = ((
    chunk: string | Uint8Array,
    encoding?: BufferEncoding | ((err?: Error | null) => void),
    cb?: (err?: Error | null) => void,
  ) => {
    if (logFd === null) return original(chunk, encoding as any, cb);
    const done = typeof encoding === "function" ? encoding : cb;
    const data =
      typeof chunk === "string"
        ? Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8")
        : Buffer.from(chunk);
    writeAllSync(logFd, data);
    done?.();
    return true;
  }) as typeof process.stderr.write;
  return () => {
    if (logFd === null) return;
    try {
      fs.closeSync(logFd);
    } catch {
      // already gone
    }
    logFd = null;
  };
}

/** Waits for the starting process's acknowledgement of the ready line */
async function readDetachAck(): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const ack = new net.Socket({
      fd: SERVE_DETACH_ACK_FD,
      readable: true,
      writable: false,
    });
    const done = (acked: boolean) => {
      ack.destroy();
      resolve(acked);
    };
    ack.once("data", () => done(true));
    ack.once("end", () => done(false));
    ack.once("error", () => done(false));
  });
}

async function runServe(argv: string[]) {
  const args = parseServeArgs(argv);
  // a closed stdout or stderr (a parent that went away) must not end serve
  // or keep its stop from syncing
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});
  let endChildLog: (() => void) | null = null;
  if (args.detachedChild && !args.log) {
    endChildLog = redirectDetachedChildStderr();
  }
  if (args.detachedChild) {
    process.on("uncaughtException", (err) => {
      try {
        process.stderr.write(`Error: ${errorMessage(err)}\n`);
      } catch {
        // nowhere to say it
      }
      process.exit(1);
    });
  }
  const doc = await readServeConfig(args.config);
  if (args.detach && !args.printConfigure) {
    process.exit(await detachServe(args, doc));
  }
  const cfg = parseServeConfig(doc);
  const vmOptions = serveVmOptions(cfg);
  if (args.printConfigure) {
    try {
      await printNativeConfigure(vmOptions);
    } catch (err) {
      renderCliError(err);
      process.exit(1);
    }
    process.exit(0);
  }
  const log = (message: string) => {
    try {
      process.stderr.write(`gondolin serve: ${message}\n`);
    } catch {
      // nowhere to say it
    }
  };
  // a terminal or parent going away is no stop; only SIGTERM/SIGINT are
  // (the daemon runs in its own process group: group signals reach only us)
  process.on("SIGHUP", () => {});

  const vm = await VM.create(vmOptions);
  let stopping = false;
  let line = "";
  const stateFile = args.stateFile ? path.resolve(args.stateFile) : null;
  const end = async (code: number): Promise<never> => {
    await vm.close().catch(() => {});
    if (stateFile && line) removeOwnStateFile(stateFile, line);
    process.exit(code);
  };
  // the VM stopped (a stop event came, also during a stop of serve's own)
  let vmStopped = false;
  // the VM is up (vm.start() returned): a stop before closes it at once,
  // there is nothing to flush and the start must not be waited out
  let started = false;
  const finish = async (code: number, reason: string, sync: boolean) => {
    if (stopping) return;
    stopping = true;
    log(reason);
    if (!started) {
      await end(1);
      return;
    }
    // a snapshot admitted from now on would race this stop's own sync
    vm.refuseSessionSnapshots("cannot snapshot: the session is stopping");
    // a snapshot being made owns the stop: its answer and its status
    const snapshot = vm.pendingCheckpoint();
    if (snapshot) {
      log("stopping once the snapshot is answered");
      const failed = await snapshot.then(
        () => null,
        (err: unknown) => errorMessage(err),
      );
      if (failed === null) {
        log("the session was snapshotted");
        await end(0);
        return;
      }
      log(`the snapshot failed: ${failed}`);
      // refused before the VM stopped: an ordinary stop after all
      if (vmStopped) {
        await end(1);
        return;
      }
    }
    if (sync && !(await syncServeGuest(vm, log))) code = 1;
    await end(code);
  };
  // before the start: a stop at any time ends serve (a VM that stopped is
  // never reported ready); a snapshot ends it once the checkpoint is
  // written and its request answered
  vm.onStop((event) => {
    vmStopped = true;
    if (stopping) return;
    stopping = true;
    if (event.checkpoint) {
      void event.checkpoint.then(
        () => {
          log("the session was snapshotted");
          return end(0);
        },
        (err: unknown) => {
          log(`the snapshot failed: ${errorMessage(err)}`);
          return end(1);
        },
      );
      return;
    }
    log(`the VM stopped: ${event.reason}`);
    void end(1);
  });
  process.on("SIGTERM", () => void finish(0, "stopping (signal 15)", true));
  process.on("SIGINT", () => void finish(0, "stopping (signal 2)", true));
  // a detached child reads its acknowledgement pipe from the start: its end
  // before the ready line (the starting process went away) ends the start
  const ack = args.detachedChild ? readDetachAck() : null;
  void ack?.then((acked) => {
    if (!acked && !started) {
      void finish(
        1,
        "the starting process went away while serve started",
        false,
      );
    }
  });
  try {
    await vm.start();
    started = true;
  } catch (err) {
    // a stop during the start ends serve on its own
    if (stopping) return;
    stopping = true;
    await vm.close().catch(() => {});
    throw err;
  }
  if (stopping) return;
  const session = await getSession(vm.id);
  if (stopping) return;
  if (!session?.alive || !session.socketPath) {
    // nobody could reach this VM: no service to report ready
    stopping = true;
    await vm.close().catch(() => {});
    throw new Error("serve could not listen on its session socket");
  }
  line = JSON.stringify({
    session: vm.id,
    socket: session.socketPath,
    pid: process.pid,
    vmmPid: vm.getHostPid(),
  });
  if (stateFile) {
    try {
      writeServeStateFile(stateFile, line);
    } catch (err) {
      line = "";
      stopping = true;
      await vm.close().catch(() => {});
      throw new Error(`cannot write ${stateFile}: ${errorMessage(err)}`);
    }
  }

  // the handoff: whoever started serve gets the ready line, or serve stops
  const delivered = await new Promise<boolean>((resolve) => {
    process.stdout.write(`${line}\n`, (err) => resolve(!err));
  });
  if (!delivered) {
    await finish(1, "cannot deliver the ready line; stopping", false);
    return;
  }
  if (args.detachedChild) {
    // the starting process forwards the line, then says so
    if (!(await ack)) {
      await finish(
        1,
        "the starting process did not take the ready line; stopping",
        false,
      );
      return;
    }
    // a VM that stopped meanwhile ends serve (onStop): no confirmation, the
    // starting process fails
    if (stopping || vmStopped) return;
    const confirmedHandoff = await new Promise<boolean>((resolve) => {
      process.stdout.write("1", (err) => resolve(!err));
    });
    if (!confirmedHandoff) {
      await finish(
        1,
        "the starting process did not take the confirmation; stopping",
        false,
      );
      return;
    }
    process.stdin.destroy();
    endChildLog?.();
  }
  log(`session ${vm.id} running`);
}

/**
 * Flushes the guest's filesystems before serve closes the VM (closing just
 * stops the VMM), with a private command line (absolute paths, its own
 * `PATH`); false when the sync failed or timed out.
 */
async function syncServeGuest(
  vm: VM,
  log: (message: string) => void,
): Promise<boolean> {
  try {
    const result = await Promise.race([
      vm.exec(["/bin/sh", "-c", GUEST_SYNC_SCRIPT], {
        env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" },
      }),
      delay(SERVE_STOP_SYNC_TIMEOUT_MS).then(() => {
        throw new Error("timed out");
      }),
    ]);
    if (result.exitCode !== 0) {
      log(
        `guest sync exited with ${result.exitCode}: ${String(result.stderr).trim()}`,
      );
      return false;
    }
    return true;
  } catch (err) {
    log(`guest sync failed: ${errorMessage(err)}`);
    return false;
  }
}

type BashArgs = CommonOptions & {
  /** enable ingress gateway */
  listen?: boolean;
  /** host interface to bind ingress gateway */
  listenHost?: string;
  /** host port to bind ingress gateway (0 = ephemeral) */
  listenPort?: number;
  /** custom command with arguments to run instead of the default shell */
  command?: string[];
  /** working directory for the command */
  cwd?: string;
  /** environment variables */
  env?: string[];
  /** snapshot id or checkpoint path to resume */
  resume?: string;
};

function parseBashArgs(argv: string[]): BashArgs {
  const args: BashArgs = {
    mounts: [],
    memoryMounts: [],
    allowedHosts: [],
    secrets: [],
    dnsTrustedServers: [],
    tcpHostMappings: {},
    sshAllowedHosts: [],
    sshCredentials: [],
    sshAgent: undefined,
    sshKnownHostsFiles: [],
    ssh: false,
    listen: false,
    env: [],
  };

  const fail = (message: string): never => {
    console.error(message);
    bashUsage();
    process.exit(1);
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];

    if (arg.startsWith("--vmm=")) {
      const raw = arg.slice("--vmm=".length);
      try {
        args.vmm = parseVmmOption(raw);
      } catch (err) {
        console.error(errorMessage(err));
        process.exit(1);
      }
      continue;
    }

    if (arg.startsWith("--rootfs-size=")) {
      args.rootfsSize = parseRootfsSizeOption(
        arg.slice("--rootfs-size=".length),
        fail,
      );
      continue;
    }

    // Handle -- delimiter for command + args
    if (arg === "--") {
      if (i + 1 < argv.length) {
        args.command = argv.slice(i + 1);
      }
      break; // Stop processing arguments
    }

    switch (arg) {
      case "--mount-hostfs": {
        const spec = argv[++i];
        if (!spec) {
          console.error("--mount-hostfs requires an argument");
          process.exit(1);
        }
        args.mounts.push(parseMount(spec));
        break;
      }
      case "--mount-memfs": {
        const path = argv[++i];
        if (!path) {
          console.error("--mount-memfs requires a path argument");
          process.exit(1);
        }
        args.memoryMounts.push(path);
        break;
      }
      case "--image": {
        const image = argv[++i];
        if (!image) {
          console.error("--image requires an argument");
          process.exit(1);
        }
        args.image = image;
        break;
      }
      case "--vmm": {
        const value = argv[++i];
        if (!value) {
          console.error("--vmm requires an argument");
          process.exit(1);
        }
        try {
          args.vmm = parseVmmOption(value);
        } catch (err) {
          console.error(errorMessage(err));
          process.exit(1);
        }
        break;
      }
      case "--rootfs-size": {
        args.rootfsSize = parseRootfsSizeOption(argv[++i], fail);
        break;
      }
      case "--print-configure": {
        args.printConfigure = true;
        break;
      }
      case "--allow-host": {
        const host = argv[++i];
        if (!host) {
          console.error("--allow-host requires a host argument");
          process.exit(1);
        }
        args.allowedHosts.push(host);
        break;
      }
      case "--hooks-script": {
        const file = argv[++i];
        if (!file) {
          console.error("--hooks-script requires a file argument");
          process.exit(1);
        }
        args.hooksScript = file;
        break;
      }
      case "--host-secret": {
        const spec = argv[++i];
        if (!spec) {
          console.error("--host-secret requires an argument");
          process.exit(1);
        }
        args.secrets.push(parseHostSecret(spec));
        break;
      }
      case "--secret-marker-env": {
        const name = argv[++i];
        if (name === undefined) {
          console.error("--secret-marker-env requires an argument");
          process.exit(1);
        }
        args.secretMarkerEnv = name;
        break;
      }
      case "--dns": {
        const mode = argv[++i] as any;
        if (mode !== "synthetic" && mode !== "trusted" && mode !== "open") {
          console.error("--dns must be one of: synthetic, trusted, open");
          process.exit(1);
        }
        args.dnsMode = mode;
        break;
      }
      case "--dns-trusted-server": {
        const ip = argv[++i];
        if (!ip) {
          console.error("--dns-trusted-server requires an argument");
          process.exit(1);
        }
        if (net.isIP(ip) !== 4) {
          console.error("--dns-trusted-server must be a valid IPv4 address");
          process.exit(1);
        }
        args.dnsTrustedServers.push(ip);
        break;
      }
      case "--dns-synthetic-host-mapping": {
        const mode = argv[++i] as any;
        if (mode !== "single" && mode !== "per-host") {
          console.error(
            "--dns-synthetic-host-mapping must be one of: single, per-host",
          );
          process.exit(1);
        }
        args.dnsSyntheticHostMapping = mode;
        break;
      }
      case "--tcp-map": {
        const spec = argv[++i];
        if (!spec) {
          console.error("--tcp-map requires an argument");
          process.exit(1);
        }
        try {
          const mapping = parseTcpMapSpec(spec);
          args.tcpHostMappings[mapping.key] = mapping.value;
        } catch (err) {
          console.error(errorMessage(err));
          process.exit(1);
        }
        break;
      }
      case "--ssh-allow-host": {
        const host = argv[++i];
        if (!host) {
          console.error("--ssh-allow-host requires a host argument");
          process.exit(1);
        }
        args.sshAllowedHosts.push(host);
        break;
      }
      case "--ssh-agent": {
        const next = argv[i + 1];
        if (next && !next.startsWith("--") && next !== "-h") {
          i += 1;
          args.sshAgent = resolveSshAgent(next);
        } else {
          args.sshAgent = resolveSshAgent();
        }
        break;
      }
      case "--ssh-known-hosts": {
        const file = argv[++i];
        if (!file) {
          console.error("--ssh-known-hosts requires a path argument");
          process.exit(1);
        }
        args.sshKnownHostsFiles.push(file);
        break;
      }
      case "--ssh-credential": {
        const spec = argv[++i];
        if (!spec) {
          console.error("--ssh-credential requires an argument");
          process.exit(1);
        }
        try {
          args.sshCredentials.push(parseSshCredential(spec));
        } catch (err) {
          console.error(errorMessage(err));
          process.exit(1);
        }
        break;
      }
      case "--disable-websockets": {
        args.disableWebSockets = true;
        break;
      }
      case "--listen": {
        args.listen = true;
        const spec = argv[i + 1];

        // --listen optionally accepts a value. If the next token looks like a
        // long option ("--foo"), treat it as another flag; otherwise treat it
        // as the listen spec even if it starts with "-" (so "--listen -1"
        // errors instead of being silently ignored).
        if (spec && !spec.startsWith("--") && spec !== "-h") {
          i += 1;
          const parsed = parseListenSpec(spec);
          args.listenHost = parsed.host;
          args.listenPort = parsed.port;
        }
        break;
      }
      case "--ssh":
        args.ssh = true;
        break;
      case "--ssh-user": {
        const user = argv[++i];
        if (!user) {
          console.error("--ssh-user requires an argument");
          process.exit(1);
        }
        args.sshUser = user;
        break;
      }
      case "--ssh-port": {
        const raw = argv[++i];
        if (!raw) {
          console.error("--ssh-port requires an argument");
          process.exit(1);
        }
        const port = Number(raw);
        if (!Number.isInteger(port) || port < 0 || port > 65535) {
          console.error("--ssh-port must be an integer between 0 and 65535");
          process.exit(1);
        }
        args.sshPort = port;
        break;
      }
      case "--ssh-listen": {
        const host = argv[++i];
        if (!host) {
          console.error("--ssh-listen requires an argument");
          process.exit(1);
        }
        args.sshListen = host;
        break;
      }
      case "--cwd": {
        const cwd = argv[++i];
        if (!cwd) {
          console.error("--cwd requires an argument");
          process.exit(1);
        }
        args.cwd = cwd;
        break;
      }
      case "--env": {
        const env = argv[++i];
        if (!env) {
          console.error("--env requires an argument");
          process.exit(1);
        }
        args.env!.push(env);
        break;
      }
      case "--resume": {
        const resume = argv[++i];
        if (!resume) {
          console.error("--resume requires an argument");
          process.exit(1);
        }
        args.resume = resume;
        break;
      }
      case "--help":
      case "-h":
        bashUsage();
        process.exit(0);
      default:
        console.error(`Unknown argument: ${arg}`);
        bashUsage();
        process.exit(1);
    }
  }

  return args;
}

async function runBash(argv: string[]) {
  const args = parseBashArgs(argv);
  args.secrets = await resolveSecretHosts(args.secrets);
  const vmOptions = buildVmOptions(args);
  if (args.printConfigure) {
    try {
      await printNativeConfigure(vmOptions, args.resume);
    } catch (err) {
      renderCliError(err);
      process.exit(1);
    }
    process.exit(0);
  }
  let vm: VM | null = null;
  let ingressAccess: { url: string; close(): Promise<void> } | null = null;
  let exitCode = 1;

  try {
    if (args.resume) {
      const checkpointPath = resolveResumeCheckpoint(args.resume);
      const checkpoint = VmCheckpoint.load(checkpointPath);
      vm = (await checkpoint.resume(vmOptions)) as VM;
    } else {
      // Use VM.create() to ensure guest assets are available
      vm = await VM.create({
        ...vmOptions,
      });
    }

    if (args.ssh) {
      const access = await vm.enableSsh({
        user: args.sshUser,
        listenHost: args.sshListen,
        listenPort: args.sshPort,
      });
      process.stderr.write(`SSH enabled: ${access.command}\n`);
    }

    if (args.listen) {
      ingressAccess = await vm.enableIngress({
        listenHost: args.listenHost,
        listenPort: args.listenPort,
        allowWebSockets: args.disableWebSockets ? false : undefined,
      });
      process.stderr.write(`Ingress enabled: ${ingressAccess.url}\n`);
      process.stderr.write(
        "Configure routes by editing /etc/gondolin/listeners inside the VM.\n",
      );
    }

    // Start the shell (or custom command) without using ExecProcess.attach() so we can implement
    // a CLI-local escape hatch (Ctrl-]) that always regains control.
    const proc = vm.shell({
      attach: false,
      cwd: args.cwd,
      command: args.command ?? getDefaultInteractiveShellCommand(),
      env: args.env && args.env.length > 0 ? args.env : undefined,
    });

    const stdin = process.stdin as NodeJS.ReadStream;
    const stdout = process.stdout as NodeJS.WriteStream;
    const stderr = process.stderr as NodeJS.WriteStream;

    const ESCAPE_BYTE = 0x1d; // Ctrl-]

    const { promise: escapePromise, resolve: resolveEscape } =
      Promise.withResolvers<void>();

    // This intentionally shares logic with ExecProcess.attach() via attachTty()
    // to minimize drift while still allowing the CLI-local Ctrl-] escape hatch.
    const { cleanup } = attachTty(
      stdin,
      stdout,
      stderr,
      proc.stdout,
      proc.stderr,
      {
        write: (chunk) => proc.write(chunk),
        end: () => proc.end(),
        resize: (rows, cols) => proc.resize(rows, cols),
        escape: {
          byte: ESCAPE_BYTE,
          onEscape: () => {
            // Detach output immediately (Ctrl-] should stop forwarding stdout/stderr too).
            if (proc.stdout) {
              try {
                proc.stdout.unpipe(stdout);
              } catch {
                // ignore
              }
              proc.stdout.pause();
            }
            if (proc.stderr) {
              try {
                proc.stderr.unpipe(stderr);
              } catch {
                // ignore
              }
              proc.stderr.pause();
            }

            process.stderr.write("\n[gondolin] detached (Ctrl-])\n");
            resolveEscape();
          },
        },
      },
    );

    void proc.result.then(
      () => cleanup(),
      () => cleanup(),
    );

    const raced = await Promise.race([
      proc.result.then((result) => ({ type: "result" as const, result })),
      escapePromise.then(() => ({ type: "escape" as const })),
    ]);

    if (raced.type === "escape") {
      // 130 matches typical "terminated by user" conventions (SIGINT-like)
      exitCode = 130;
    } else {
      const result = raced.result;
      if (result.signal !== undefined) {
        process.stderr.write(`process exited due to signal ${result.signal}\n`);
      }
      exitCode = result.exitCode;
    }
  } catch (err) {
    renderCliError(err);
    exitCode = 1;
  } finally {
    if (ingressAccess) {
      try {
        await ingressAccess.close();
      } catch {
        // ignore close errors
      }
    }

    if (vm) {
      try {
        await vm.close();
      } catch {
        // ignore close errors
      }
    }
  }

  process.exit(exitCode);
}

type ListArgs = {
  all: boolean;
};

function parseListArgs(argv: string[]): ListArgs {
  const args: ListArgs = { all: false };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--all") {
      args.all = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      listUsage();
      process.exit(0);
    }

    console.error(`Unknown argument: ${arg}`);
    listUsage();
    process.exit(1);
  }

  return args;
}

function formatAge(createdAt: string): string {
  const ts = new Date(createdAt).getTime();
  if (!Number.isFinite(ts)) return "?";

  const diffMs = Math.max(0, Date.now() - ts);
  const s = Math.floor(diffMs / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  return `${d}d`;
}

async function runList(argv: string[]) {
  const args = parseListArgs(argv);

  // Best-effort cleanup first.
  await gcSessions().catch(() => {
    // ignore
  });

  const sessions = await listSessions();
  const visible = args.all ? sessions : sessions.filter((s) => s.alive);

  if (visible.length === 0) {
    console.log("No running sessions.");
    return;
  }

  const rows = visible.map((entry) => ({
    id: entry.id,
    pid: String(entry.pid),
    age: formatAge(entry.createdAt),
    alive: entry.alive ? "yes" : "no",
    label: entry.label ?? "",
  }));

  const width = {
    id: Math.max("ID".length, ...rows.map((row) => row.id.length)),
    pid: Math.max("PID".length, ...rows.map((row) => row.pid.length)),
    age: Math.max("AGE".length, ...rows.map((row) => row.age.length)),
    alive: Math.max("ALIVE".length, ...rows.map((row) => row.alive.length)),
  };

  const pad = (value: string, len: number) => value.padEnd(len, " ");

  console.log(
    `${pad("ID", width.id)}  ${pad("PID", width.pid)}  ${pad("AGE", width.age)}  ${pad("ALIVE", width.alive)}  LABEL`,
  );

  for (const row of rows) {
    console.log(
      `${pad(row.id, width.id)}  ${pad(row.pid, width.pid)}  ${pad(row.age, width.age)}  ${pad(row.alive, width.alive)}  ${row.label}`,
    );
  }
}

type AttachArgs = {
  sessionId: string;
  command?: string[];
  cwd?: string;
  env: string[];
};

function parseAttachArgs(argv: string[]): AttachArgs {
  if (argv.length === 0) {
    attachUsage();
    process.exit(1);
  }

  const args: AttachArgs = {
    sessionId: "",
    env: [],
  };

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i]!;

    if (arg === "--") {
      if (i + 1 < argv.length) {
        args.command = argv.slice(i + 1);
      }
      break;
    }

    if (arg === "--help" || arg === "-h") {
      attachUsage();
      process.exit(0);
    }

    if (!args.sessionId && !arg.startsWith("-")) {
      args.sessionId = arg;
      i += 1;
      continue;
    }

    if (arg === "--cwd") {
      const value = argv[i + 1];
      if (!value) {
        console.error("--cwd requires an argument");
        process.exit(1);
      }
      args.cwd = value;
      i += 2;
      continue;
    }

    if (arg === "--env") {
      const value = argv[i + 1];
      if (!value) {
        console.error("--env requires an argument");
        process.exit(1);
      }
      args.env.push(value);
      i += 2;
      continue;
    }

    console.error(`Unknown argument: ${arg}`);
    attachUsage();
    process.exit(1);
  }

  if (!args.sessionId) {
    console.error("attach requires a session id");
    attachUsage();
    process.exit(1);
  }

  return args;
}

async function runAttach(argv: string[]) {
  const args = parseAttachArgs(argv);

  await gcSessions().catch(() => {
    // ignore
  });

  const session = await findSession(args.sessionId);
  if (!session?.alive) {
    throw new Error(`session not found or not running: ${args.sessionId}`);
  }

  const command = args.command ?? getDefaultInteractiveShellCommand();
  if (command.length === 0) {
    throw new Error("attach command must not be empty");
  }

  let done = false;
  let exitCode = 1;
  const requestId = 1;

  const stdoutPipe = new PassThrough();
  const stderrPipe = new PassThrough();

  let resolveDone!: (result: { exitCode: number; signal?: number }) => void;
  let rejectDone!: (error: Error) => void;
  const donePromise = new Promise<{ exitCode: number; signal?: number }>(
    (resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    },
  );

  const client = connectToSession(session.socketPath, {
    onJson(message: ServerMessage) {
      if (message.type === "status") {
        return;
      }

      if (message.type === "exec_response") {
        if (message.id !== requestId) return;
        done = true;
        resolveDone({
          exitCode: message.exit_code,
          signal: message.signal,
        });
        return;
      }

      if (message.type === "error") {
        if (message.id !== undefined && message.id !== requestId) return;
        if (
          message.id === requestId &&
          (message.code === "stdin_backpressure" ||
            message.code === "stdin_chunk_too_large")
        ) {
          return;
        }
        done = true;
        rejectDone(new Error(`error ${message.code}: ${message.message}`));
      }
    },
    onBinary(frame: Buffer) {
      const decoded = decodeOutputFrame(frame);
      if (decoded.id !== requestId) return;

      if (decoded.stream === "stdout") {
        stdoutPipe.write(decoded.data);
        client.send({
          type: "exec_window",
          id: requestId,
          stdout: decoded.data.length,
        });
      } else {
        stderrPipe.write(decoded.data);
        client.send({
          type: "exec_window",
          id: requestId,
          stderr: decoded.data.length,
        });
      }
    },
    onClose(error?: Error) {
      if (done) return;
      done = true;
      rejectDone(error ?? new Error("session connection closed"));
    },
  });

  client.send({
    type: "exec",
    id: requestId,
    cmd: command[0]!,
    argv: command.slice(1),
    env: args.env.length > 0 ? args.env : undefined,
    cwd: args.cwd,
    stdin: true,
    pty: true,
    stdout_window: 1024 * 1024,
    stderr_window: 1024 * 1024,
  });

  const procEscapePromise = new Promise<void>((resolve) => {
    const { cleanup } = attachTty(
      process.stdin as NodeJS.ReadStream,
      process.stdout as NodeJS.WriteStream,
      process.stderr as NodeJS.WriteStream,
      stdoutPipe,
      stderrPipe,
      {
        write: (chunk) => {
          client.send({
            type: "stdin",
            id: requestId,
            data: chunk.toString("base64"),
          });
        },
        end: () => {
          client.send({
            type: "stdin",
            id: requestId,
            eof: true,
          });
        },
        resize: (rows, cols) => {
          client.send({
            type: "pty_resize",
            id: requestId,
            rows,
            cols,
          });
        },
        escape: {
          byte: 0x1d,
          onEscape: () => {
            done = true;
            resolve();
          },
        },
      },
    );

    void donePromise.finally(() => cleanup());
  });

  try {
    const raced = await Promise.race([
      donePromise.then((result) => ({ type: "done" as const, result })),
      procEscapePromise.then(() => ({ type: "escape" as const })),
    ]);

    if (raced.type === "escape") {
      process.stderr.write(
        "\n[gondolin] left the session (Ctrl-]); the command is hung up\n",
      );
      exitCode = 130;
    } else {
      if (raced.result.signal !== undefined) {
        process.stderr.write(
          `process exited due to signal ${raced.result.signal}\n`,
        );
      }
      exitCode = raced.result.exitCode;
    }
  } finally {
    stdoutPipe.end();
    stderrPipe.end();
    client.close();
  }

  process.exit(exitCode);
}

type SnapshotArgs = {
  sessionId: string;
  output?: string;
  name?: string;
};

function parseSnapshotArgs(argv: string[]): SnapshotArgs {
  if (argv.length === 0) {
    snapshotUsage();
    process.exit(1);
  }

  const args: SnapshotArgs = {
    sessionId: "",
  };

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i]!;

    if (arg === "--help" || arg === "-h") {
      snapshotUsage();
      process.exit(0);
    }

    if (!args.sessionId && !arg.startsWith("-")) {
      args.sessionId = arg;
      i += 1;
      continue;
    }

    if (arg === "--output") {
      const value = argv[i + 1];
      if (!value) {
        console.error("--output requires an argument");
        process.exit(1);
      }
      args.output = value;
      i += 2;
      continue;
    }

    if (arg === "--name") {
      const value = argv[i + 1];
      if (!value) {
        console.error("--name requires an argument");
        process.exit(1);
      }
      args.name = value;
      i += 2;
      continue;
    }

    console.error(`Unknown argument: ${arg}`);
    snapshotUsage();
    process.exit(1);
  }

  if (!args.sessionId) {
    console.error("snapshot requires a session id");
    snapshotUsage();
    process.exit(1);
  }

  if (args.output && args.name) {
    console.error("--name cannot be combined with --output");
    process.exit(1);
  }

  return args;
}

async function runSnapshot(argv: string[]) {
  const args = parseSnapshotArgs(argv);

  await gcSessions().catch(() => {
    // ignore
  });

  const session = await findSession(args.sessionId);
  if (!session?.alive) {
    throw new Error(`session not found or not running: ${args.sessionId}`);
  }

  const snapshotPath = resolveSnapshotPath(args);
  const requestId = 1;
  // only a new checkpoint counts when the answer is missing
  const before = fileIdentity(snapshotPath);

  let done = false;
  let resolveDone!: (message: SnapshotResponseMessage) => void;
  let rejectDone!: (error: Error) => void;
  const donePromise = new Promise<SnapshotResponseMessage>(
    (resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    },
  );

  const client = connectToSession(session.socketPath, {
    onJson(message: ServerMessage) {
      if (message.type === "status") {
        return;
      }

      if (message.type === "snapshot_response") {
        if (message.id !== requestId) return;
        done = true;
        resolveDone(message);
        return;
      }

      if (message.type === "error") {
        if (message.id !== undefined && message.id !== requestId) return;
        done = true;
        rejectDone(new Error(`error ${message.code}: ${message.message}`));
      }
    },
    onBinary() {
      // snapshot command does not stream binary data
    },
    onClose(error?: Error) {
      if (done) return;

      void (async () => {
        const ready = await waitForCheckpointReady(snapshotPath, before);
        if (done) return;

        if (ready) {
          done = true;
          resolveDone({
            type: "snapshot_response",
            id: requestId,
            path: snapshotPath,
            name: path.basename(snapshotPath, path.extname(snapshotPath)),
          });
          return;
        }

        done = true;
        rejectDone(error ?? new Error("session connection closed"));
      })();
    },
  });

  client.send({
    type: "snapshot",
    id: requestId,
    path: snapshotPath,
  });

  try {
    const result = await donePromise;

    const snapshotId = path.basename(result.path, path.extname(result.path));
    const defaultDir = path.resolve(checkpointBaseDir());
    const snapshotDir = path.dirname(result.path);
    const resumeArg = snapshotDir === defaultDir ? snapshotId : result.path;

    console.log("Snapshot created:");
    console.log(`  ID: ${snapshotId}`);
    console.log(`  PATH: ${result.path}`);
    console.log("Resume with:");
    console.log(`  gondolin bash --resume ${resumeArg}`);
  } finally {
    client.close();
  }
}

// ============================================================================
// Build command
// ============================================================================

function buildUsage() {
  console.log("Usage: gondolin build [options]");
  console.log("       gondolin build cache <info|rm|update> [options]");
  console.log();
  console.log("Build custom guest assets (kernel, initramfs, rootfs).");
  console.log();
  console.log("Options:");
  console.log(
    "  --init-config           Generate a default build configuration",
  );
  console.log(
    "  --config FILE           Use the specified build configuration file",
  );
  console.log(
    "  --output DIR            Output directory for built assets (optional)",
  );
  console.log(
    "  --arch ARCH             Target architecture (aarch64, x86_64)",
  );
  console.log(
    "  --verify DIR            Verify assets in directory against manifest",
  );
  console.log(
    "  --tag REF              Tag the built image in the local image store",
  );
  console.log("  --quiet                 Reduce output verbosity");
  console.log();
  console.log("Workflows:");
  console.log();
  console.log("  1. Generate default config:");
  console.log("     gondolin build --init-config > build-config.json");
  console.log();
  console.log("  2. Edit the config to customize packages, settings, etc.");
  console.log();
  console.log("  3. Build assets and import to local image store:");
  console.log(
    "     gondolin build --config build-config.json --tag default:latest",
  );
  console.log();
  console.log("  4. Run using the tagged image:");
  console.log("     gondolin bash --image default:latest");
  console.log();
  console.log("Quick build (defaults + store import):");
  console.log("  gondolin build");
  console.log();
  console.log("Build and keep an explicit output directory too:");
  console.log("  gondolin build --output ./my-assets --tag default:latest");
  console.log();
  console.log("Verify built assets:");
  console.log("  gondolin build --verify ./my-assets");
  console.log();
  console.log("Manage the Alpine build cache:");
  console.log("  gondolin build cache info");
  console.log("  gondolin build cache rm [--yes]");
  console.log("  gondolin build cache update [--config FILE] [--arch ARCH]");
}

type BuildArgs = {
  initConfig: boolean;
  configFile?: string;
  outputDir?: string;
  arch?: "aarch64" | "x86_64";
  verify?: string;
  /** optional local image ref to update after build */
  tag?: string;
  quiet: boolean;
};

function parseBuildArgs(argv: string[]): BuildArgs {
  const args: BuildArgs = {
    initConfig: false,
    quiet: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--init-config":
        args.initConfig = true;
        break;
      case "--config": {
        const value = argv[++i];
        if (!value) {
          console.error("--config requires a file path");
          process.exit(1);
        }
        args.configFile = value;
        break;
      }
      case "--output": {
        const value = argv[++i];
        if (!value) {
          console.error("--output requires a directory path");
          process.exit(1);
        }
        args.outputDir = value;
        break;
      }
      case "--arch": {
        const value = argv[++i];
        if (value !== "aarch64" && value !== "x86_64") {
          console.error("--arch must be aarch64 or x86_64");
          process.exit(1);
        }
        args.arch = value;
        break;
      }
      case "--verify": {
        const value = argv[++i];
        if (!value) {
          console.error("--verify requires a directory path");
          process.exit(1);
        }
        args.verify = value;
        break;
      }
      case "--tag": {
        const value = argv[++i];
        if (!value) {
          console.error("--tag requires an image reference");
          process.exit(1);
        }
        args.tag = value;
        break;
      }
      case "--quiet":
      case "-q":
        args.quiet = true;
        break;
      case "--help":
      case "-h":
        buildUsage();
        process.exit(0);
      default:
        console.error(`Unknown argument: ${arg}`);
        buildUsage();
        process.exit(1);
    }
  }

  return args;
}

/** Ask for a yes/no confirmation on the terminal (defaults to no) */
async function confirmDestructive(
  question: string,
  assumeYes: boolean,
): Promise<boolean> {
  if (assumeYes) return true;
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const answer = await rl.question(`${question} [y/N] `);
    if (/^(?:y|yes)$/i.test(answer.trim())) return true;
    console.log("Aborted.");
    return false;
  } finally {
    rl.close();
  }
}

function formatByteSize(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${bytes} B` : `${value.toFixed(1)} ${units[unit]}`;
}

async function runBuildCache(argv: string[]) {
  const [subcommand, ...rest] = argv;

  if (!subcommand || subcommand === "--help" || subcommand === "-h") {
    buildUsage();
    return;
  }

  if (subcommand === "info") {
    if (rest.length > 0) {
      throw new Error(`unexpected argument for build cache info: ${rest[0]}`);
    }
    const info = inspectAlpineBuildCache();
    console.log(`Alpine build cache: ${info.cacheDir}`);
    console.log(`Size: ${formatByteSize(info.sizeBytes)}`);
    console.log(`Package archives: ${info.packageArchiveCount}`);

    if (info.minirootfs.length === 0) {
      console.log("Minirootfs: none");
    } else {
      console.log("Minirootfs:");
      for (const entry of info.minirootfs) {
        console.log(
          `  Alpine ${entry.version} (${entry.arch}), cached ${entry.modifiedAt}`,
        );
      }
    }

    if (info.indexes.length === 0) {
      console.log("Repository indexes: none");
    } else {
      console.log("Repository indexes:");
      for (const index of info.indexes) {
        console.log(`  ${index.file}, cached ${index.modifiedAt}`);
        for (const pkg of index.kernelPackages) {
          console.log(`    ${pkg.name}: ${pkg.version}`);
        }
      }
    }
    return;
  }

  if (subcommand === "rm") {
    let assumeYes = false;
    for (const arg of rest) {
      if (arg === "--yes" || arg === "-y") {
        assumeYes = true;
        continue;
      }
      throw new Error(`unexpected argument for build cache rm: ${arg}`);
    }

    if (
      !(await confirmDestructive(
        `Remove Alpine build cache at ${alpineBuildCacheDirectory()}?`,
        assumeYes,
      ))
    ) {
      return;
    }

    const removed = removeAlpineBuildCache();
    console.log(
      `Removed ${removed.removedEntries} cache entries (${formatByteSize(removed.removedBytes)}).`,
    );
    return;
  }

  if (subcommand === "update") {
    let configFile: string | undefined;
    let arch: "aarch64" | "x86_64" | undefined;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!;
      if (arg === "--config") {
        const value = rest[++i];
        if (!value) throw new Error("--config requires a file path");
        configFile = value;
        continue;
      }
      if (arg === "--arch") {
        const value = rest[++i];
        if (value !== "aarch64" && value !== "x86_64") {
          throw new Error("--arch must be aarch64 or x86_64");
        }
        arch = value;
        continue;
      }
      throw new Error(`unexpected argument for build cache update: ${arg}`);
    }

    let config = getDefaultBuildConfig();
    if (configFile) {
      const configPath = path.resolve(configFile);
      if (!fs.existsSync(configPath)) {
        throw new Error(`Config file not found: ${configPath}`);
      }
      config = parseBuildConfig(fs.readFileSync(configPath, "utf8"));
    }
    if (config.distro !== "alpine") {
      throw new Error("build cache update currently supports Alpine only");
    }
    if (arch) config.arch = arch;

    const alpine = config.alpine ?? { version: "3.23.7" };
    console.log(
      `Updating Alpine ${alpine.branch ?? alpine.version} package indexes for ${config.arch}...`,
    );
    const indexes = await updateAlpineBuildCache({
      arch: config.arch,
      version: alpine.version,
      branch: alpine.branch,
      mirror: alpine.mirror,
    });
    for (const index of indexes) {
      console.log(`Updated ${index}`);
    }
    return;
  }

  throw new Error(`unknown build cache command: ${subcommand}`);
}

async function runBuild(argv: string[]) {
  if (argv[0] === "cache") {
    await runBuildCache(argv.slice(1));
    return;
  }

  const args = parseBuildArgs(argv);

  // Handle --init-config
  if (args.initConfig) {
    const config = getDefaultBuildConfig();
    if (args.arch) {
      config.arch = args.arch;
    }
    console.log(serializeBuildConfig(config));
    return;
  }

  // Handle --verify
  if (args.verify) {
    const assetDir = path.resolve(args.verify);
    const manifest = loadAssetManifest(assetDir);

    if (!manifest) {
      console.error(`No manifest found in ${assetDir}`);
      process.exit(1);
    }

    console.log(`Verifying assets in ${assetDir}...`);
    console.log(`Build time: ${manifest.buildTime}`);
    console.log(`Architecture: ${manifest.config.arch}`);
    console.log(`Distribution: ${manifest.config.distro}`);

    if (verifyAssets(assetDir)) {
      console.log("✓ All assets verified successfully");
      process.exit(0);
    } else {
      console.error("✗ Asset verification failed");
      process.exit(1);
    }
  }

  // Load or create config
  let config: BuildConfig;
  let configDir: string | undefined;
  if (args.configFile) {
    const configPath = path.resolve(args.configFile);
    configDir = path.dirname(configPath);
    if (!fs.existsSync(configPath)) {
      console.error(`Config file not found: ${configPath}`);
      process.exit(1);
    }
    const configContent = fs.readFileSync(configPath, "utf8");
    try {
      config = parseBuildConfig(configContent);
    } catch (err) {
      const message = errorMessage(err);
      console.error(`Failed to parse config: ${message}`);
      process.exit(1);
    }
  } else {
    config = getDefaultBuildConfig();
  }

  // Override arch if specified
  if (args.arch) {
    config.arch = args.arch;
  }

  const cleanupOutputDir = args.outputDir === undefined;
  const outputDir = path.resolve(
    args.outputDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-build-")),
  );

  // Run the build
  try {
    const result = await buildAssets(config, {
      outputDir,
      configDir,
      verbose: !args.quiet,
    });

    const imported = importImageFromDirectory(result.outputDir);

    let taggedRef: string | null = null;
    if (args.tag) {
      setImageRef(args.tag, imported.buildId, imported.arch);
      taggedRef = args.tag;
    }

    if (!args.quiet) {
      console.log();
      console.log("Build successful!");
      console.log(`  Build ID: ${imported.buildId}`);
      console.log(`  Image object: ${imported.assetDir}`);
      if (!cleanupOutputDir) {
        console.log(`  Output directory: ${result.outputDir}`);
        console.log(`  Manifest: ${result.manifestPath}`);
      }
      if (taggedRef) {
        console.log(`  Tagged image: ${taggedRef}`);
      }
      console.log();
      console.log("To use this image:");
      if (taggedRef) {
        console.log(`  gondolin bash --image ${taggedRef}`);
      } else {
        console.log(`  gondolin bash --image ${imported.buildId}`);
        console.log(
          `  gondolin image tag ${imported.buildId} my-image:latest  # optional alias`,
        );
      }
      if (!cleanupOutputDir) {
        console.log();
        console.log("To use explicit asset paths:");
        console.log(`  GONDOLIN_GUEST_DIR=${result.outputDir} gondolin bash`);
      }
    }
  } catch (err) {
    const message = errorMessage(err);
    throw new Error(`Build failed: ${message}`);
  } finally {
    if (cleanupOutputDir) {
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  }
}

function toolsUsage() {
  console.log("Usage: gondolin tools <command> [options]");
  console.log();
  console.log("Inspect and manage Gondolin helper tools.");
  console.log();
  console.log("Commands:");
  console.log("  trufflehog [--install] [--json]");
  console.log("      Show managed trufflehog helper status");
  console.log("      --install downloads it if missing");
}

async function runTools(argv: string[]) {
  const [subcommand, ...rest] = argv;

  if (
    !subcommand ||
    subcommand === "--help" ||
    subcommand === "-h" ||
    subcommand === "help"
  ) {
    toolsUsage();
    process.exit(subcommand ? 0 : 1);
  }

  switch (subcommand) {
    case "trufflehog": {
      let install = false;
      let asJson = false;

      for (const arg of rest) {
        if (arg === "--help" || arg === "-h") {
          toolsUsage();
          return;
        }
        if (arg === "--install") {
          install = true;
          continue;
        }
        if (arg === "--json") {
          asJson = true;
          continue;
        }
        throw new Error(`unexpected argument for tools trufflehog: ${arg}`);
      }

      if (install) {
        await ensureTrufflehogBinary({
          log: (msg) => process.stderr.write(`${msg}\n`),
        });
      }

      const status = await getTrufflehogStatus();
      const source = status.installed ? "managed" : "downloadable";

      if (asJson) {
        console.log(
          JSON.stringify(
            {
              tool: "trufflehog",
              version: status.version,
              platform: status.platform,
              source,
              installed: status.installed,
              managedPath: status.managedPath,
              resolvedPath: status.managedPath,
              downloadUrl: status.downloadUrl,
              ref: status.ref,
              buildId: status.buildId,
            },
            null,
            2,
          ),
        );
        return;
      }

      console.log("tool: trufflehog");
      console.log(`ref: ${status.ref}`);
      console.log(`build id: ${status.buildId}`);
      console.log(`version: ${status.version}`);
      console.log(`platform: ${status.platform}`);
      console.log(`source: ${source}`);
      console.log(`installed: ${status.installed ? "yes" : "no"}`);
      console.log(`resolved path: ${status.managedPath}`);
      console.log(`managed path: ${status.managedPath}`);
      console.log(`download url: ${status.downloadUrl}`);
      return;
    }
    default:
      throw new Error(`unknown tools command: ${subcommand}`);
  }
}

function imageUsage() {
  console.log("Usage: gondolin image <command> [options]");
  console.log();
  console.log("Manage local Gondolin image objects and refs.");
  console.log();
  console.log("Commands:");
  console.log("  ls");
  console.log("      List local image refs");
  console.log();
  console.log("  import <ASSET_DIR> [--tag REF]");
  console.log(
    "      Import built guest assets into the local image object store",
  );
  console.log();
  console.log("  tag <SOURCE> <TARGET> [--arch aarch64|x86_64]");
  console.log("      Create or update a ref to point at an image");
  console.log();
  console.log(
    "  rm <BUILD_ID|REF> [--force] [--yes] | rm --untagged [--yes] | rm --all [--yes]",
  );
  console.log("      Remove local image tags or objects after confirmation");
  console.log();
  console.log("  inspect <SELECTOR> [--arch aarch64|x86_64]");
  console.log(
    "      Show details for a path, build id, or ref (pulls from registry if needed)",
  );
  console.log();
  console.log("  pull <SELECTOR> [--arch aarch64|x86_64]");
  console.log(
    "      Ensure a selector is available locally via the builtin registry",
  );
}

function parseImageArchOption(value: string): ImageArch {
  if (value === "aarch64" || value === "x86_64") {
    return value;
  }
  throw new Error("--arch must be one of: aarch64, x86_64");
}

async function runImage(argv: string[]) {
  const [subcommand, ...rest] = argv;

  if (
    !subcommand ||
    subcommand === "--help" ||
    subcommand === "-h" ||
    subcommand === "help"
  ) {
    imageUsage();
    process.exit(subcommand ? 0 : 1);
  }

  switch (subcommand) {
    case "ls": {
      if (rest.includes("--help") || rest.includes("-h")) {
        imageUsage();
        return;
      }
      const refs = listImageRefs();
      const untagged = listUntaggedImages();
      if (refs.length === 0 && untagged.length === 0) {
        console.log("No local images found.");
        return;
      }
      for (const ref of refs) {
        const targets = [
          ref.targets.aarch64 ? `aarch64=${ref.targets.aarch64}` : null,
          ref.targets.x86_64 ? `x86_64=${ref.targets.x86_64}` : null,
        ]
          .filter(Boolean)
          .join(" ");
        console.log(`${ref.reference}${targets ? `  ${targets}` : ""}`);
      }
      for (const image of untagged) {
        console.log(`<untagged>  ${image.arch}=${image.buildId}`);
      }
      return;
    }

    case "import": {
      let assetDir: string | undefined;
      let tag: string | undefined;

      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i]!;
        if (arg === "--help" || arg === "-h") {
          imageUsage();
          return;
        }
        if (arg === "--tag") {
          const value = rest[++i];
          if (!value) {
            throw new Error("--tag requires an image reference");
          }
          tag = value;
          continue;
        }
        if (!assetDir) {
          assetDir = arg;
          continue;
        }
        throw new Error(`unexpected argument for image import: ${arg}`);
      }

      if (!assetDir) {
        throw new Error("image import requires <ASSET_DIR>");
      }

      const imported = importImageFromDirectory(assetDir);
      console.log(`Imported buildId: ${imported.buildId}`);
      console.log(`  arch: ${imported.arch}`);
      console.log(`  object: ${imported.assetDir}`);
      console.log(
        `  status: ${imported.created ? "created" : "already-present"}`,
      );

      if (tag) {
        setImageRef(tag, imported.buildId, imported.arch);
        console.log(`  tag: ${tag}`);
      }
      return;
    }

    case "tag": {
      let source: string | undefined;
      let target: string | undefined;
      let arch: ImageArch | undefined;

      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i]!;
        if (arg === "--help" || arg === "-h") {
          imageUsage();
          return;
        }
        if (arg === "--arch") {
          const value = rest[++i];
          if (!value) {
            throw new Error("--arch requires a value");
          }
          arch = parseImageArchOption(value);
          continue;
        }

        if (!source) {
          source = arg;
          continue;
        }
        if (!target) {
          target = arg;
          continue;
        }

        throw new Error(`unexpected argument for image tag: ${arg}`);
      }

      if (!source || !target) {
        throw new Error("image tag requires <SOURCE> and <TARGET>");
      }

      const updated = tagImage(source, target, arch);
      console.log(`Updated ${updated.reference}`);
      if (updated.targets.aarch64) {
        console.log(`  aarch64: ${updated.targets.aarch64}`);
      }
      if (updated.targets.x86_64) {
        console.log(`  x86_64: ${updated.targets.x86_64}`);
      }
      return;
    }

    case "rm": {
      let selector: string | undefined;
      let force = false;
      let assumeYes = false;
      let untagged = false;
      let all = false;

      for (const arg of rest) {
        if (arg === "--help" || arg === "-h") {
          imageUsage();
          return;
        }
        if (arg === "--force" || arg === "-f") {
          force = true;
          continue;
        }
        if (arg === "--yes" || arg === "-y") {
          assumeYes = true;
          continue;
        }
        if (arg === "--untagged") {
          untagged = true;
          continue;
        }
        if (arg === "--all") {
          all = true;
          continue;
        }
        if (!selector) {
          selector = arg;
          continue;
        }
        throw new Error(`unexpected argument for image rm: ${arg}`);
      }

      const modes = Number(Boolean(selector)) + Number(untagged) + Number(all);
      if (modes !== 1) {
        throw new Error(
          "image rm requires exactly one of <BUILD_ID|REF>, --untagged, or --all",
        );
      }
      if (force && !selector) {
        throw new Error("--force requires a build id or image ref");
      }

      const description = all
        ? "all local images"
        : untagged
          ? "all untagged local images"
          : `local image ${selector}`;
      if (!(await confirmDestructive(`Remove ${description}?`, assumeYes))) {
        return;
      }

      const removed = all
        ? removeAllImages()
        : untagged
          ? { removedRefs: [], ...removeUntaggedImages() }
          : removeImage(selector!, { force });
      for (const ref of removed.removedRefs) {
        console.log(`Untagged: ${ref.reference} (${ref.arch})`);
      }
      for (const buildId of removed.removedBuildIds) {
        console.log(`Deleted: ${buildId}`);
      }
      return;
    }

    case "inspect": {
      let selector: string | undefined;
      let arch: ImageArch | undefined;

      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i]!;
        if (arg === "--help" || arg === "-h") {
          imageUsage();
          return;
        }
        if (arg === "--arch") {
          const value = rest[++i];
          if (!value) {
            throw new Error("--arch requires a value");
          }
          arch = parseImageArchOption(value);
          continue;
        }

        if (!selector) {
          selector = arg;
          continue;
        }

        throw new Error(`unexpected argument for image inspect: ${arg}`);
      }

      if (!selector) {
        throw new Error("image inspect requires <SELECTOR>");
      }

      const resolved = await ensureImageSelector(selector, arch);
      const manifest = loadAssetManifest(resolved.assetDir);

      console.log(`selector: ${resolved.selector}`);
      console.log(`source: ${resolved.source}`);
      console.log(`assetDir: ${resolved.assetDir}`);
      if (resolved.buildId) {
        console.log(`buildId: ${resolved.buildId}`);
      }
      if (resolved.arch) {
        console.log(`arch: ${resolved.arch}`);
      }
      if (manifest) {
        console.log(
          `manifest: ${path.join(resolved.assetDir, "manifest.json")}`,
        );
      }
      return;
    }

    case "pull": {
      let selector: string | undefined;
      let arch: ImageArch | undefined;

      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i]!;
        if (arg === "--help" || arg === "-h") {
          imageUsage();
          return;
        }
        if (arg === "--arch") {
          const value = rest[++i];
          if (!value) {
            throw new Error("--arch requires a value");
          }
          arch = parseImageArchOption(value);
          continue;
        }

        if (!selector) {
          selector = arg;
          continue;
        }

        throw new Error(`unexpected argument for image pull: ${arg}`);
      }

      if (!selector) {
        throw new Error("image pull requires <SELECTOR>");
      }

      const resolved = await ensureImageSelector(selector, arch);
      console.log(`Pulled ${resolved.selector}`);
      console.log(`  assetDir: ${resolved.assetDir}`);
      if (resolved.buildId) {
        console.log(`  buildId: ${resolved.buildId}`);
      }
      if (resolved.arch) {
        console.log(`  arch: ${resolved.arch}`);
      }
      return;
    }

    default:
      throw new Error(`unknown image command: ${subcommand}`);
  }
}

/**
 * Global engine flags (before the command): `--engine native|auto`,
 * `--native-command CMD`, `--remote`. They are applied through the
 * environment (`GONDOLIN_ENGINE`, `GONDOLIN_NATIVE_COMMAND`,
 * `GONDOLIN_NATIVE_REMOTE`) so every VM the command creates (including
 * checkpoint resumes) uses them.
 */
function applyGlobalEngineFlags(argv: string[]): string[] {
  const rest = [...argv];
  const fail = (message: string): never => {
    console.error(message);
    usage();
    process.exit(1);
  };
  while (rest.length > 0 && rest[0]!.startsWith("--")) {
    const arg = rest[0]!;
    const [name, inline] = arg.includes("=")
      ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]
      : [arg, undefined];
    const takeValue = (): string => {
      if (inline !== undefined) return inline;
      const value = rest[1];
      if (value === undefined || value.startsWith("--")) {
        fail(`${name} requires an argument`);
      }
      rest.shift();
      return value!;
    };
    if (name === "--engine") {
      const engine = takeValue().trim().toLowerCase();
      if (engine === "node") {
        fail(
          "--engine node: the node engine has been removed; Gondolin always uses the native engine",
        );
      }
      if (engine !== "native" && engine !== "auto") {
        fail(`invalid --engine: ${engine} (expected native or auto)`);
      }
      process.env.GONDOLIN_ENGINE = engine;
    } else if (name === "--native-command") {
      process.env.GONDOLIN_NATIVE_COMMAND = takeValue();
    } else if (name === "--remote") {
      process.env.GONDOLIN_NATIVE_REMOTE = "1";
    } else {
      break;
    }
    rest.shift();
  }
  return rest;
}

/** `gondolin --version`: package version plus the gondolind it resolves. */
function runVersion() {
  let version = "unknown";
  let dir = import.meta.dirname;
  for (let i = 0; i < 6; i++) {
    const pkgPath = path.join(dir, "package.json");
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        name?: string;
        version?: string;
      };
      if (pkg.name === "@earendil-works/gondolin" && pkg.version) {
        version = pkg.version;
        break;
      }
    }
    dir = path.dirname(dir);
  }
  console.log(`gondolin ${version}`);
  let native: string;
  try {
    native = nativeDaemonCommand(resolveNativeBinary()).join(" ");
  } catch (err) {
    native = `not available (${err instanceof Error ? err.message : String(err)})`;
  }
  console.log(`gondolind: ${native}`);
}

async function main() {
  const [command, ...args] = applyGlobalEngineFlags(process.argv.slice(2));

  if (
    !command ||
    command === "help" ||
    command === "--help" ||
    command === "-h"
  ) {
    usage();
    process.exit(command ? 0 : 1);
  }

  switch (command) {
    case "version":
    case "--version":
    case "-V":
      runVersion();
      return;
    case "exec":
      await runExec(args);
      return;
    case "bash":
      await runBash(args);
      return;
    case "serve":
      await runServe(args);
      return;
    case "list":
      await runList(args);
      return;
    case "attach":
      await runAttach(args);
      return;
    case "snapshot":
      await runSnapshot(args);
      return;
    case "build":
      await runBuild(args);
      return;
    case "image":
      await runImage(args);
      return;
    case "tools":
      await runTools(args);
      return;
    default:
      console.error(`Unknown command: ${command}`);
      usage();
      process.exit(1);
  }
}

function isMainModule(moduleUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }

  const entryPath = fs.realpathSync.native(path.resolve(entry));
  const modulePath = fs.realpathSync.native(fileURLToPath(moduleUrl));
  return entryPath === modulePath;
}

export const __test = {
  buildVmOptions,
  parseHostSecret,
};

/** Runs the CLI against `process.argv`; used by the `bin/gondolin.js` shim */
export function run(): void {
  main().catch((err) => {
    renderCliError(err);
    process.exit(1);
  });
}

if (isMainModule(import.meta.url)) {
  run();
}
