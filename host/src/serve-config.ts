/**
 * `gondolin serve` configuration: the JSON document both CLIs read (stdin or
 * `--config FILE`). Mirrors `native/crates/gondolin-cli/src/commands/serve.rs`;
 * unknown keys are refused so a misspelt policy never passes silently.
 */

import fs from "node:fs";
import net from "node:net";

import type { GuestTmpfsMounts } from "./sandbox/tmpfs.ts";

/** A host directory mounted into the guest */
export type ServeMount = {
  /** host directory */
  host: string;
  /** absolute guest path */
  guest: string;
  readOnly: boolean;
};

/** A secret injected by the host for its hosts only */
export type ServeSecret = {
  name: string;
  /** resolved secret value (`value`, `fromEnv` or `fromFile`) */
  value: string;
  hosts: string[];
};

/** The parsed configuration (every field optional in the document) */
export type ServeConfig = {
  image?: string;
  vmm?: "qemu" | "krun" | "firecracker";
  cpus?: number;
  /** qemu-style size (`512M`, `2G`) */
  memory?: string;
  rootfsMode?: "cow" | "readonly" | "memory";
  /** minimum root disk size (`4G`) */
  rootfsSize?: string;
  /** persistent root disk attached as is */
  rootDisk?: { path: string; format?: "raw" | "qcow2"; readOnly: boolean };
  mounts: ServeMount[];
  memoryMounts: string[];
  /** `false`: no network device at all */
  networkEnabled: boolean;
  /** absent: every host; given (even empty): only these hosts */
  allowedHosts?: string[];
  secrets: ServeSecret[];
  secretMarkerEnv?: string;
  dnsMode?: "synthetic" | "trusted" | "open";
  dnsTrustedServers: string[];
  disableWebSockets: boolean;
  /** default environment of every command (`KEY=VALUE`) */
  env: string[];
  /** guest tmpfs mounts replacing the image's set (`{}`: none; absent: the image's) */
  tmpfs?: GuestTmpfsMounts;
  /** session label shown by `gondolin list` */
  label?: string;
};

function invalid(path: string, what: string): Error {
  return new Error(`invalid serve configuration: ${path} ${what}`);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Entries of the object at `path` without nulls, refusing unknown keys */
function entries(
  v: unknown,
  path: string,
  known: string[],
): Array<[string, unknown]> {
  if (!isObject(v)) throw invalid(path, "must be an object");
  const out: Array<[string, unknown]> = [];
  for (const [key, value] of Object.entries(v)) {
    if (!known.includes(key)) {
      throw invalid(`${path}.${key}`, "is not a known setting");
    }
    if (value !== null && value !== undefined) out.push([key, value]);
  }
  return out;
}

function text(v: unknown, path: string): string {
  if (typeof v !== "string") throw invalid(path, "must be a string");
  return v;
}

/** A string from `choices` */
function oneOf<const T extends string>(
  v: unknown,
  path: string,
  choices: readonly T[],
): T {
  const s = text(v, path);
  if ((choices as readonly string[]).includes(s)) return s as T;
  const list = `${choices.slice(0, -1).join(", ")} or ${choices[choices.length - 1]}`;
  throw invalid(path, `must be ${list}`);
}

/** A qemu-style size: digits and an optional `K`, `M`, `G` or `T` */
function size(v: unknown, path: string): string {
  const s = text(v, path);
  if (!/^[0-9]+[kKmMgGtT]?$/.test(s)) {
    throw invalid(path, "must be a size such as 512M or 2G");
  }
  return s;
}

function flag(v: unknown, path: string): boolean {
  if (typeof v !== "boolean") throw invalid(path, "must be true or false");
  return v;
}

function texts(v: unknown, path: string): string[] {
  if (!Array.isArray(v)) throw invalid(path, "must be a list of strings");
  return v.map((e, i) => text(e, `${path}[${i}]`));
}

function envList(v: unknown, path: string): string[] {
  let list: string[];
  if (Array.isArray(v)) {
    list = texts(v, path);
  } else if (isObject(v)) {
    list = Object.entries(v).map(
      ([key, value]) => `${key}=${text(value, `${path}.${key}`)}`,
    );
  } else {
    throw invalid(path, "must be a list or an object");
  }
  for (const entry of list) {
    const eq = entry.indexOf("=");
    if (eq <= 0) {
      throw invalid(
        path,
        `has an entry without KEY=: ${JSON.stringify(entry)}`,
      );
    }
  }
  return list;
}

/**
 * `tmpfs`: `{ "/guest/path": { size, mode } }` (as `VMOptions.tmpfs`; `{}`:
 * no tmpfs, the scratch paths stay on the root disk)
 */
function tmpfsMounts(v: unknown): GuestTmpfsMounts {
  if (!isObject(v)) throw invalid("tmpfs", "must be an object");
  const out: GuestTmpfsMounts = {};
  for (const [guestPath, options] of Object.entries(v)) {
    const at = `tmpfs.${guestPath}`;
    const segments = guestPath.slice(1).split("/");
    const normalized =
      guestPath.length > 1 &&
      guestPath.startsWith("/") &&
      !guestPath.endsWith("/") &&
      segments.every((s) => s !== "" && s !== "." && s !== "..");
    if (!normalized) {
      throw invalid(
        at,
        "must be an absolute, normalized guest path other than /",
      );
    }
    if (/[\s,:"'\\*?[\]\0]/.test(guestPath)) {
      throw invalid(
        at,
        "has characters /init cannot pass (whitespace , : quotes \\ or glob characters)",
      );
    }
    if (
      ["/proc", "/sys", "/dev", "/run"].some(
        (r) => guestPath === r || guestPath.startsWith(`${r}/`),
      )
    ) {
      throw invalid(at, "is a reserved path");
    }
    const mount: { size?: string; mode?: string } = {};
    if (options !== null && options !== undefined) {
      for (const [key, value] of entries(options, at, ["size", "mode"])) {
        if (key === "size") {
          let sizeText: string;
          if (typeof value === "number") {
            if (!Number.isSafeInteger(value) || value <= 0) {
              throw invalid(`${at}.size`, "must be a positive size");
            }
            sizeText = String(value);
          } else {
            sizeText = text(value, `${at}.size`);
          }
          if (
            !/^[0-9]+[kKmMgG%]?$/.test(sizeText) ||
            /^0+\D?$/.test(sizeText)
          ) {
            throw invalid(
              `${at}.size`,
              "must be bytes, a k/m/g suffixed size or a percentage (512m, 25%)",
            );
          }
          mount.size = sizeText;
        } else {
          const mode = text(value, `${at}.mode`);
          if (!/^[0-7]{3,4}$/.test(mode)) {
            throw invalid(`${at}.mode`, "must be an octal string such as 1777");
          }
          mount.mode = mode;
        }
      }
    }
    out[guestPath] = mount;
  }
  return out;
}

function parseSecret(
  name: string,
  v: unknown,
  path: string,
  hostEnv: (name: string) => string | undefined,
): ServeSecret {
  let hosts: string[] = [];
  const sources: Array<[string, string, string]> = [];
  for (const [key, value] of entries(v, path, [
    "hosts",
    "value",
    "fromEnv",
    "fromFile",
  ])) {
    const p = `${path}.${key}`;
    if (key === "hosts") hosts = texts(value, p);
    else sources.push([key, text(value, p), p]);
  }
  if (sources.length !== 1) {
    throw invalid(path, "needs exactly one of value, fromEnv and fromFile");
  }
  if (hosts.length === 0) {
    throw invalid(`${path}.hosts`, "must name at least one host");
  }
  const [kind, given, p] = sources[0]!;
  let value: string;
  if (kind === "value") {
    value = given;
  } else if (kind === "fromEnv") {
    const found = hostEnv(given);
    if (found === undefined) {
      throw invalid(p, `names an unset variable: ${given}`);
    }
    value = found;
  } else {
    try {
      value = fs.readFileSync(given, "utf8").replace(/[\r\n]+$/, "");
    } catch (err) {
      throw invalid(p, `cannot be read (${given}): ${(err as Error).message}`);
    }
  }
  return { name, value, hosts };
}

/** Parses a serve configuration document */
export function parseServeConfig(
  doc: string,
  hostEnv: (name: string) => string | undefined = (name) => process.env[name],
): ServeConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(doc);
  } catch (err) {
    throw new Error(
      `invalid serve configuration: not JSON: ${(err as Error).message}`,
    );
  }
  const cfg: ServeConfig = {
    mounts: [],
    memoryMounts: [],
    networkEnabled: true,
    secrets: [],
    dnsTrustedServers: [],
    disableWebSockets: false,
    env: [],
  };
  const top = [
    "image",
    "vmm",
    "cpus",
    "memory",
    "rootfs",
    "rootDisk",
    "mounts",
    "memoryMounts",
    "network",
    "env",
    "tmpfs",
    "label",
  ];
  for (const [key, v] of entries(parsed, "config", top)) {
    switch (key) {
      case "image":
        cfg.image = text(v, key);
        break;
      case "vmm":
        cfg.vmm = oneOf(v, key, ["qemu", "krun", "firecracker"]);
        break;
      case "cpus":
        if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 255) {
          throw invalid(key, "must be a whole number from 1 to 255");
        }
        cfg.cpus = v as number;
        break;
      case "memory":
        cfg.memory = size(v, key);
        break;
      case "rootfs":
        for (const [k, value] of entries(v, key, ["mode", "size"])) {
          if (k === "mode") {
            cfg.rootfsMode = oneOf(value, "rootfs.mode", [
              "cow",
              "readonly",
              "memory",
            ]);
          } else {
            cfg.rootfsSize = size(value, "rootfs.size");
          }
        }
        break;
      case "rootDisk": {
        const disk: NonNullable<ServeConfig["rootDisk"]> = {
          path: "",
          readOnly: false,
        };
        for (const [k, value] of entries(v, key, [
          "path",
          "format",
          "readOnly",
        ])) {
          if (k === "path") disk.path = text(value, "rootDisk.path");
          else if (k === "format") {
            disk.format = oneOf(value, "rootDisk.format", ["raw", "qcow2"]);
          } else disk.readOnly = flag(value, "rootDisk.readOnly");
        }
        if (!disk.path) throw invalid("rootDisk.path", "is required");
        cfg.rootDisk = disk;
        break;
      }
      case "mounts": {
        if (!Array.isArray(v)) throw invalid(key, "must be a list");
        v.forEach((m, i) => {
          const path = `mounts[${i}]`;
          const mount: ServeMount = { host: "", guest: "", readOnly: false };
          for (const [k, value] of entries(m, path, [
            "host",
            "guest",
            "readOnly",
          ])) {
            if (k === "host") mount.host = text(value, `${path}.host`);
            else if (k === "guest") mount.guest = text(value, `${path}.guest`);
            else mount.readOnly = flag(value, `${path}.readOnly`);
          }
          if (!mount.host || !mount.guest) {
            throw invalid(path, "needs host and guest");
          }
          cfg.mounts.push(mount);
        });
        break;
      }
      case "memoryMounts":
        cfg.memoryMounts = texts(v, key);
        break;
      case "network": {
        const network = entries(v, key, [
          "enabled",
          "allowedHosts",
          "secrets",
          "secretMarkerEnv",
          "dns",
          "dnsTrustedServers",
          "disableWebSockets",
        ]);
        // without a network the policy keys would be ignored: a mistake
        if (network.some(([k, value]) => k === "enabled" && value === false)) {
          const other = network.find(([k]) => k !== "enabled");
          if (other) {
            throw invalid(
              `network.${other[0]}`,
              "needs the network (network.enabled is false)",
            );
          }
        }
        for (const [k, value] of network) {
          const path = `network.${k}`;
          switch (k) {
            case "enabled":
              cfg.networkEnabled = flag(value, path);
              break;
            case "allowedHosts":
              cfg.allowedHosts = texts(value, path);
              break;
            case "secrets":
              if (!isObject(value)) throw invalid(path, "must be an object");
              for (const [name, secret] of Object.entries(value)) {
                cfg.secrets.push(
                  parseSecret(name, secret, `${path}.${name}`, hostEnv),
                );
              }
              break;
            case "secretMarkerEnv":
              cfg.secretMarkerEnv = text(value, path);
              break;
            case "dns":
              cfg.dnsMode = oneOf(value, path, [
                "synthetic",
                "trusted",
                "open",
              ]);
              break;
            case "dnsTrustedServers":
              cfg.dnsTrustedServers = texts(value, path);
              if (cfg.dnsTrustedServers.some((s) => net.isIPv4(s) === false)) {
                throw invalid(path, "must list IPv4 addresses");
              }
              break;
            default:
              cfg.disableWebSockets = flag(value, path);
          }
        }
        break;
      }
      case "env":
        cfg.env = envList(v, key);
        break;
      case "tmpfs":
        cfg.tmpfs = tmpfsMounts(v);
        break;
      default:
        cfg.label = text(v, key);
    }
  }
  return cfg;
}
