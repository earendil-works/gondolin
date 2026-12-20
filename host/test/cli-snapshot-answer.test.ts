/**
 * `gondolin snapshot` (both CLIs) when the session closes without
 * answering: only a checkpoint written for this request counts as success,
 * never one that was at the path before (a failed backup must not look like
 * a good one).
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";

import { VmCheckpoint } from "../src/checkpoint.ts";
import { resolveNativeCli } from "./helpers/native-cli.ts";

const hostDir = path.join(import.meta.dirname, "..");

function clis(): Array<[string, string[]]> {
  const list: Array<[string, string[]]> = [
    ["node", [process.execPath, path.join(hostDir, "bin", "gondolin.ts")]],
  ];
  const native = resolveNativeCli();
  if (native) list.push(["native", [native]]);
  return list;
}

/** A complete checkpoint file (a trailer on a few bytes) */
function writeCheckpoint(file: string, name: string) {
  fs.writeFileSync(file, Buffer.alloc(4096));
  VmCheckpoint.writeTrailer(file, {
    version: 1,
    name,
    createdAt: new Date().toISOString(),
    diskFile: path.basename(file),
    guestAssetBuildId: "00000000-0000-0000-0000-000000000000",
    snapshotKind: "disk",
    createdWithVmm: "qemu",
    compatibleVmm: ["qemu"],
  });
}

/**
 * A session that takes the snapshot request and closes without an answer,
 * after `onRequest` (what it did to the target meanwhile).
 */
async function fakeSession(
  dir: string,
  onRequest: (target: string) => void,
): Promise<{ id: string; close: () => Promise<void> }> {
  const id = "5e55f00d-0000-4000-8000-000000000001";
  const socketPath = path.join(dir, `${id}.sock`);
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const length = buffer.readUInt32BE(0);
        if (buffer.length < 4 + length) return;
        const message = JSON.parse(
          buffer.subarray(4, 4 + length).toString("utf8"),
        );
        buffer = buffer.subarray(4 + length);
        if (message.type === "snapshot") {
          onRequest(message.path);
          socket.destroy();
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  fs.writeFileSync(
    path.join(dir, `${id}.json`),
    JSON.stringify({
      id,
      pid: process.pid,
      socketPath,
      createdAt: new Date().toISOString(),
    }),
  );
  return {
    id,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function run(cli: string[], args: string[], sessions: string) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(cli[0]!, [...cli.slice(1), ...args], {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, GONDOLIN_SESSIONS_DIR: sessions },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (d) => {
        stdout += d;
      });
      child.stderr.setEncoding("utf8").on("data", (d) => {
        stderr += d;
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    },
  );
}

for (const [name, cli] of clis()) {
  test(`snapshot (${name} cli): an unanswered request is no success because of an older checkpoint`, {
    timeout: 30_000,
  }, async (t) => {
    // short: the socket's path must fit `sun_path`
    const dir = fs.mkdtempSync("/tmp/gsa-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const output = path.join(dir, "backup.qcow2");
    writeCheckpoint(output, "older");
    const before = fs.readFileSync(output);
    const session = await fakeSession(dir, () => {});
    t.after(() => session.close());
    const r = await run(cli, ["snapshot", session.id, "--output", output], dir);
    assert.notEqual(r.code, 0, r.stdout);
    assert.doesNotMatch(r.stdout, /Snapshot created/);
    assert.deepEqual(fs.readFileSync(output), before);
  });

  test(`snapshot (${name} cli): an unanswered request whose checkpoint was written succeeds`, {
    timeout: 30_000,
  }, async (t) => {
    const dir = fs.mkdtempSync("/tmp/gsa-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const output = path.join(dir, "backup.qcow2");
    writeCheckpoint(output, "older");
    // as an export does: a new file renamed over the target
    const session = await fakeSession(dir, (target) => {
      const partial = `${target}.partial`;
      writeCheckpoint(partial, "backup");
      fs.renameSync(partial, target);
    });
    t.after(() => session.close());
    const r = await run(cli, ["snapshot", session.id, "--output", output], dir);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Snapshot created/);
  });
}
