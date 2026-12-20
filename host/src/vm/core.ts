import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import type { Duplex, Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

import { AsyncSingleflight } from "../utils/async.ts";

import { inferDiskFormatFromPath, parseDiskSizeToBytes } from "./disk.ts";
import {
  VmCheckpoint,
  registerVmCreate,
  type VmCheckpointData,
} from "../checkpoint.ts";
import { loadAssetManifest } from "../assets.ts";
import { isRootfsMode, type RootfsMode } from "../build/config.ts";

import {
  type ErrorMessage,
  type ExecResponseMessage,
  type StatusMessage,
  type StdinAckMessage,
  decodeOutputFrame,
  type ClientMessage,
} from "../sandbox/control-protocol.ts";
import { NativeSandboxServer } from "../native/server.ts";
import { NativeFsClient, type NativeVfsSpec } from "../native/vfs.ts";
import {
  type NativeRootDisk,
  type SandboxEngine,
  resolveNativeEngineOptions,
  resolveVmEngine,
} from "../native/config.ts";
import { resolveRemoteSandboxOptions } from "../native/remote.ts";
import { assertMacHypervisorEntitlement } from "../utils/krun-entitlement.ts";
import {
  type ResolvedSandboxServerOptions,
  type SandboxServerOptions,
  type SandboxVmm,
  resolveSandboxServerOptions,
  resolveSandboxServerOptionsAsync,
} from "../sandbox/server-options.ts";
import type { SandboxConnection } from "../sandbox/client.ts";
import type { SandboxState } from "../sandbox/control-protocol.ts";
import {
  SessionIpcServer,
  gcSessions,
  registerSession,
  SESSION_FEATURES,
  sessionSocketPath,
  unregisterSession,
} from "../session-registry.ts";
import {
  createMitmCaProvider,
  mitmCaSetters,
  resolveMitmMounts,
} from "./mitm-vfs.ts";
import type { EnvInput, VMOptions, VmVfsOptions } from "./types.ts";
import {
  buildShellEnv,
  envInputToEntries,
  mapToEnvArray,
  mergeEnvInputs,
  parseEnvEntry,
  resolveEnvNumber,
} from "../utils/env.ts";
import {
  defaultDebugLog,
  resolveDebugFlags,
  type DebugComponent,
  type DebugLogFn,
} from "../debug.ts";
import {
  IngressGateway,
  type EnableIngressOptions,
  type IngressAccess,
  type IngressRoute,
  createGondolinEtcHooks,
  createGondolinEtcMount,
} from "../ingress.ts";
import { MemoryProvider, type VirtualProvider } from "../vfs/node/index.ts";
import {
  type SandboxVfsProvider,
  type VfsHooks,
  composeVfsHooks,
  wrapProvider,
} from "../vfs/provider.ts";
import {
  MountRouterProvider,
  listMountPaths,
  normalizeMountMap,
  normalizeMountPath,
} from "../vfs/mounts.ts";
import { VmFsController, type VmFs } from "./fs.ts";
import {
  ExecProcess,
  type ExecResult,
  type ExecOptions,
  type ExecSession,
  createExecSession,
  finishExecSession,
  rejectExecSession,
  resolveOutputMode,
  applyOutputChunk,
  ackStdin,
  STDIN_HIGH_WATER_BYTES,
  addPendingStdin,
  waitStdinDrain,
  normalizeCommand,
  toAsyncIterable,
} from "../exec.ts";
import { errorMessage } from "../utils/error.ts";

const MAX_REQUEST_ID = 0xffffffff;
const DEFAULT_STDIN_CHUNK = 32 * 1024;
/** upper bound of one stdin message in `bytes` */
const MAX_STDIN_CHUNK = 256 * 1024;
const DEFAULT_VM_START_TIMEOUT_MS = 120000;
const VM_START_TIMEOUT_MS = resolveEnvNumber(
  "GONDOLIN_START_TIMEOUT_MS",
  DEFAULT_VM_START_TIMEOUT_MS,
);

function normalizeStartTimeoutMs(
  value: number | undefined,
  fallback = VM_START_TIMEOUT_MS,
): number {
  const normalizedFallback =
    Number.isFinite(fallback) && fallback > 0
      ? Math.max(1, Math.trunc(fallback))
      : DEFAULT_VM_START_TIMEOUT_MS;

  if (value === undefined) {
    return normalizedFallback;
  }

  if (!Number.isFinite(value)) {
    return normalizedFallback;
  }

  return Math.max(0, Math.trunc(value));
}
const DEFAULT_VFS_READY_TIMEOUT_MS = 30000;
// the mounts land a few ms after the guest reports the VFS ready: poll often
const VFS_READY_SLEEP_SECONDS = resolveEnvNumber(
  "GONDOLIN_VFS_READY_SLEEP_SECONDS",
  0.01,
);
const VFS_READY_TIMEOUT_MS = resolveEnvNumber(
  "GONDOLIN_VFS_READY_TIMEOUT_MS",
  DEFAULT_VFS_READY_TIMEOUT_MS,
);
const VFS_READY_ATTEMPTS = Math.max(
  1,
  Math.ceil(VFS_READY_TIMEOUT_MS / (VFS_READY_SLEEP_SECONDS * 1000)),
);

type ExecInput = string | string[];

type ExecStdin = boolean | string | Buffer | Readable | AsyncIterable<Buffer>;

export type {
  VmFs,
  VmFsAccessOptions,
  VmFsMkdirOptions,
  VmFsListDirOptions,
  VmFsStatOptions,
  VmFsRenameOptions,
  VmFsStat,
  VmFsReadFileOptions,
  VmFsReadFileBufferOptions,
  VmFsReadFileTextOptions,
  VmFsReadFileStreamOptions,
  VmFsWriteFileInput,
  VmFsWriteFileOptions,
  VmFsDeleteOptions,
} from "./fs.ts";
import { linuxSignalNumber } from "../utils/signals.ts";
export type { VMOptions, VmRootfsOptions, VmVfsOptions } from "./types.ts";

export type ShellOptions = {
  /** command to run (default: /bin/bash) */
  command?: string | string[];
  /** environment variables */
  env?: EnvInput;
  /** working directory */
  cwd?: string;
  /** abort signal */
  signal?: AbortSignal;
  /** whether to attach to stdin/stdout/stderr (default: true in a tty) */
  attach?: boolean;
};

export type EnableSshOptions = {
  /** ssh username (default: "root") */
  user?: string;
  /** local listen host (default: 127.0.0.1) */
  listenHost?: string;
  /** local listen port (0 picks an ephemeral port) */
  listenPort?: number;
};

export type SshAccess = {
  /** local host to connect to */
  host: string;
  /** local port to connect to */
  port: number;
  /** ssh username */
  user: string;
  /** path to a temporary private key file */
  identityFile: string;
  /** ready-to-run ssh command */
  command: string;
  /** close the local forwarder and remove temporary key material */
  close(): Promise<void>;
};

export type VMState = SandboxState | "unknown";

/** A stop of a VM ({@link VM.onStop}) */
export type VmStopEvent = {
  /** why, for messages (`VM exited with signal SIGKILL`, the daemon's error) */
  reason: string;
  /** the VMM's exit status, if it exited with one */
  code: number | null;
  /** the signal that ended the VMM (`SIGKILL`), if one did */
  signal: string | null;
  /** the checkpoint this stop is part of (settles once it is written or failed and a session-socket request for it was answered), or null */
  checkpoint: Promise<unknown> | null;
};

export class VM {
  /**
   * Replace the debug log callback.
   *
   * Passing `null` disables debug output.
   */
  setDebugLog(callback: DebugLogFn | null) {
    this.debugLog = callback;
  }
  /** vm session identifier */
  readonly id: string;
  /** guest filesystem operations */
  readonly fs: VmFs;
  private readonly autoStart: boolean;
  private readonly autoRestart: boolean;
  /** `start()` was called (with `autoStart: false` only it boots the VM) */
  private startRequested = false;
  private readonly startTimeoutMs: number;
  private readonly sessionLabel: string | undefined;
  private server: NativeSandboxServer | null;
  /** host engine implementation */
  readonly engine: SandboxEngine;
  /** gondolind runs on another machine (no shared filesystem) */
  readonly remote: boolean;
  private readonly resolvedSandboxOptions: ResolvedSandboxServerOptions;
  /** root disk the daemon prepares (`configure.vm.root_disk`) */
  private readonly rootDisk: NativeRootDisk;
  /** the controller's own disk to delete on close (`sandbox.rootDiskDeleteOnClose`) */
  private deleteOnClosePath: string | null = null;
  private checkpointed = false;
  /** the checkpoint being written (`close()` waits for it) */
  private checkpointInFlight: Promise<unknown> | null = null;
  /** why session-socket snapshot requests are refused, or null */
  private sessionSnapshotsRefused: string | null = null;
  /** {@link checkpointInFlight}, settling once its session-socket request was answered too (stop events carry it) */
  private checkpointAnswered: Promise<unknown> | null = null;
  /** whether `close()` was called; a closed vm must not be restarted */
  private closed = false;
  private readonly baseOptionsForClone: VMOptions;
  private readonly defaultEnv: EnvInput | undefined;
  private connection: SandboxConnection | null = null;
  private connectPromise: Promise<void> | null = null;
  private readonly startSingleflight = new AsyncSingleflight<void>();
  private readonly closeSingleflight = new AsyncSingleflight<void>();
  private startupGeneration = 0;
  private statusPromise: Promise<SandboxState> | null = null;
  private statusResolve: ((state: SandboxState) => void) | null = null;
  private statusReject: ((error: Error) => void) | null = null;
  private state: SandboxState | "unknown" = "unknown";
  private stopListeners = new Set<(event: VmStopEvent) => void>();
  /** errors without a request id so far, and the last one (a failed start) */
  private sessionErrors = 0;
  private lastSessionError: Error | null = null;
  private stateWaiters: Array<{
    state: SandboxState;
    resolve: () => void;
    reject: (error: Error) => void;
  }> = [];
  private sessions = new Map<number, ExecSession>();
  private nextId = 1;
  private vfs: SandboxVfsProvider | null;
  private readonly fuseMount: string;
  private readonly fuseBinds: string[];
  private readonly shortcutBindMounts: string[];
  private bootSent = false;
  /** the VM ran once (`running` after a `boot`): stopped, it then needs an explicit restart without autoRestart, whatever connection it has */
  private bootedOnce = false;
  private vfsReadyPromise: Promise<void> | null = null;
  private rootfsGuestResizePending = false;
  private rootfsGuestResizeDone = false;
  private vmmChecked = false;
  private debugLog: DebugLogFn | null = null;
  private debugListener:
    | ((component: DebugComponent, message: string) => void)
    | null = null;
  private sshAccess: SshAccess | null = null;
  private gondolinEtc: ReturnType<typeof createGondolinEtcMount> | null = null;
  private ingressAccess: IngressAccess | null = null;
  private sessionIpc: SessionIpcServer | null = null;

  /**
   * Create a VM instance, downloading guest assets if needed.
   *
   * This is the recommended way to create a VM in production, as it will
   * automatically download the guest image if it's not available locally.
   *
   * @param options VM configuration options
   * @returns A configured VM instance
   */
  static async create(options: VMOptions = {}): Promise<VM> {
    if (options.rootfs?.size !== undefined) {
      parseDiskSizeToBytes(options.rootfs.size);
    }

    // Resolve sandbox options with async asset fetching
    const sandboxOptions: SandboxServerOptions = { ...options.sandbox };

    // Build the combined sandbox options
    if (options.httpHooks && sandboxOptions.httpHooks === undefined) {
      sandboxOptions.httpHooks = options.httpHooks;
    }
    if (options.dns && sandboxOptions.dns === undefined) {
      sandboxOptions.dns = options.dns;
    }
    if (options.ssh && sandboxOptions.ssh === undefined) {
      sandboxOptions.ssh = options.ssh;
    }
    if (
      options.maxHttpBodyBytes !== undefined &&
      sandboxOptions.maxHttpBodyBytes === undefined
    ) {
      sandboxOptions.maxHttpBodyBytes = options.maxHttpBodyBytes;
    }
    if (
      options.maxHttpResponseBodyBytes !== undefined &&
      (sandboxOptions as any).maxHttpResponseBodyBytes === undefined
    ) {
      (sandboxOptions as any).maxHttpResponseBodyBytes =
        options.maxHttpResponseBodyBytes;
    }
    if (
      options.allowWebSockets !== undefined &&
      sandboxOptions.allowWebSockets === undefined
    ) {
      sandboxOptions.allowWebSockets = options.allowWebSockets;
    }
    if (options.tcp && sandboxOptions.tcp === undefined) {
      sandboxOptions.tcp = options.tcp;
    }
    if (options.memory && sandboxOptions.memory === undefined) {
      sandboxOptions.memory = options.memory;
    }
    if (options.cpus && sandboxOptions.cpus === undefined) {
      sandboxOptions.cpus = options.cpus;
    }
    if (options.tmpfs !== undefined && sandboxOptions.tmpfs === undefined) {
      sandboxOptions.tmpfs = options.tmpfs;
    }

    // A remote daemon resolves (and downloads) its own image
    const native = resolveNativeEngineOptions(options.native);
    resolveVmEngine(options.engine, native);
    if (native.remote) {
      return new VM(options);
    }

    // Resolve options with asset fetching
    const resolvedSandboxOptions =
      await resolveSandboxServerOptionsAsync(sandboxOptions);

    // Create VM with pre-resolved options
    return new VM(options, resolvedSandboxOptions);
  }

  /**
   * Create a VM instance synchronously.
   *
   * This constructor requires that guest assets are available locally (either
   * in a development checkout or via GONDOLIN_GUEST_DIR). For automatic asset
   * downloading, use the async `VM.create()` factory instead.
   *
   * @param options VM configuration options
   * @param resolvedSandboxOptions Optional pre-resolved sandbox options (from VM.create())
   */
  constructor(
    options: VMOptions = {},
    resolvedSandboxOptions?: ResolvedSandboxServerOptions,
  ) {
    this.id = randomUUID();
    const native = resolveNativeEngineOptions(options.native);
    this.engine = resolveVmEngine(options.engine, native);
    this.remote = Boolean(native.remote);
    this.baseOptionsForClone = { ...options };
    this.autoStart = options.autoStart ?? true;
    this.autoRestart = Boolean(options.sandbox?.autoRestart);
    this.startTimeoutMs = normalizeStartTimeoutMs(options.startTimeoutMs);
    this.sessionLabel = options.sessionLabel ?? process.argv.join(" ");
    const rootfsSizeBytes =
      options.rootfs?.size === undefined
        ? null
        : parseDiskSizeToBytes(options.rootfs.size);
    const mitmMounts = resolveMitmMounts(
      options.vfs,
      options.sandbox?.mitmCertDir,
      options.sandbox?.netEnabled ?? true,
    );

    // Inject a guarded /etc/gondolin mount (host-authoritative ingress configuration)
    let gondolinMounts: Record<string, VirtualProvider> = {};
    let gondolinHooks: VfsHooks = {};
    if (options.vfs !== null) {
      const mountPaths = listMountPaths(options.vfs?.mounts);
      if (!mountPaths.includes("/etc/gondolin")) {
        const etcProvider = new MemoryProvider();
        this.gondolinEtc = createGondolinEtcMount(etcProvider);
        gondolinMounts = {
          "/etc/gondolin": etcProvider,
        };
        gondolinHooks = createGondolinEtcHooks(
          this.gondolinEtc.listeners,
          etcProvider,
        ) as VfsHooks;
      }
    }

    const mergedHooks = composeVfsHooks(options.vfs?.hooks, gondolinHooks);
    const vfsOptions =
      options.vfs === null
        ? null
        : {
            ...(options.vfs ?? {}),
            hooks: mergedHooks,
          };

    const resolvedVfs = resolveVmVfs(vfsOptions, {
      ...mitmMounts,
      ...gondolinMounts,
    });
    this.vfs = resolvedVfs.provider;
    this.defaultEnv = options.env;
    let fuseMounts = resolvedVfs.mounts;
    let fuseConfig = resolveFuseConfig(options.vfs, fuseMounts);
    this.fuseMount = fuseConfig.fuseMount;
    this.fuseBinds = fuseConfig.fuseBinds;

    const caSetters = mitmCaSetters(mitmMounts);
    const sandboxOptions: SandboxServerOptions = { ...options.sandbox };
    if (sandboxOptions.vfsProvider && options.vfs) {
      throw new Error("VM cannot specify both vfs and sandbox.vfsProvider");
    }
    if (sandboxOptions.vfsProvider) {
      const injectedMounts = resolveMitmMounts(
        undefined,
        sandboxOptions.mitmCertDir,
        sandboxOptions.netEnabled ?? true,
      );
      caSetters.push(...mitmCaSetters(injectedMounts));
      if (Object.keys(injectedMounts).length > 0) {
        const normalized = normalizeMountMap({
          "/": sandboxOptions.vfsProvider,
          ...injectedMounts,
        });
        this.vfs = wrapProvider(new MountRouterProvider(normalized), {});
        fuseMounts = { "/": sandboxOptions.vfsProvider, ...injectedMounts };
      } else {
        this.vfs = wrapProvider(sandboxOptions.vfsProvider, {});
        fuseMounts = { "/": sandboxOptions.vfsProvider };
      }
      fuseConfig = resolveFuseConfig(options.vfs, fuseMounts);
      this.fuseMount = fuseConfig.fuseMount;
      this.fuseBinds = fuseConfig.fuseBinds;
      sandboxOptions.vfsProvider = this.vfs;
    }
    this.shortcutBindMounts = this.fuseBinds
      .filter((mountPath) => mountPath !== this.fuseMount)
      .sort((a, b) => b.length - a.length);
    const nativeVfs: NativeVfsSpec | undefined = this.vfs
      ? {
          mounts: fuseMounts,
          hooks: sandboxOptions.vfsProvider ? undefined : options.vfs?.hooks,
          fuseMount: this.fuseMount,
          fuseBinds: this.fuseBinds,
          gondolinEtc: this.gondolinEtc
            ? {
                provider: this.gondolinEtc.provider,
                listeners: this.gondolinEtc.listeners,
              }
            : undefined,
        }
      : undefined;

    if (options.httpHooks && sandboxOptions.httpHooks === undefined) {
      sandboxOptions.httpHooks = options.httpHooks;
    }
    if (options.dns && sandboxOptions.dns === undefined) {
      sandboxOptions.dns = options.dns;
    }
    if (options.ssh && sandboxOptions.ssh === undefined) {
      sandboxOptions.ssh = options.ssh;
    }
    if (
      options.maxHttpBodyBytes !== undefined &&
      sandboxOptions.maxHttpBodyBytes === undefined
    ) {
      sandboxOptions.maxHttpBodyBytes = options.maxHttpBodyBytes;
    }
    if (
      options.maxHttpResponseBodyBytes !== undefined &&
      (sandboxOptions as any).maxHttpResponseBodyBytes === undefined
    ) {
      (sandboxOptions as any).maxHttpResponseBodyBytes =
        options.maxHttpResponseBodyBytes;
    }
    if (
      options.allowWebSockets !== undefined &&
      sandboxOptions.allowWebSockets === undefined
    ) {
      sandboxOptions.allowWebSockets = options.allowWebSockets;
    }
    if (options.tcp && sandboxOptions.tcp === undefined) {
      sandboxOptions.tcp = options.tcp;
    }
    if (this.vfs && sandboxOptions.vfsProvider === undefined) {
      sandboxOptions.vfsProvider = this.vfs;
    }
    if (options.memory && sandboxOptions.memory === undefined) {
      sandboxOptions.memory = options.memory;
    }
    if (options.cpus && sandboxOptions.cpus === undefined) {
      sandboxOptions.cpus = options.cpus;
    }
    if (options.tmpfs !== undefined && sandboxOptions.tmpfs === undefined) {
      sandboxOptions.tmpfs = options.tmpfs;
    }

    // Resolve sandbox options (sync) if needed so we can prepare the root disk.
    // Remote daemons resolve assets themselves: no local paths at all.
    const remoteResolution = this.remote
      ? resolveRemoteSandboxOptions(sandboxOptions, native)
      : null;
    const resolved = remoteResolution
      ? remoteResolution.resolved
      : resolvedSandboxOptions
        ? ({ ...resolvedSandboxOptions } as ResolvedSandboxServerOptions)
        : resolveSandboxServerOptions(sandboxOptions);

    // Merge VFS provider into resolved options
    if (this.vfs) {
      (resolved as any).vfsProvider = this.vfs;
    }

    const hasUserRootDiskConfig =
      sandboxOptions.rootDiskPath !== undefined ||
      sandboxOptions.rootDiskFormat !== undefined ||
      sandboxOptions.rootDiskReadOnly !== undefined ||
      sandboxOptions.rootDiskDeleteOnClose !== undefined;

    // The root disk is prepared by the daemon (overlay, memory/readonly
    // modes, size, checkpoint rebasing); local and remote sessions differ
    // only in who names the image's rootfs.
    const size = rootfsSizeBytes ?? undefined;
    if (this.remote) {
      this.rootDisk = {
        path: "",
        format: "",
        mode: native.checkpoint
          ? "checkpoint"
          : (options.rootfs?.mode ?? "auto"),
        size,
      };
    } else {
      const rootfsDisk = {
        path: resolved.rootfsPath,
        format: inferDiskFormatFromPath(resolved.rootfsPath),
      };
      const rootfsMode =
        options.rootfs?.mode ?? resolveManifestRootfsMode(resolved) ?? "cow";
      if (native.checkpoint) {
        this.rootDisk = { ...rootfsDisk, mode: "checkpoint", size };
      } else if (hasUserRootDiskConfig) {
        // (without rootDiskPath configuredRootDisk refuses deleting the rootfs)
        if (
          sandboxOptions.rootDiskDeleteOnClose &&
          sandboxOptions.rootDiskPath !== undefined
        ) {
          this.deleteOnClosePath = sandboxOptions.rootDiskPath;
        }
        try {
          this.rootDisk = configuredRootDisk(resolved, sandboxOptions, size);
        } catch (err) {
          this.cleanupRootDiskSync();
          throw err;
        }
      } else if (
        rootfsMode === "readonly" ||
        rootfsMode === "memory" ||
        rootfsMode === "cow"
      ) {
        if (rootfsMode === "readonly" && size !== undefined) {
          throw new Error(
            "rootfs.size requires a writable root disk (rootfs.mode cannot be readonly)",
          );
        }
        this.rootDisk = { ...rootfsDisk, mode: rootfsMode, size };
      } else {
        throw new Error(`unsupported rootfs mode: ${String(rootfsMode)}`);
      }
    }
    if (size !== undefined) this.rootfsGuestResizePending = true;

    this.resolvedSandboxOptions = resolved;
    const serverInternalOptions = {
      rootDisk: this.rootDisk,
      checkpoint: native.checkpoint,
      native,
      nativeVfs,
      setMitmCaCert: (certPem: string) => {
        for (const set of caSetters) set(certPem);
      },
      remote: remoteResolution
        ? {
            image: remoteResolution.image,
            qemuPath: sandboxOptions.qemuPath,
            krunRunnerPath: sandboxOptions.krunRunnerPath,
            firecrackerPath: sandboxOptions.firecrackerPath,
          }
        : undefined,
    };
    try {
      this.server = new NativeSandboxServer(
        resolved,
        serverInternalOptions,
        options.sandbox,
      );
    } catch (err) {
      this.cleanupRootDiskSync();
      throw err;
    }
    this.fs = new VmFsController({
      start: () => this.startImplicitly(),
      exec: (command, fsOptions = {}) => this.exec(command, fsOptions),
      getServer: () => this.server,
      vfs: this.nativeFsView(),
      fuseMount: this.fuseMount,
      shortcutBindMounts: this.shortcutBindMounts,
    });

    const effectiveDebugFlags = resolvedSandboxOptions
      ? new Set(resolvedSandboxOptions.debug ?? [])
      : resolveDebugFlags(sandboxOptions.debug);

    const anyDebug = effectiveDebugFlags.size > 0;

    if (anyDebug) {
      // If the user didn't provide a debug sink, default to console.log
      this.debugLog =
        options.debugLog === undefined ? defaultDebugLog : options.debugLog;

      // Always attach the listener so `vm.setDebugLog()` can enable logging later.
      this.debugListener = (component, message) => {
        const logger = this.debugLog;
        if (!logger) return;
        try {
          logger(component, message);
        } catch {
          // ignore logger errors
        }
      };
      this.server.on("debug", this.debugListener);
    }
    // the daemon reports every stop of a VMM (after its `stopped` status),
    // and the server one for a daemon that went away while the VM ran
    this.server?.on("exit", (exit: VmmExit) => this.emitStop(exit));
  }

  /**
   * Start the VM.
   *
   * If VFS is configured, this also waits for the VFS mount(s) to be ready.
   */
  /** `vm.fs` provider: daemon-owned native mounts go through `fs_call` */
  private nativeFsView(): SandboxVfsProvider | null {
    const server = this.server;
    const nativeVfs =
      server instanceof NativeSandboxServer ? server.getNativeVfs() : null;
    if (!nativeVfs || !this.vfs) return this.vfs;
    return NativeFsClient.forVm(
      nativeVfs,
      this.vfs,
      (p) => server!.fsCall(p) as Promise<any>,
      () => this.startImplicitly(),
    ) as unknown as SandboxVfsProvider;
  }

  async start() {
    this.startRequested = true;
    return this.startSingleflight.run(() => this.startInternal(true));
  }

  /**
   * Start for an operation that needs a running VM (`exec`, `vm.fs`,
   * `enableSsh`, ...): with `autoStart: false` the VM must have been started
   * with {@link start} first.
   */
  private async startImplicitly() {
    if (!this.autoStart && !this.startRequested) {
      throw new Error(
        "vm is not started (autoStart: false); call vm.start() first",
      );
    }
    return this.startSingleflight.run(() => this.startInternal(false));
  }

  /**
   * Close the VM and release associated resources.
   */
  async close() {
    // a checkpoint in progress owns the shutdown (its export stops the VM
    // and its caller, e.g. the CLI on `sandbox_stopped`, may close meanwhile),
    // until a session-socket request for it was answered
    const inFlight = this.checkpointInFlight;
    if (inFlight) await inFlight.catch(() => undefined);
    const answered = this.checkpointAnswered;
    if (answered) await answered.catch(() => undefined);
    this.closed = true;
    return this.closeSingleflight.run(() => this.closeInternal());
  }

  /**
   * @internal The checkpoint being made (settling once it is written or
   * failed and a session-socket request for it was answered), or null: a
   * supervisor stopping meanwhile waits for it.
   */
  pendingCheckpoint(): Promise<unknown> | null {
    return this.checkpointAnswered ?? this.checkpointInFlight;
  }

  /**
   * @internal Refuses session-socket snapshot requests from now on (with
   * `reason`): a supervisor whose own stop began (`gondolin serve`)
   */
  refuseSessionSnapshots(reason: string) {
    this.sessionSnapshotsRefused = reason;
  }

  /**
   * @internal The native engine's `configure` payload and the default guest
   * environment, without starting anything (`gondolin --print-configure`).
   */
  async describeNativeConfigure(): Promise<{
    configure: Record<string, unknown>;
    env: string[];
  }> {
    if (!this.server) {
      throw new Error("sandbox server is not available");
    }
    return {
      configure: (await this.server.buildConfigure()) as Record<
        string,
        unknown
      >,
      env: mergeEnvInputs(this.defaultEnv, undefined) ?? [],
    };
  }

  /**
   * Return the host PID of the active VM runner process, or null when no runner is active.
   */
  getHostPid(): number | null {
    return this.server?.getHostPid() ?? null;
  }

  /**
   * Execute a command in the sandbox.
   *
   * Returns an ExecProcess which can be:
   * - awaited for a buffered result with strings
   * - iterated for streaming output (requires stdout: "pipe")
   * - used with stdin via write()/end()
   *
   * @example
   * ```typescript
   * // String form runs via `/bin/sh -lc "..."`
   * const r1 = await vm.exec("echo hello");
   * console.log(r1.stdout); // 'hello\n'
   *
   * // Array form executes the program directly, without a shell (a bare name
   * // is looked up in the guest's `$PATH`)
   * const r2 = await vm.exec(["/bin/echo", "hello"]);
   * console.log(r2.stdout); // 'hello\n'
   *
   * // Streaming output (piped stdout)
   * for await (const line of vm.exec(["/bin/tail", "-f", "/var/log/syslog"], { stdout: "pipe" })) {
   *   console.log(line);
   * }
   *
   * // Interactive with stdin
   * const proc = vm.exec(["/bin/cat"], { stdin: true });
   * proc.write("hello\n");
   * proc.end();
   * const result = await proc;
   * ```
   */
  exec(command: ExecInput, options: ExecOptions = {}): ExecProcess {
    const proc = this.execInternal(command, options);
    return proc;
  }

  /**
   * Start an interactive shell session.
   *
   * By default, attaches to process.stdin/stdout/stderr when running in a TTY.
   *
   * @example
   * ```typescript
   * // Simple interactive shell
   * const result = await vm.shell();
   * process.exit(result.exitCode);
   *
   * // Custom command
   * const result = await vm.shell({ command: "/bin/sh" });
   *
   * // Manual control
   * const proc = vm.shell({ attach: false });
   * proc.write('ls\n');
   * for await (const chunk of proc) {
   *   process.stdout.write(chunk);
   * }
   * ```
   */
  shell(options: ShellOptions = {}): ExecProcess {
    const command = options.command ?? ["/bin/bash", "-i"];
    const shouldAttach = options.attach ?? process.stdin.isTTY;

    const env = buildShellEnv(this.defaultEnv, options.env);

    const proc = this.exec(command, {
      env,
      cwd: options.cwd,
      stdin: true,
      pty: true,
      signal: options.signal,
      ...(shouldAttach
        ? {
            stdout: "inherit" as const,
            stderr: "inherit" as const,
          }
        : {
            stdout: "pipe" as const,
            stderr: "pipe" as const,
          }),
    });

    if (shouldAttach) {
      proc.attach(
        process.stdin as NodeJS.ReadStream,
        process.stdout as NodeJS.WriteStream,
        process.stderr as NodeJS.WriteStream,
      );
    }

    return proc;
  }

  /**
   * Enable SSH access to the VM by starting `sshd` in the guest (bound to loopback)
   * and creating a host-local TCP forwarder.
   */
  async enableSsh(options: EnableSshOptions = {}): Promise<SshAccess> {
    if (this.sshAccess) return this.sshAccess;

    await this.startImplicitly();

    const user = options.user ?? "root";
    const listenHost = options.listenHost ?? "127.0.0.1";
    const listenPort = options.listenPort ?? 0;

    // Generate ephemeral client keypair
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gondolin-ssh-"));
    const keyPath = path.join(tmpDir, "id_ed25519");

    try {
      execFileSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-f", keyPath], {
        stdio: "ignore",
      });
    } catch (err) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      throw new Error(
        `failed to run ssh-keygen (needed for vm.enableSsh): ${errorMessage(err)}`,
      );
    }

    const pubKey = fs.readFileSync(`${keyPath}.pub`, "utf8").trim();

    const shQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
    const sshUser = shQuote(user);

    // Install authorized_keys + start sandboxssh + start sshd
    const setupScript = `set -eu
SSH_USER=${sshUser}
if ! command -v sshd >/dev/null 2>&1; then
  echo "sshd not found in guest image" 1>&2
  exit 127
fi

if ! command -v sandboxssh >/dev/null 2>&1; then
  echo "sandboxssh not found in guest image" 1>&2
  exit 126
fi

if ! id "$SSH_USER" >/dev/null 2>&1; then
  echo "ssh user '$SSH_USER' does not exist in guest image" 1>&2
  exit 125
fi

SSH_UID=$(id -u "$SSH_USER")
SSH_GID=$(id -g "$SSH_USER")

SSH_HOME=""
if command -v getent >/dev/null 2>&1; then
  SSH_HOME=$(getent passwd "$SSH_USER" | cut -d: -f6 || true)
fi
if [ -z "$SSH_HOME" ] && [ -r /etc/passwd ]; then
  SSH_HOME=$(awk -F: -v u="$SSH_USER" '$1==u{print $6;exit}' /etc/passwd || true)
fi
if [ -z "$SSH_HOME" ]; then
  if [ "$SSH_UID" = "0" ]; then
    SSH_HOME=/root
  else
    SSH_HOME="/home/$SSH_USER"
  fi
fi

# Ensure loopback is up (needed for ListenAddress=127.0.0.1 and tcp forwarding)
if command -v ip >/dev/null 2>&1; then
  ip link set lo up || true
else
  ifconfig lo up || true
fi

# sshd on Alpine wants /var/empty to be root-owned
mkdir -p /var/empty
chown root:root /var/empty || true
chmod 755 /var/empty || true

mkdir -p "$SSH_HOME" "$SSH_HOME/.ssh" /run/sshd /etc/ssh

chown "$SSH_UID:$SSH_GID" "$SSH_HOME" "$SSH_HOME/.ssh" || true
if [ "$SSH_UID" = "0" ]; then
  chmod 700 "$SSH_HOME" || true
else
  chmod 755 "$SSH_HOME" || true
fi
chmod 700 "$SSH_HOME/.ssh" || true

cat > "$SSH_HOME/.ssh/authorized_keys" <<'EOF'
${pubKey}
EOF
chown "$SSH_UID:$SSH_GID" "$SSH_HOME/.ssh/authorized_keys" || true
chmod 600 "$SSH_HOME/.ssh/authorized_keys"

# Generate host keys if missing
ssh-keygen -A >/dev/null 2>&1 || true

# Start sandboxssh if it's not already running (required for host-side TCP forwarding)
if ! ps | grep -q '[s]andboxssh'; then
  sandboxssh >/tmp/sandboxssh.log 2>&1 &
fi

# Start sshd bound to loopback only
#
# Don't try to be clever about whether it's already running; it's easy to
# accidentally match our own command line. Starting twice is harmless (it will fail
# to bind), and we validate by probing the port from the host.
/usr/sbin/sshd -D -e -p 22 \
  -o ListenAddress=127.0.0.1 \
  -o PasswordAuthentication=no \
  -o KbdInteractiveAuthentication=no \
  -o ChallengeResponseAuthentication=no \
  -o PubkeyAuthentication=yes \
  -o AllowUsers=$SSH_USER \
  -o AllowAgentForwarding=no \
  -o AllowTcpForwarding=no \
  -o X11Forwarding=no \
  -o PermitTunnel=no \
  -o PermitRootLogin=prohibit-password \
  -o PidFile=/run/sshd.pid \
  >/tmp/sshd.log 2>&1 &
`;

    const setupResult = await this.exec(["/bin/sh", "-lc", setupScript]);
    if (
      setupResult.exitCode !== 0 &&
      setupResult.exitCode !== 127 &&
      setupResult.exitCode !== 126 &&
      setupResult.exitCode !== 125
    ) {
      throw new Error(
        `failed to configure ssh in guest (exit ${setupResult.exitCode}): ${setupResult.stderr.trim()}`,
      );
    }
    if (setupResult.exitCode === 127) {
      throw new Error(
        "sshd not available in guest image. Rebuild guest assets with openssh installed (default images should include it).",
      );
    }
    if (setupResult.exitCode === 126) {
      throw new Error(
        "sandboxssh not available in guest image. Rebuild guest assets to include sandboxssh.",
      );
    }
    if (setupResult.exitCode === 125) {
      throw new Error(
        `ssh user '${user}' does not exist in guest image (vm.enableSsh({ user }))`,
      );
    }

    // Verify that the virtio tcp-forwarder is working and that sshd is reachable.
    const server = this.server;
    if (!server) {
      throw new Error("sandbox server is not available");
    }

    const deadline = Date.now() + 10_000;
    let lastErr: unknown = null;

    while (Date.now() < deadline) {
      let probe: Duplex | null = null;
      try {
        const stream = await server.openTcpStream({
          host: "127.0.0.1",
          port: 22,
          timeoutMs: 2000,
        });
        probe = stream;

        // sshd sends its banner immediately after accepting a TCP connection.
        // Waiting for it makes enableSsh more reliable on slow boots.
        const banner = await new Promise<string>((resolve, reject) => {
          const onData = (chunk: Buffer) => {
            cleanup();
            resolve(chunk.toString("utf8"));
          };
          const onError = (err: Error) => {
            cleanup();
            reject(err);
          };
          const timeout = setTimeout(() => {
            cleanup();
            reject(new Error("ssh banner timeout"));
          }, 1000);

          const cleanup = () => {
            clearTimeout(timeout);
            stream.off("data", onData);
            stream.off("error", onError);
          };

          stream.on("data", onData);
          stream.on("error", onError);
        });

        if (!banner.startsWith("SSH-")) {
          throw new Error(
            `unexpected ssh banner: ${JSON.stringify(banner.slice(0, 32))}`,
          );
        }

        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        await delay(150);
      } finally {
        probe?.destroy();
      }
    }

    if (lastErr) {
      const detail = errorMessage(lastErr);
      throw new Error(`ssh port-forward is not available: ${detail}`);
    }

    // Create local forwarder
    const forwardServer = net.createServer((socket) => {
      socket.setNoDelay(true);
      // Ensure we always have an error handler; otherwise socket.destroy(err)
      // can turn into an uncaught exception.
      socket.on("error", () => {
        // ignore
      });

      void (async () => {
        const server = this.server;
        if (!server) {
          socket.destroy();
          return;
        }
        try {
          const tunnel = await server.openTcpStream({
            host: "127.0.0.1",
            port: 22,
          });
          tunnel.on("error", () => socket.destroy());
          socket.on("error", (err) => tunnel.destroy(err));
          socket.pipe(tunnel).pipe(socket);
        } catch {
          socket.destroy();
        }
      })();
    });

    await new Promise<void>((resolve, reject) => {
      forwardServer.once("error", reject);
      forwardServer.listen({ host: listenHost, port: listenPort }, () => {
        forwardServer.off("error", reject);
        resolve();
      });
    });

    const addr = forwardServer.address();
    if (!addr || typeof addr === "string") {
      forwardServer.close();
      throw new Error("unexpected local forward server address");
    }

    const host = listenHost;
    const port = addr.port;

    const access: SshAccess = {
      host,
      port,
      user,
      identityFile: keyPath,
      command:
        `ssh -p ${port} -i ${keyPath} ` +
        `-o ForwardAgent=no -o ClearAllForwardings=yes -o IdentitiesOnly=yes ` +
        `-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null ${user}@${host}`,
      close: async () => {
        await new Promise<void>((resolve) =>
          forwardServer.close(() => resolve()),
        );
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
        if (this.sshAccess === access) {
          this.sshAccess = null;
        }
      },
    };

    this.sshAccess = access;
    return access;
  }

  /**
   * Get the current ingress routes (parsed from /etc/gondolin/listeners).
   */
  getIngressRoutes(): IngressRoute[] {
    if (!this.gondolinEtc) return [];
    return this.gondolinEtc.listeners.getRoutes();
  }

  /**
   * Replace ingress routes and write the canonical /etc/gondolin/listeners file.
   */
  setIngressRoutes(routes: IngressRoute[]): void {
    if (!this.gondolinEtc) {
      throw new Error("/etc/gondolin mount is not available");
    }
    this.gondolinEtc.listeners.setRoutes(routes);
  }

  /**
   * Enable the host-side ingress gateway.
   *
   * The gateway listens on a single host port and routes requests to guest-local
   * HTTP servers as configured by /etc/gondolin/listeners.
   */
  async enableIngress(
    options: EnableIngressOptions = {},
  ): Promise<IngressAccess> {
    if (this.ingressAccess) return this.ingressAccess;

    await this.startImplicitly();

    if (!this.gondolinEtc) {
      throw new Error(
        "ingress requires the /etc/gondolin mount. Ensure VFS is enabled and that /etc/gondolin is not overridden by a custom mount.",
      );
    }

    if (!this.server) {
      throw new Error("sandbox server is not available");
    }

    const gateway = new IngressGateway(this.server, this.gondolinEtc.listeners);
    const access = await gateway.listen(options);

    this.ingressAccess = access;

    return access;
  }

  private execInternal(command: ExecInput, options: ExecOptions): ExecProcess {
    const { cmd, argv } = normalizeCommand(command, options);
    const id = this.allocateId();

    const stdinSetting = options.stdin;
    const stdinEnabled = stdinSetting !== undefined && stdinSetting !== false;

    const stdout = resolveOutputMode(options.stdout, options.buffer, "stdout");
    const stderr = resolveOutputMode(options.stderr, options.buffer, "stderr");
    const killSignal = linuxSignalNumber(options.killSignal ?? "SIGKILL");

    const session = createExecSession(id, {
      stdinEnabled,
      encoding: options.encoding,
      signal: options.signal,
      stdout,
      stderr,
      windowBytes: options.windowBytes,
    });

    this.sessions.set(id, session);

    // Setup abort handling: stop the command in the guest, then reject
    if (options.signal) {
      const onAbort = () => {
        if (!this.sessions.has(id)) return;
        this.sendExecSignal(id, killSignal);
        this.removeSession(session);
        rejectExecSession(session, new Error("exec aborted"));
      };
      session.signalListener = onAbort;
      if (options.signal.aborted) {
        queueMicrotask(onAbort);
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    // Wire up credit-based flow control
    session.sendWindowUpdate = (stdoutBytes, stderrBytes) => {
      if (stdoutBytes <= 0 && stderrBytes <= 0) return;
      try {
        this.sendJson({
          type: "exec_window",
          id,
          stdout: stdoutBytes > 0 ? stdoutBytes : undefined,
          stderr: stderrBytes > 0 ? stderrBytes : undefined,
        });
      } catch {
        // ignore (e.g. connection closed)
      }
    };

    // Create the process handle
    const proc = new ExecProcess(session, {
      sendStdin: (id, data) => this.sendStdinData(id, data),
      sendStdinEof: (id) => this.sendStdinEof(id),
      sendResize: (id, rows, cols) => this.sendPtyResize(id, rows, cols),
      sendSignal: (id, signal) => this.sendExecSignal(id, signal),
      cleanup: () => this.removeSession(session),
    });

    // Start the command asynchronously
    this.startExec(id, cmd, argv, options, session, stdinSetting);

    return proc;
  }

  private async startExec(
    id: number,
    cmd: string,
    argv: string[],
    options: ExecOptions,
    session: ExecSession,
    stdinSetting: ExecStdin | undefined,
  ) {
    try {
      await this.startImplicitly();

      const mergedEnv = mergeEnvInputs(this.defaultEnv, options.env);

      const message = {
        type: "exec" as const,
        id,
        cmd,
        argv: argv.length ? argv : undefined,
        env: mergedEnv?.length ? mergedEnv : undefined,
        cwd: options.cwd,
        stdin: session.stdinEnabled ? true : undefined,
        pty: options.pty ? true : undefined,
        stdout_window: session.windowBytes,
        stderr_window: session.windowBytes,
      };

      // aborted while the VM was starting: never start the command
      if (!this.sessions.has(id)) return;
      this.sendJson(message);
      this.markSessionReady(session);

      // Pipe stdin if provided (and not just `true`)
      if (
        session.stdinEnabled &&
        stdinSetting !== true &&
        stdinSetting !== undefined
      ) {
        void this.pipeStdin(id, stdinSetting, session);
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.removeSession(session);
      rejectExecSession(session, error);
    }
  }

  private async ensureVmmAvailable() {
    if (this.vmmChecked) return;

    const server = this.server;
    if (!server) {
      throw new Error("sandbox server is not available");
    }

    if (this.remote) {
      // the daemon checks its VMM binary when the session starts
      this.vmmChecked = true;
      return;
    }

    // only the selected backend's binary is needed (QEMU only for vmm=qemu)
    const vmmPath = server.getVmmPath();
    try {
      const abort = new AbortController();
      this.vmmCheckAbort = abort;
      try {
        await checkVmmVersion(vmmPath, VMM_VERSION_TIMEOUT_MS, abort.signal);
      } finally {
        if (this.vmmCheckAbort === abort) this.vmmCheckAbort = null;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" && server.getVmmBackend() === "qemu") {
        const error: NodeJS.ErrnoException = new Error(
          `QEMU binary '${vmmPath}' not found: install QEMU or use the krun backend (sandbox.vmm: "krun")`,
        );
        // keeps what callers (the CLI) render a friendly message from
        error.code = code;
        error.path = vmmPath;
        throw error;
      }
      throw err;
    }
    if (server.getVmmBackend() === "krun") {
      assertMacHypervisorEntitlement(vmmPath);
    }
    this.vmmChecked = true;
  }

  private beginStartupGeneration() {
    this.startupGeneration += 1;
    return this.startupGeneration;
  }

  private invalidateStartupGeneration(expectedGeneration?: number) {
    if (
      expectedGeneration !== undefined &&
      this.startupGeneration !== expectedGeneration
    ) {
      return null;
    }
    this.startupGeneration += 1;
    // a cancelled start's `--version` check ends with it
    this.vmmCheckAbort?.abort();
    this.vmmCheckAbort = null;
    return this.startupGeneration;
  }

  /** cancels the running `--version` check of the VMM binary */
  private vmmCheckAbort: AbortController | null = null;

  private ensureStartupGeneration(expectedGeneration: number) {
    if (this.startupGeneration === expectedGeneration) return;
    const error = new Error("vm startup was cancelled") as Error & {
      code?: string;
    };
    error.code = "vm_start_cancelled";
    throw error;
  }

  private async startInternal(explicit = false) {
    if (this.closed) {
      throw new Error("vm is closed and cannot be restarted");
    }
    if (this.checkpointed) {
      throw new Error(
        "vm was checkpointed and cannot be restarted; resume the checkpoint instead",
      );
    }

    const startupGeneration = this.beginStartupGeneration();

    await this.withStartTimeout(
      async () => {
        this.ensureStartupGeneration(startupGeneration);
        await this.ensureVmmAvailable();
        // closed or timed out meanwhile: start no daemon for it
        this.ensureStartupGeneration(startupGeneration);

        if (this.server) {
          await this.server.start();
        }

        this.ensureStartupGeneration(startupGeneration);
        await this.ensureConnection();

        this.ensureStartupGeneration(startupGeneration);
        await this.ensureRunning(explicit);

        this.ensureStartupGeneration(startupGeneration);
        await this.ensureRootfsResized();

        this.ensureStartupGeneration(startupGeneration);
        // If VFS is configured, also wait for mounts to be ready.
        await this.ensureVfsReady();

        this.ensureStartupGeneration(startupGeneration);
        await this.ensureSessionIpc(startupGeneration);

        this.ensureStartupGeneration(startupGeneration);
      },
      "guest readiness",
      () => {
        const cleanupGeneration =
          this.invalidateStartupGeneration(startupGeneration);
        if (cleanupGeneration === null) {
          return;
        }
        setTimeout(() => {
          // A newer startup/close happened since this timeout fired.
          // Do not let stale timeout cleanup tear down current state.
          if (this.startupGeneration !== cleanupGeneration) {
            return;
          }
          // Tear down without marking the vm closed so start() can be retried.
          void this.closeSingleflight
            .run(() => this.closeInternal())
            .catch(() => {
              // ignore close errors after startup timeout
            });
        }, 0);
      },
    );
  }

  private async withStartTimeout<T>(
    taskFactory: () => Promise<T>,
    stage: string,
    onTimeout?: () => void,
  ) {
    const timeoutMs = normalizeStartTimeoutMs(this.startTimeoutMs);
    if (timeoutMs <= 0) return taskFactory();

    let timer: NodeJS.Timeout | null = null;
    try {
      return await Promise.race([
        taskFactory(),
        new Promise<T>((_, reject) => {
          timer = setTimeout(() => {
            const timeoutError = new Error(
              `vm startup timed out after ${timeoutMs}ms while waiting for ${stage}`,
            ) as Error & { code?: string };
            timeoutError.code = "vm_start_timeout";
            reject(timeoutError);
            if (onTimeout) {
              queueMicrotask(() => {
                try {
                  onTimeout();
                } catch {
                  // ignore timeout callback failures
                }
              });
            }
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async ensureSessionIpc(startupGeneration?: number) {
    if (this.sessionIpc) return;
    if (startupGeneration !== undefined) {
      this.ensureStartupGeneration(startupGeneration);
    }

    await gcSessions().catch(() => {
      // ignore gc failures
    });

    if (startupGeneration !== undefined) {
      this.ensureStartupGeneration(startupGeneration);
    }

    // `final_errors` only when the daemon's errors carry `final` (an older
    // gondolind's do not: clients then keep the old reading)
    const finalErrors =
      this.server instanceof NativeSandboxServer &&
      this.server.hasDaemonFeature("exec.final_errors");
    // published once its socket listens: a concurrent gc takes a session
    // with metadata and no listening socket for a dead one
    const socketPath = sessionSocketPath(this.id);

    let sessionIpc: SessionIpcServer | null = null;
    try {
      sessionIpc = new SessionIpcServer(
        socketPath,
        (onMessage, onClose) => {
          const server = this.server;
          if (!server) {
            throw new Error("sandbox server is not available");
          }
          return server.connect(onMessage, onClose);
        },
        {
          maxStdinBytes: this.resolvedSandboxOptions.maxStdinBytes,
          defaultEnv: this.defaultEnv,
          onSnapshot: async (message, answered) => {
            if (this.sessionSnapshotsRefused) {
              throw new Error(this.sessionSnapshotsRefused);
            }
            const checkpoint = await this.checkpointInternal(message.path, {
              keepSessionIpc: true,
              answered,
            });

            return {
              path: checkpoint.path,
              name: checkpoint.name,
              onResponseQueued: async () => {
                await this.close();
              },
            };
          },
        },
      );

      if (startupGeneration !== undefined) {
        this.ensureStartupGeneration(startupGeneration);
      }

      sessionIpc.start();
      await sessionIpc.whenListening();

      if (startupGeneration !== undefined) {
        this.ensureStartupGeneration(startupGeneration);
      }

      registerSession({
        id: this.id,
        label: this.sessionLabel,
        features: SESSION_FEATURES.filter(
          (f) => f !== "final_errors" || finalErrors,
        ),
      });
      this.sessionIpc = sessionIpc;
    } catch (err) {
      if (sessionIpc) {
        try {
          await sessionIpc.close();
        } catch {
          // ignore close errors
        }
      }
      unregisterSession(this.id);
      throw err;
    }
  }

  private cleanupRootDiskSync() {
    if (!this.deleteOnClosePath) return;
    try {
      fs.rmSync(this.deleteOnClosePath, { force: true });
    } catch {
      // ignore
    }
  }

  private async closeInternal(options?: {
    /** keep session attach IPC server open */
    keepSessionIpc?: boolean;
    /** keep session registry metadata on disk */
    keepSessionRegistration?: boolean;
  }) {
    const keepSessionIpc = options?.keepSessionIpc ?? false;
    const keepSessionRegistration = options?.keepSessionRegistration ?? false;

    this.invalidateStartupGeneration();

    if (!keepSessionIpc && this.sessionIpc) {
      try {
        await this.sessionIpc.close();
      } catch {
        // ignore
      } finally {
        this.sessionIpc = null;
      }
    }

    if (!keepSessionRegistration) {
      unregisterSession(this.id);
    }

    if (this.ingressAccess) {
      try {
        await this.ingressAccess.close();
      } catch {
        // ignore
      } finally {
        this.ingressAccess = null;
      }
    }
    if (this.sshAccess) {
      try {
        await this.sshAccess.close();
      } catch {
        // ignore
      }
    }
    if (this.server) {
      await this.server.close();
    }
    if (this.vfs) {
      await this.vfs.close();
    }
    await this.disconnect();
    this.vfsReadyPromise = null;

    this.cleanupRootDiskSync();
  }

  private allocateId(): number {
    for (let i = 0; i <= MAX_REQUEST_ID; i += 1) {
      const id = this.nextId;
      this.nextId = this.nextId + 1;
      if (this.nextId > MAX_REQUEST_ID) this.nextId = 1;
      if (
        !this.sessions.has(id) &&
        !this.retiredStdin.has(id) &&
        !this.drainingExecs.has(id)
      ) {
        return id;
      }
    }
    throw new Error("no available request ids");
  }

  private async pipeStdin(id: number, input: ExecStdin, session: ExecSession) {
    if (!session.stdinEnabled) return;
    // Send in chunks and wait while too much is unacknowledged so large
    // inputs never overflow the server's stdin queue.
    const chunkBytes = this.stdinChunkBytes();
    const sendAll = async (data: Buffer | string) => {
      const payload = typeof data === "string" ? Buffer.from(data) : data;
      for (let offset = 0; offset < payload.length; offset += chunkBytes) {
        if (!this.sessions.has(id)) return;
        this.sendStdinData(id, payload.subarray(offset, offset + chunkBytes));
        await waitStdinDrain(session);
      }
    };
    try {
      if (typeof input === "string" || Buffer.isBuffer(input)) {
        await sendAll(input);
        if (this.sessions.has(id)) this.sendStdinEof(id);
      } else if (typeof input === "boolean") {
        // no-op for `true`
      } else {
        for await (const chunk of toAsyncIterable(input)) {
          if (!this.sessions.has(id)) return;
          await sendAll(chunk);
        }
        if (this.sessions.has(id)) {
          this.sendStdinEof(id);
        }
      }
    } catch (err) {
      // the input failed: the command must not wait for the rest of it
      const error = err instanceof Error ? err : new Error(String(err));
      if (this.sessions.get(id) === session && session.requestReady) {
        try {
          this.sendExecSignalNow(id, 9);
        } catch {
          // no connection: nothing runs any more
        }
      }
      this.removeSession(session);
      rejectExecSession(session, error);
    }
  }

  /**
   * Drops `session` from the running execs (once): its unsent stdin is
   * dropped, and writers of other execs waiting for room go on. Its stdin in
   * flight stops counting once the server is done with the exec
   * (`serverDone`: its exec_response or final error came, or it never got
   * the exec); until then (an abort, a failed input) it counts as retired,
   * released by its acknowledgements and its end. Returns whether it was
   * still there.
   */
  private removeSession(session: ExecSession, serverDone = false): boolean {
    if (this.sessions.get(session.id) !== session) return false;
    this.sessions.delete(session.id);
    if (!serverDone && session.requestReady) {
      // ended here (an abort, a failed input), still running there: its
      // output is discarded and its credit handed back until it ends, or
      // a full window would keep it (and the VM's file operations, and its
      // exec slot) busy for good
      this.drainingExecs.set(session.id, { discarded: 0, killed: false });
      this.grantOutput(session.id, session.windowBytes, session.windowBytes);
      // and no input waits for the rest (a signal that missed it on an
      // older image): its stdin ends (a second end is ignored)
      if (session.stdinEnabled) {
        try {
          this.sendJson({ type: "stdin", id: session.id, eof: true });
        } catch {
          // no connection
        }
      }
    }
    if (!serverDone && session.requestReady && session.stdinInFlight > 0) {
      this.retiredStdin.set(session.id, session.stdinInFlight);
      session.stdinInFlight = 0;
    }
    const freed = session.stdinInFlight > 0;
    this.forgetStdin(session);
    if (freed) this.flushWaitingStdin();
    return true;
  }

  /** execs dropped here before the server ended them, by id: their output is drained (`discarded` in `bytes`; `killed`: SIGKILL sent past the drain allowance) */
  private drainingExecs = new Map<
    number,
    { discarded: number; killed: boolean }
  >();

  /** Hands `stdout`/`stderr` bytes of output credit back to exec `id` */
  private grantOutput(id: number, stdout: number, stderr: number) {
    try {
      this.sendJson({
        type: "exec_window",
        id,
        stdout: stdout > 0 ? stdout : undefined,
        stderr: stderr > 0 ? stderr : undefined,
      });
    } catch {
      // no connection: nothing runs any more
    }
  }

  /** Output of a draining exec: discarded, its credit handed back */
  private drainOutput(id: number, stream: "stdout" | "stderr", bytes: number) {
    const draining = this.drainingExecs.get(id);
    if (!draining) return;
    draining.discarded += bytes;
    if (stream === "stdout") this.grantOutput(id, bytes, 0);
    else this.grantOutput(id, 0, bytes);
    // a command that goes on writing (its kill signal ignored): ended
    if (!draining.killed && draining.discarded > DRAIN_KILL_AFTER_BYTES) {
      draining.killed = true;
      try {
        this.sendExecSignalNow(id, 9);
      } catch {
        // no connection
      }
    }
  }

  /** stdin in flight of execs dropped before the server ended them, by id, in `bytes` (still counted in {@link stdinInFlightTotal}) */
  private retiredStdin = new Map<number, number>();

  /** The server acknowledged or ended a retired exec's stdin: release it */
  private releaseRetiredStdin(id: number, bytes?: number) {
    const held = this.retiredStdin.get(id);
    if (held === undefined) return;
    const released = bytes === undefined ? held : Math.min(bytes, held);
    if (released >= held) this.retiredStdin.delete(id);
    else this.retiredStdin.set(id, held - released);
    this.stdinInFlightTotal = Math.max(0, this.stdinInFlightTotal - released);
    if (released > 0) this.flushWaitingStdin();
  }

  /** Sends what other execs' stdin may now send (room came free) */
  private flushWaitingStdin(except?: ExecSession) {
    for (const other of this.sessions.values()) {
      if (other === except || other.stdinOutbox.length === 0) continue;
      try {
        this.flushStdinOutbox(other);
      } catch {
        // no connection: rejectAll ends them
        return;
      }
    }
  }

  private markSessionReady(session: ExecSession) {
    if (session.requestReady) return;
    session.requestReady = true;

    const signals = session.pendingSignals;
    session.pendingSignals = [];
    for (const signal of signals) this.sendExecSignalNow(session.id, signal);

    if (session.pendingResize) {
      const { rows, cols } = session.pendingResize;
      session.pendingResize = null;
      this.sendPtyResizeNow(session.id, rows, cols);
    }

    if (session.pendingStdin.length > 0) {
      const pending = session.pendingStdin;
      session.pendingStdin = [];
      for (const item of pending) {
        if (item.type === "data") {
          this.sendStdinDataNow(session.id, item.data);
        } else {
          this.sendStdinEofNow(session.id);
        }
      }
    }
  }

  private sendStdinData(id: number, data: Buffer | string) {
    const session = this.sessions.get(id);
    if (!session) return;
    addPendingStdin(
      session,
      typeof data === "string" ? Buffer.byteLength(data) : data.length,
    );
    if (!session.requestReady) {
      session.pendingStdin.push({ type: "data", data });
      return;
    }
    this.sendStdinDataNow(id, data);
  }

  private sendStdinEof(id: number) {
    const session = this.sessions.get(id);
    if (!session) return;
    if (!session.requestReady) {
      session.pendingStdin.push({ type: "eof" });
      return;
    }
    this.sendStdinEofNow(id);
  }

  /**
   * Queues stdin for the server in messages of its per-message limit and
   * sends what it may queue: at most its per-exec queue limit (and its
   * session-wide one across execs) unacknowledged, so it never has to
   * refuse any of it; the rest goes as `stdin_ack`s come back.
   */
  private sendStdinDataNow(id: number, data: Buffer | string) {
    const session = this.sessions.get(id);
    if (!session) return;
    const payload = typeof data === "string" ? Buffer.from(data) : data;
    const chunkBytes = this.stdinChunkBytes();
    for (let offset = 0; offset < payload.length; offset += chunkBytes) {
      // a copy, so callers may reuse their buffer
      session.stdinOutbox.push(
        Buffer.from(payload.subarray(offset, offset + chunkBytes)),
      );
    }
    this.flushStdinOutbox(session);
  }

  /** stdin in flight to the server across execs in `bytes` */
  private stdinInFlightTotal = 0;

  private flushStdinOutbox(session: ExecSession) {
    const perExec = Math.min(
      STDIN_HIGH_WATER_BYTES,
      this.resolvedSandboxOptions.maxQueuedStdinBytes,
    );
    const total = this.resolvedSandboxOptions.maxTotalQueuedStdinBytes;
    while (session.stdinOutbox.length > 0) {
      const chunk = session.stdinOutbox[0]!;
      const fits =
        session.stdinInFlight + chunk.length <= perExec &&
        this.stdinInFlightTotal + chunk.length <= total;
      // nothing in flight anywhere: one message always fits
      if (!fits && (session.stdinInFlight > 0 || this.stdinInFlightTotal > 0)) {
        break;
      }
      session.stdinOutbox.shift();
      session.stdinInFlight += chunk.length;
      this.stdinInFlightTotal += chunk.length;
      this.sendJson({ type: "stdin", id: session.id, data: chunk });
    }
    if (session.stdinOutbox.length === 0 && session.stdinEofQueued) {
      session.stdinEofQueued = false;
      this.sendJson({ type: "stdin", id: session.id, eof: true });
    }
  }

  /** The server forwarded `bytes` of `session`'s stdin: send what waits */
  private stdinAcked(session: ExecSession, bytes: number) {
    const acked = Math.min(bytes, session.stdinInFlight);
    session.stdinInFlight -= acked;
    this.stdinInFlightTotal = Math.max(0, this.stdinInFlightTotal - acked);
    this.flushStdinOutbox(session);
    // room across execs: others may go on too
    this.flushWaitingStdin(session);
  }

  /** `session` is gone: its stdin in flight no longer counts */
  private forgetStdin(session: ExecSession) {
    this.stdinInFlightTotal = Math.max(
      0,
      this.stdinInFlightTotal - session.stdinInFlight,
    );
    session.stdinInFlight = 0;
    session.stdinOutbox = [];
    session.stdinEofQueued = false;
  }

  /** stdin message size: the server's per-message limit (64 KiB default) */
  private stdinChunkBytes(): number {
    const limit = this.resolvedSandboxOptions.maxStdinBytes;
    return Number.isFinite(limit) && limit > 0
      ? Math.min(limit, MAX_STDIN_CHUNK)
      : DEFAULT_STDIN_CHUNK;
  }

  private sendStdinEofNow(id: number) {
    const session = this.sessions.get(id);
    if (session && session.stdinOutbox.length > 0) {
      // after the data still waiting
      session.stdinEofQueued = true;
      return;
    }
    this.sendJson({
      type: "stdin",
      id,
      eof: true,
    });
  }

  private sendPtyResize(id: number, rows: number, cols: number) {
    if (!Number.isFinite(rows) || !Number.isFinite(cols)) return;
    const session = this.sessions.get(id);
    if (!session) return;
    const safeRows = Math.max(1, Math.trunc(rows));
    const safeCols = Math.max(1, Math.trunc(cols));
    if (!session.requestReady) {
      session.pendingResize = { rows: safeRows, cols: safeCols };
      return;
    }
    this.sendPtyResizeNow(id, safeRows, safeCols);
  }

  /**
   * Signal the exec's process group in the guest (Linux signal number).
   * Returns `false` when the exec already finished. Before the exec reached
   * the server the signals are kept, in order, and sent right after the exec.
   */
  private sendExecSignal(id: number, signal: number): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    if (!session.requestReady) {
      session.pendingSignals.push(signal);
      return true;
    }
    this.sendExecSignalNow(id, signal);
    return true;
  }

  private sendExecSignalNow(id: number, signal: number) {
    if (!this.connection) return;
    try {
      this.sendJson({ type: "exec_signal", id, signal });
    } catch {
      // the connection closed: the command dies with the VM
    }
  }

  private sendPtyResizeNow(id: number, rows: number, cols: number) {
    if (!this.connection) return;
    this.sendJson({
      type: "pty_resize",
      id,
      rows,
      cols,
    });
  }

  private async ensureConnection() {
    if (this.connection) return;
    if (this.connectPromise) return this.connectPromise;
    const server = this.server;
    if (!server) {
      throw new Error("sandbox server is not available");
    }

    this.resetConnectionState();

    this.connectPromise = (async () => {
      await server.start();
      const connection: SandboxConnection = server.connect(
        (data, isBinary) => {
          // a retired connection's late messages are not this VM's
          if (this.connection !== null && this.connection !== connection) {
            return;
          }
          this.handleMessage(data, isBinary);
        },
        () => {
          // a retired connection closing late must not end its successor
          if (this.connection !== null && this.connection !== connection) {
            return;
          }
          this.handleDisconnect(new Error("sandbox connection closed"));
        },
      );
      this.connection = connection;
    })().finally(() => {
      this.connectPromise = null;
    });

    return this.connectPromise;
  }

  private resetConnectionState() {
    this.state = "unknown";
    this.bootSent = false;
    this.vfsReadyPromise = null;
    this.initStatusPromise();
  }

  private initStatusPromise() {
    this.statusPromise = new Promise((resolve, reject) => {
      this.statusResolve = resolve;
      this.statusReject = reject;
    });
  }

  private ensureBoot() {
    if (this.bootSent) return;
    this.bootSent = true;
    this.state = "unknown";
    this.initStatusPromise();
    this.sendJson({
      type: "boot",
      fuseMount: this.fuseMount,
      fuseBinds: this.fuseBinds,
    });
  }

  private async ensureRunning(explicit = false) {
    const state = await this.waitForStatus();
    if (state === "stopped" && !this.autoStart && !this.startRequested) {
      throw new Error("sandbox is stopped; call vm.start()");
    }

    // A VM that already booted once and has since stopped:
    // - with `autoRestart: true` or an explicit `vm.start()`, send `boot`
    //   again so a failed restart reports its error (or recovers once fixed);
    // - with `autoRestart: false` on an implicit start (e.g. `vm.exec()`),
    //   fail immediately instead of silently rebooting or waiting out the
    //   start timeout.
    if (state === "stopped" && (this.bootSent || this.bootedOnce)) {
      if (!explicit && !this.autoRestart) {
        throw new Error("sandbox is stopped; call vm.start()");
      }
      this.bootSent = false;
    }
    const errors = this.sessionErrors;
    this.ensureBoot();

    const nextState = await this.waitForStatus();
    if (nextState === "running") return;
    // a start that failed reports `starting`, `stopped` and the error back to
    // back, possibly before this continuation runs: no waiter saw the error
    if (this.sessionErrors !== errors && this.lastSessionError) {
      throw this.lastSessionError;
    }

    await this.waitForState("running");
  }

  private async ensureRootfsResized() {
    if (!this.rootfsGuestResizePending || this.rootfsGuestResizeDone) return;

    const result = await this.execInternalNoVfsWait([
      "/bin/sh",
      "-c",
      [
        "if ! command -v resize2fs >/dev/null 2>&1; then",
        "  echo 'rootfs.size requires resize2fs in the guest image (Alpine: install e2fsprogs-extra)' >&2;",
        "  exit 127;",
        "fi;",
        "resize2fs /dev/vda",
      ].join("\n"),
    ]);

    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout).trim();
      const suffix = detail ? `: ${detail}` : "";
      throw new Error(
        `failed to resize rootfs inside guest (exit ${result.exitCode})${suffix}`,
      );
    }

    this.rootfsGuestResizeDone = true;
  }

  private async ensureVfsReady() {
    if (!this.vfs) return;
    if (!this.vfsReadyPromise) {
      this.vfsReadyPromise = this.waitForVfsReadyInternal().catch((error) => {
        this.vfsReadyPromise = null;
        throw error;
      });
    }
    await this.vfsReadyPromise;
  }

  private async waitForVfsReadyInternal() {
    // sandboxfs (FUSE over virtio-serial) or virtio-fs (native engine)
    await this.waitForMount(this.fuseMount, ["fuse.sandboxfs", "virtiofs"]);
    for (const mountPoint of this.fuseBinds) {
      await this.waitForBindMount(mountPoint);
    }
  }

  private async waitForMount(mountPoint: string, fsTypes?: string[]) {
    const mountCheck = fsTypes
      ? `{ ${fsTypes.map((t) => `grep -qF -- " $2 ${t} " /proc/mounts`).join(" || ")}; }`
      : `grep -qF -- " $2 " /proc/mounts`;
    const script = `for i in $(seq 1 ${VFS_READY_ATTEMPTS}); do ${mountCheck} && exit 0; sleep ${VFS_READY_SLEEP_SECONDS}; done; exit 1`;

    // Use internal exec that bypasses VFS check
    const result = await this.execInternalNoVfsWait([
      "/bin/sh",
      "-c",
      script,
      "sh",
      mountPoint,
      escapeProcMountsPath(mountPoint),
    ]);
    if (result.exitCode !== 0) {
      throw new Error(
        `vfs mount ${mountPoint} not ready (exit ${result.exitCode}): ${result.stderr.trim()}`,
      );
    }
  }

  private async waitForBindMount(mountPoint: string) {
    if (mountPoint === this.fuseMount) return;
    if (this.fuseMount === "/") {
      await this.waitForPath(mountPoint);
      return;
    }

    const source = `${this.fuseMount}${mountPoint}`;
    // bind it ourselves when the guest's init hasn't yet, and check again
    // right away (not only after the next sleep)
    const script = `for i in $(seq 1 ${VFS_READY_ATTEMPTS}); do if grep -qF -- " $3 " /proc/mounts; then exit 0; fi; mkdir -p "$1"; mount --bind "$2" "$1" > /dev/null 2>&1 || true; if grep -qF -- " $3 " /proc/mounts; then exit 0; fi; sleep ${VFS_READY_SLEEP_SECONDS}; done; exit 1`;

    const result = await this.execInternalNoVfsWait([
      "/bin/sh",
      "-c",
      script,
      "sh",
      mountPoint,
      source,
      escapeProcMountsPath(mountPoint),
    ]);
    if (result.exitCode !== 0) {
      throw new Error(
        `vfs mount ${mountPoint} not ready (exit ${result.exitCode}): ${result.stderr.trim()}`,
      );
    }
  }

  private async waitForPath(entryPath: string) {
    const script = `for i in $(seq 1 ${VFS_READY_ATTEMPTS}); do [ -e "$1" ] && exit 0; sleep ${VFS_READY_SLEEP_SECONDS}; done; exit 1`;
    const result = await this.execInternalNoVfsWait([
      "/bin/sh",
      "-c",
      script,
      "sh",
      entryPath,
    ]);
    if (result.exitCode !== 0) {
      throw new Error(
        `vfs path ${entryPath} not ready (exit ${result.exitCode}): ${result.stderr.trim()}`,
      );
    }
  }

  private async execInternalNoVfsWait(command: ExecInput): Promise<ExecResult> {
    const { cmd, argv } = normalizeCommand(command, {});
    const id = this.allocateId();

    const session = createExecSession(id, {
      stdinEnabled: false,
      stdout: { mode: "buffer" },
      stderr: { mode: "buffer" },
    });

    this.sessions.set(id, session);
    session.sendWindowUpdate = (stdoutBytes, stderrBytes) => {
      if (stdoutBytes <= 0 && stderrBytes <= 0) return;
      try {
        this.sendJson({
          type: "exec_window",
          id,
          stdout: stdoutBytes > 0 ? stdoutBytes : undefined,
          stderr: stderrBytes > 0 ? stderrBytes : undefined,
        });
      } catch {
        // ignore
      }
    };

    const message = {
      type: "exec" as const,
      id,
      cmd,
      argv: argv.length ? argv : undefined,
      stdout_window: session.windowBytes,
      stderr_window: session.windowBytes,
    };

    try {
      this.sendJson(message);
      this.markSessionReady(session);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.removeSession(session);
      rejectExecSession(session, error);
    }

    return session.resultPromise;
  }

  private async waitForStatus(): Promise<SandboxState> {
    if (this.state !== "unknown") return this.state;
    if (!this.statusPromise) {
      this.initStatusPromise();
    }
    return this.statusPromise!;
  }

  private waitForState(state: SandboxState): Promise<void> {
    if (this.state === state) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      this.stateWaiters.push({ state, resolve, reject });
    });
  }

  private handleMessage(data: Buffer | string, isBinary: boolean) {
    if (isBinary) {
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
      const frame = decodeOutputFrame(buffer);
      const session = this.sessions.get(frame.id);
      if (!session) {
        this.drainOutput(frame.id, frame.stream, frame.data.length);
        return;
      }
      applyOutputChunk(session, frame.stream, frame.data);
      return;
    }

    let message:
      | StatusMessage
      | ExecResponseMessage
      | ErrorMessage
      | StdinAckMessage;
    try {
      message = JSON.parse(typeof data === "string" ? data : data.toString()) as
        | StatusMessage
        | ExecResponseMessage
        | ErrorMessage
        | StdinAckMessage;
    } catch {
      return;
    }

    if (message.type === "status") {
      // it ran: once stopped, only an explicit start (or autoRestart) boots
      // it again
      if (message.state === "running" && this.bootSent) this.bootedOnce = true;
      this.updateState(message.state);
      return;
    }

    if (message.type === "exec_response") {
      this.handleExecResponse(message);
      return;
    }

    if (message.type === "stdin_ack") {
      const session = this.sessions.get(message.id);
      if (!session) {
        this.releaseRetiredStdin(message.id, Number(message.bytes) || 0);
      } else {
        const bytes = Number(message.bytes) || 0;
        ackStdin(session, bytes);
        this.stdinAcked(session, bytes);
      }
      return;
    }

    if (message.type === "error") {
      this.handleError(message);
    }
  }

  private updateState(state: SandboxState) {
    this.state = state;
    if (this.statusResolve) {
      this.statusResolve(state);
      this.statusResolve = null;
      this.statusReject = null;
      this.statusPromise = null;
    }

    if (this.stateWaiters.length > 0) {
      const remaining: typeof this.stateWaiters = [];
      for (const waiter of this.stateWaiters) {
        if (waiter.state === state) {
          waiter.resolve();
        } else {
          remaining.push(waiter);
        }
      }
      this.stateWaiters = remaining;
    }
  }

  private handleExecResponse(message: ExecResponseMessage) {
    this.drainingExecs.delete(message.id);
    this.releaseRetiredStdin(message.id);
    const session = this.sessions.get(message.id);
    if (!session) return;
    this.removeSession(session, true);
    finishExecSession(session, message.exit_code ?? 1, message.signal);
  }

  private handleError(message: ErrorMessage) {
    const error = new Error(`error ${message.code}: ${message.message}`);
    if (message.id === undefined) {
      this.sessionErrors += 1;
      this.lastSessionError = error;
      if (this.statusReject) {
        this.statusReject(error);
        this.statusReject = null;
        this.statusResolve = null;
        this.statusPromise = null;
      }
      if (this.stateWaiters.length > 0) {
        for (const waiter of this.stateWaiters) {
          waiter.reject(error);
        }
        this.stateWaiters = [];
      }
      this.rejectAll(error);
      if (message.code === "sandbox_start_failed") {
        // the daemon closes this client right after a failed start: retire
        // it now, so a retry opens a new one instead of reusing it until
        // its close arrives
        const connection = this.connection;
        this.connection = null;
        connection?.close();
      }
      return;
    }
    const session = this.sessions.get(message.id);
    if (message.final === false) {
      // stdin the server refused never reaches the command: its input is
      // incomplete, and a result would be wrong without a word. The exec
      // fails, and the command is killed.
      if (session && STDIN_REFUSALS.has(message.code)) {
        this.removeSession(session);
        rejectExecSession(
          session,
          new Error(`stdin was refused: ${message.code}: ${message.message}`),
        );
        try {
          this.sendExecSignalNow(message.id, 9);
        } catch {
          // no connection: nothing runs any more
        }
        return;
      }
      // a refused control message (an invalid resize, say): the command
      // runs on and its exec_response still comes
      return;
    }
    // a final error: the server is done with the exec
    this.drainingExecs.delete(message.id);
    this.releaseRetiredStdin(message.id);
    if (session) {
      this.removeSession(session, true);
      rejectExecSession(session, error);
    }
  }

  private rejectAll(error: Error) {
    // the connection is gone: nothing more is sent, nothing stays in flight
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    this.retiredStdin.clear();
    this.drainingExecs.clear();
    this.stdinInFlightTotal = 0;
    for (const session of sessions) {
      this.forgetStdin(session);
      rejectExecSession(session, error);
    }
  }

  private emitStop(exit: VmmExit) {
    // a deliberate close() is no stop to report
    if (this.closed) return;
    const reason =
      exit.error?.message ??
      (exit.signal
        ? `VM exited with signal ${exit.signal}`
        : exit.code !== null
          ? `VM exited with code ${exit.code}`
          : "VM exited");
    const event: VmStopEvent = {
      reason,
      code: exit.code,
      signal: exit.signal,
      checkpoint: this.checkpointAnswered,
    };
    for (const listener of this.stopListeners) {
      try {
        listener(event);
      } catch {
        // a listener's problem
      }
    }
  }

  /**
   * Calls `listener` once for each stop of the VM that `close()` did not
   * cause: the guest powered off, the VMM exited or was killed, a
   * checkpoint stopped it, or its daemon (also a remote one) went away while
   * it ran. Subscribe before `start()` to see a stop during the start. Stops
   * that are part of a checkpoint carry it (`event.checkpoint` settles once
   * the checkpoint is written or failed, and a snapshot request from the
   * session socket was answered). Returns a function that removes the
   * listener.
   */
  onStop(listener: (event: VmStopEvent) => void): () => void {
    this.stopListeners.add(listener);
    return () => this.stopListeners.delete(listener);
  }

  private handleDisconnect(error?: Error) {
    this.connection = null;
    const disconnectError =
      error ?? new Error("sandbox connection disconnected");
    if (this.statusReject) {
      this.statusReject(disconnectError);
      this.statusReject = null;
      this.statusResolve = null;
      this.statusPromise = null;
    }
    if (this.stateWaiters.length > 0) {
      for (const waiter of this.stateWaiters) {
        waiter.reject(disconnectError);
      }
      this.stateWaiters = [];
    }
    this.rejectAll(disconnectError);
  }

  private async disconnect() {
    if (!this.connection) return;

    const connection = this.connection;
    this.connection = null;
    connection.close();
  }

  /**
   * Create a disk-only checkpoint of the VM root disk.
   *
   * This stops the VM and materializes its writable qcow2 overlay at
   * `checkpointPath`.
   *
   * The checkpoint metadata is stored as a JSON trailer appended to the qcow2
   * file so the checkpoint is a single file.
   */
  async checkpoint(checkpointPath: string): Promise<VmCheckpoint> {
    return await this.checkpointInternal(checkpointPath, {
      keepSessionIpc: false,
    });
  }

  /**
   * Why the root disk cannot be checkpointed, if the controller can tell
   * (the daemon refuses everything else, e.g. remote `auto` modes)
   */
  private checkpointBlocker(): string | null {
    const disk = this.rootDisk;
    if (
      disk.mode === "memory" &&
      this.resolvedSandboxOptions.vmm === "qemu" &&
      disk.size === undefined
    ) {
      return "cannot checkpoint: root disk is running in ephemeral snapshot mode";
    }
    const format =
      disk.mode === "readonly" || disk.mode === undefined
        ? disk.format
        : "qcow2";
    if (format && format !== "qcow2") {
      return `cannot checkpoint: root disk must be qcow2 (got ${format})`;
    }
    return null;
  }

  private async checkpointInternal(
    checkpointPath: string,
    options: {
      /** keep session attach IPC open until caller performs post-checkpoint cleanup */
      keepSessionIpc: boolean;
      /** settles once the session-socket request for this checkpoint was answered */
      answered?: Promise<void>;
    },
  ): Promise<VmCheckpoint> {
    // also until a failed one's session-socket answer is out: one outcome
    // at a time
    if (this.checkpointInFlight || this.checkpointAnswered) {
      throw new Error("a checkpoint of this vm is already in progress");
    }
    const run = this.writeCheckpoint(checkpointPath, options);
    this.checkpointInFlight = run;
    const answered = options.answered;
    const reported = answered
      ? run.then(
          async (v) => {
            await answered;
            return v;
          },
          async (err: unknown) => {
            await answered;
            throw err;
          },
        )
      : run;
    // listeners may not look at it
    reported.catch(() => undefined);
    this.checkpointAnswered = reported;
    try {
      return await run;
    } finally {
      this.checkpointInFlight = null;
      if (!answered) {
        // no answer to wait for: a retry right after may go
        if (this.checkpointAnswered === reported)
          this.checkpointAnswered = null;
      } else {
        void reported
          .catch(() => undefined)
          .then(() => {
            if (this.checkpointAnswered === reported) {
              this.checkpointAnswered = null;
            }
          });
      }
    }
  }

  private async writeCheckpoint(
    checkpointPath: string,
    options: {
      /** keep session attach IPC open until caller performs post-checkpoint cleanup */
      keepSessionIpc: boolean;
    },
  ): Promise<VmCheckpoint> {
    if (!checkpointPath) {
      throw new Error("checkpointPath is required");
    }
    if (!path.isAbsolute(checkpointPath)) {
      throw new Error(
        `checkpointPath must be an absolute path (got: ${checkpointPath})`,
      );
    }
    const blocker = this.checkpointBlocker();
    if (blocker) throw new Error(blocker);

    // local sessions: the build id of the image's manifest
    let localManifest: ReturnType<typeof loadAssetManifest> = null;
    if (!this.remote) {
      const { kernelPath, initrdPath, rootfsPath } =
        this.resolvedSandboxOptions;
      const commonDir =
        path.dirname(kernelPath) === path.dirname(initrdPath) &&
        path.dirname(kernelPath) === path.dirname(rootfsPath)
          ? path.dirname(kernelPath)
          : null;
      localManifest = commonDir ? loadAssetManifest(commonDir) : null;
      if (!localManifest?.buildId) {
        throw new Error(
          "cannot checkpoint: guest assets are missing manifest buildId (rebuild guest assets with a newer gondolin build)",
        );
      }
    }

    const server = this.server;
    if (!(server instanceof NativeSandboxServer)) {
      throw new Error("sandbox server is not available");
    }
    // the daemon prepares the disk when its session starts: a VM that never
    // booted boots now; one whose guest stopped is exported as it is
    if (!server.isStarted()) {
      await this.startSingleflight.run(() => this.startInternal());
    }

    // flush the guest's buffers so the checkpoint has its recent writes
    // (the VMM is stopped abruptly); a private command line, independent of
    // the session's environment, and a failed flush fails the checkpoint
    // before anything was stopped or moved
    if (server.getState() === "running") {
      await this.syncGuestForCheckpoint();
    }
    const resolvedCheckpointPath = path.resolve(checkpointPath);
    fs.mkdirSync(path.dirname(resolvedCheckpointPath), { recursive: true });
    // the daemon stops the VM, collapses a resumed checkpoint's chain onto
    // the rootfs and moves (local) or streams (remote) the disk here
    // a name of this attempt's own: a failed export leaves the disk there,
    // and a later attempt must never replace it
    const partial = path.join(
      path.dirname(resolvedCheckpointPath),
      `.${path.basename(resolvedCheckpointPath)}.partial-${process.pid}-${randomUUID().slice(0, 8)}`,
    );
    // a local daemon moves the controller's own disk (not a copy) into the
    // export: a failed export, or one whose answer was lost, may have left
    // its only copy at `partial`
    const ownDisk = !this.remote && this.rootDisk.mode === undefined;
    const keepOrRemove = (err: unknown): Error => {
      const message = errorMessage(err);
      if (ownDisk && fs.existsSync(partial)) {
        const kept = new Error(
          `${message} (the root disk was left at ${partial})`,
        ) as CheckpointError;
        kept.recoveryPath = partial;
        return kept;
      }
      fs.rmSync(partial, { force: true });
      return err instanceof Error ? err : new Error(message);
    };
    let exported: { buildId: string | null };
    try {
      exported = await server.exportCheckpoint(partial, resolvedCheckpointPath);
    } catch (err) {
      throw keepOrRemove(err);
    }
    // the disk is gone: never delete the checkpoint on close
    this.deleteOnClosePath = null;
    // a failed shutdown (a VFS provider's close, say) still says where the
    // disk is
    try {
      if (options.keepSessionIpc) {
        await this.closeSingleflight.run(() =>
          this.closeInternal({
            keepSessionIpc: true,
            keepSessionRegistration: true,
          }),
        );
      } else {
        // not close(): it waits for this checkpoint
        this.closed = true;
        await this.closeSingleflight.run(() => this.closeInternal());
      }
    } catch (err) {
      throw keepOrRemove(err);
    }
    const guestAssetBuildId = localManifest?.buildId ?? exported.buildId;
    if (!guestAssetBuildId) {
      throw keepOrRemove(
        new Error(
          "cannot checkpoint: the daemon's guest image has no manifest buildId",
        ),
      );
    }

    const createdWithVmm = this.resolvedSandboxOptions.vmm;
    const hasKrunKernel = this.remote
      ? Boolean(server.getResolvedImage()?.krun_kernel)
      : Boolean(localManifest?.assets?.krunKernel);
    const compatibleVmm: SandboxVmm[] =
      hasKrunKernel || createdWithVmm === "krun" ? ["qemu", "krun"] : ["qemu"];
    const data: VmCheckpointData = {
      version: 1,
      name: path.basename(
        resolvedCheckpointPath,
        path.extname(resolvedCheckpointPath),
      ),
      createdAt: new Date().toISOString(),
      // Kept for schema compatibility (ignored for single-file checkpoints)
      diskFile: path.basename(resolvedCheckpointPath),
      guestAssetBuildId,
      snapshotKind: "disk",
      createdWithVmm,
      compatibleVmm,
    };
    // the target is replaced only once the checkpoint is complete (it may
    // be the checkpoint this VM was resumed from)
    try {
      VmCheckpoint.writeTrailer(partial, data);
      fs.renameSync(partial, resolvedCheckpointPath);
    } catch (err) {
      throw keepOrRemove(
        new Error(
          `cannot write ${resolvedCheckpointPath}: ${errorMessage(err)}`,
        ),
      );
    }

    // Mark this VM as consumed.
    this.checkpointed = true;
    return new VmCheckpoint(
      resolvedCheckpointPath,
      data,
      this.baseOptionsForClone,
    );
  }

  /** Flushes the guest's filesystems before a checkpoint's export (bounded) */
  private async syncGuestForCheckpoint() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        this.exec(["/bin/sh", "-c", GUEST_SYNC_SCRIPT], {
          env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" },
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("timed out")),
            CHECKPOINT_SYNC_TIMEOUT_MS,
          );
        }),
      ]);
      if (result.exitCode !== 0) {
        throw new Error(
          `exited with ${result.exitCode}: ${String(result.stderr).trim()}`,
        );
      }
    } catch (err) {
      throw new Error(
        `cannot checkpoint: the guest's sync failed (${errorMessage(err)})`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private sendJson(message: ClientMessage) {
    if (!this.connection) {
      throw new Error("sandbox connection is not available");
    }
    this.connection.send(message);
  }
}

registerVmCreate((options) => VM.create(options));

/** Time a local VMM binary gets to answer `--version` in `ms` (as gondolind) */
const VMM_VERSION_TIMEOUT_MS = 10_000;

/**
 * Runs `vmmPath --version` without blocking the event loop, in a process
 * group of its own that is killed when it does not exit within `timeoutMs`
 * (only then: once it is reaped its group's number may name another group).
 * @internal
 */
export function checkVmmVersion(
  vmmPath: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(vmmPath, ["--version"], {
      stdio: "ignore",
      detached: true,
    });
    const killGroup = () => {
      // not reaped yet (Node sets these when it reaps the child)
      if (child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          // gone meanwhile
        }
      }
    };
    const timer = setTimeout(() => {
      killGroup();
      reject(
        new Error(
          `${vmmPath} --version did not answer within ${timeoutMs / 1000}s`,
        ),
      );
    }, timeoutMs);
    // the start it belongs to was cancelled (close, start timeout)
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        killGroup();
        reject(new Error("vm startup was cancelled"));
      },
      { once: true },
    );
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
        return;
      }
      const error = new Error(
        `Command failed: ${vmmPath} --version (${signal ? `signal ${signal}` : `status ${code}`})`,
      ) as Error & { status?: number | null; signal?: string | null };
      error.status = code;
      error.signal = signal;
      reject(error);
    });
  });
}

/** Output a draining exec may write before it gets a SIGKILL in `bytes` (as the daemon's tail for a disconnected client) */
const DRAIN_KILL_AFTER_BYTES = 16 * 1024 * 1024;

/** Errors by which the server refused stdin of a running command */
const STDIN_REFUSALS = new Set([
  "payload_too_large",
  "stdin_backpressure",
  "stdin_chunk_too_large",
]);

/**
 * The guest's flush (a checkpoint's, serve's stop's): every filesystem, then
 * the root's with `-f` where `sync` knows it. Run with a fixed `PATH`.
 * @internal
 */
export const GUEST_SYNC_SCRIPT =
  "PATH=/usr/sbin:/usr/bin:/sbin:/bin; export LC_ALL=C; sync || exit 1; e=$(sync -f / 2>&1) && exit 0; case $e in *'nrecognized option'*|*'nvalid option'*|*'nknown option'*|*Usage:*) sync ;; *) printf '%s\\n' \"$e\" >&2; exit 1 ;; esac";

/** A failed checkpoint that moved the VM's own disk somewhere */
export type CheckpointError = Error & {
  /** where the VM's own disk was left (the export moved it) */
  recoveryPath?: string;
};

/** Time the guest gets to flush its filesystems before a checkpoint in `ms` */
const CHECKPOINT_SYNC_TIMEOUT_MS = 10_000;

/** A VMM's end as the native server reports it (`exit`) */
type VmmExit = {
  code: number | null;
  signal: string | null;
  error?: Error;
};

/**
 * The controller's own root disk (`sandbox.rootDisk*`): attached as is, the
 * daemon only grows it for `rootfs.size`.
 */
function configuredRootDisk(
  resolved: ResolvedSandboxServerOptions,
  options: SandboxServerOptions,
  size: number | undefined,
): NativeRootDisk {
  const rootDiskPath = options.rootDiskPath ?? resolved.rootDiskPath;
  const deleteOnClose = options.rootDiskDeleteOnClose ?? false;

  if (
    deleteOnClose &&
    options.rootDiskPath === undefined &&
    rootDiskPath === resolved.rootfsPath
  ) {
    throw new Error(
      "sandbox.rootDiskDeleteOnClose requires sandbox.rootDiskPath (refusing to delete base rootfs)",
    );
  }
  const readOnly =
    options.rootDiskReadOnly ?? resolved.rootDiskReadOnly ?? false;
  if (size !== undefined) {
    if (readOnly) {
      throw new Error(
        "rootfs.size requires a writable root disk (rootfs.mode cannot be readonly)",
      );
    }
    if (isSameExistingFile(rootDiskPath, resolved.rootfsPath)) {
      throw new Error(
        "rootfs.size refuses to resize the base rootfs image; use rootfs.mode='cow' or provide a separate sandbox.rootDiskPath",
      );
    }
  }
  return {
    path: rootDiskPath,
    format:
      options.rootDiskFormat ??
      resolved.rootDiskFormat ??
      inferDiskFormatFromPath(rootDiskPath),
    readOnly,
    size,
  };
}

function isSameExistingFile(a: string, b: string): boolean {
  const resolvedA = path.resolve(a);
  const resolvedB = path.resolve(b);
  if (resolvedA === resolvedB) return true;

  try {
    const statA = fs.statSync(resolvedA);
    const statB = fs.statSync(resolvedB);
    return statA.dev === statB.dev && statA.ino === statB.ino;
  } catch {
    return false;
  }
}

function resolveManifestRootfsMode(
  resolved: ResolvedSandboxServerOptions,
): RootfsMode | undefined {
  const kernelDir = path.dirname(resolved.kernelPath);
  const initrdDir = path.dirname(resolved.initrdPath);
  const rootfsDir = path.dirname(resolved.rootfsPath);
  if (kernelDir !== initrdDir || kernelDir !== rootfsDir) {
    return undefined;
  }

  const manifest = loadAssetManifest(kernelDir);
  const mode = manifest?.runtimeDefaults?.rootfsMode;
  return isRootfsMode(mode) ? mode : undefined;
}

type ResolvedVfs = {
  provider: SandboxVfsProvider | null;
  mounts: Record<string, VirtualProvider>;
};

function resolveVmVfs(
  options?: VmVfsOptions | null,
  injectedMounts?: Record<string, VirtualProvider>,
): ResolvedVfs {
  if (options === null) {
    return { provider: null, mounts: {} };
  }
  const hooks = options?.hooks ?? {};
  const mounts: Record<string, VirtualProvider> = {
    ...(options?.mounts ?? {}),
  };

  if (injectedMounts) {
    for (const [mountPath, provider] of Object.entries(injectedMounts)) {
      if (!(mountPath in mounts)) {
        mounts[mountPath] = provider;
      }
    }
  }

  const mountKeys = Object.keys(mounts);
  if (mountKeys.length === 0) {
    return { provider: wrapProvider(new MemoryProvider(), hooks), mounts };
  }

  const normalized = normalizeMountMap(mounts);
  let provider: VirtualProvider;
  if (normalized.size === 1 && normalized.has("/")) {
    provider = normalized.get("/")!;
  } else {
    provider = new MountRouterProvider(normalized);
  }

  return { provider: wrapProvider(provider, hooks), mounts };
}

/** Escape a path the way the kernel prints it in `/proc/mounts` */
function escapeProcMountsPath(value: string) {
  return value.replace(/[ \t\n\\]/g, (ch) => {
    return `\\${ch.charCodeAt(0).toString(8).padStart(3, "0")}`;
  });
}

function resolveFuseConfig(
  options?: VmVfsOptions | null,
  mounts?: Record<string, VirtualProvider>,
) {
  const fuseMount = normalizeMountPath(options?.fuseMount ?? "/data");
  const mountPaths = listMountPaths(mounts ?? options?.mounts);
  const fuseBinds = mountPaths.filter((mountPath) => mountPath !== "/");
  return { fuseMount, fuseBinds };
}

/** @internal */
// Expose internal helpers for unit tests. Not part of the public API.
export const __test = {
  normalizeCommand,
  resolveVmVfs,
  resolveFuseConfig,
  resolveMitmMounts,
  createMitmCaProvider,
  composeVfsHooks,
  buildShellEnv,
  mergeEnvInputs,
  envInputToEntries,
  parseEnvEntry,
  mapToEnvArray,
  normalizeStartTimeoutMs,
  parseDiskSizeToBytes,
};
