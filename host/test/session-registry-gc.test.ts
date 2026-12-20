/**
 * The session registry's cleanup (`gondolin list`, every session start, in
 * both CLIs) never removes a session that is being set up: its socket
 * listens before its metadata is published (and is bound a moment before it
 * listens), and metadata that is not readable yet may be mid-write by an
 * older owner. Only what is dead goes.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";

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

function list(cli: string[], sessions: string) {
  return new Promise<number | null>((resolve, reject) => {
    const child = spawn(cli[0]!, [...cli.slice(1), "list", "--all"], {
      stdio: "ignore",
      env: { ...process.env, GONDOLIN_SESSIONS_DIR: sessions },
    });
    child.on("error", reject);
    child.on("close", resolve);
  });
}

for (const [name, cli] of clis()) {
  test(`session registry (${name} cli): cleanup leaves sessions being set up alone`, {
    timeout: 30_000,
  }, async (t) => {
    // short: the socket's path must fit `sun_path`
    const dir = fs.mkdtempSync("/tmp/gsg-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    // a session whose socket listens, its metadata not published yet
    const starting = "0d2a6e7b-0000-4000-8000-000000000001";
    const server = net.createServer(() => {});
    await new Promise<void>((resolve) =>
      server.listen(path.join(dir, `${starting}.sock`), resolve),
    );
    t.after(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    );
    // metadata an older owner is still writing
    const writing = "0d2a6e7b-0000-4000-8000-000000000002";
    fs.writeFileSync(path.join(dir, `${writing}.json`), '{"id": "0d2a6e7b');
    // a socket bound a moment ago, not listening yet (a session starting)
    const bound = "0d2a6e7b-0000-4000-8000-000000000005";
    fs.writeFileSync(path.join(dir, `${bound}.sock`), "");
    // an old dead socket and a session of a dead owner
    const deadSocket = "0d2a6e7b-0000-4000-8000-000000000003";
    fs.writeFileSync(path.join(dir, `${deadSocket}.sock`), "");
    fs.utimesSync(path.join(dir, `${deadSocket}.sock`), 1000, 1000);
    const dead = "0d2a6e7b-0000-4000-8000-000000000004";
    fs.writeFileSync(
      path.join(dir, `${dead}.json`),
      JSON.stringify({
        id: dead,
        pid: 2147483646,
        socketPath: path.join(dir, `${dead}.sock`),
        createdAt: new Date().toISOString(),
      }),
    );
    assert.equal(await list(cli, dir), 0);
    const left = fs.readdirSync(dir).sort();
    assert.deepEqual(
      left,
      [`${starting}.sock`, `${writing}.json`, `${bound}.sock`].sort(),
    );
  });
}
