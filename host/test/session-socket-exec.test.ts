/**
 * Commands run through a session's IPC socket (`gondolin exec --sock`,
 * `gondolin attach`, programs speaking the socket protocol) live as long as
 * their client: a client that disconnects takes its command and what the
 * command started along, `exec_signal` reaches the command, and
 * `exec --sock --stdin` streams stdin.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import test from "node:test";

import { decodeOutputFrame } from "../src/sandbox/control-protocol.ts";
import { connectToSession, findSession } from "../src/session-registry.ts";
import { VM } from "../src/vm/core.ts";
import { resolveNativeCli } from "./helpers/native-cli.ts";
import { scheduleForceExit, shouldSkipVmTests } from "./helpers/vm-fixture.ts";

const skip = shouldSkipVmTests()
  ? "hardware virtualization unavailable"
  : false;
const timeout = Number(process.env.WS_TIMEOUT ?? 120000);
const hostDir = path.join(import.meta.dirname, "..");

test.after(() => scheduleForceExit());

let shared: { vm: VM; socketPath: string } | null = null;

async function sessionVm(): Promise<{ vm: VM; socketPath: string }> {
  if (shared) return shared;
  const vm = await VM.create();
  await vm.start();
  const session = await findSession(vm.id);
  assert.ok(session?.socketPath, "the VM registered no session socket");
  shared = { vm, socketPath: session.socketPath };
  return shared;
}

test.after(async () => {
  await shared?.vm.close();
});

/** Number of guest processes whose command line starts with `prefix` */
async function count(vm: VM, prefix: string): Promise<number> {
  const r = await vm.exec([
    "/bin/sh",
    "-c",
    `ps -o args | grep -c '^${prefix}' || true`,
  ]);
  return Number(String(r.stdout).trim());
}

async function waitForCount(
  vm: VM,
  prefix: string,
  want: number,
): Promise<number> {
  let n = -1;
  for (let i = 0; i < 100; i++) {
    n = await count(vm, prefix);
    if (n === want) return n;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return n;
}

type Client = ReturnType<typeof connectToSession> & {
  responses: Map<number, { exit_code: number; signal?: number }>;
  output: string;
  waitResponse: (id: number) => Promise<{ exit_code: number; signal?: number }>;
};

function connect(socketPath: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const responses = new Map<number, { exit_code: number; signal?: number }>();
    const waiters = new Map<number, (r: { exit_code: number }) => void>();
    const client = connectToSession(socketPath, {
      onConnect: () => resolve(wrapped),
      onJson: (message) => {
        if (message.type === "exec_response") {
          responses.set(message.id, message);
          waiters.get(message.id)?.(message);
        }
      },
      onBinary: (frame) => {
        wrapped.output += decodeOutputFrame(frame).data.toString();
      },
      onClose: (error) => {
        if (error) reject(error);
      },
    });
    const wrapped: Client = Object.assign(client, {
      responses,
      output: "",
      waitResponse: (id: number) =>
        new Promise<{ exit_code: number; signal?: number }>((done) => {
          const seen = responses.get(id);
          if (seen) done(seen);
          else waiters.set(id, done);
        }),
    });
  });
}

test("session socket: a client that disconnects takes its command along", {
  skip,
  timeout,
}, async () => {
  const { vm, socketPath } = await sessionVm();
  const client = await connect(socketPath);
  client.send({
    type: "exec",
    id: 1,
    cmd: "/bin/sh",
    argv: ["-c", "sleep 301 & sleep 301"],
    stdin: true,
  });
  assert.equal(await waitForCount(vm, "sleep 301", 2), 2);
  client.close();
  assert.equal(
    await waitForCount(vm, "sleep 301", 0),
    0,
    "the command outlived its client",
  );
});

test("session socket: exec_signal signals the command", {
  skip,
  timeout,
}, async () => {
  const { vm, socketPath } = await sessionVm();
  const client = await connect(socketPath);
  try {
    client.send({
      type: "exec",
      id: 7,
      cmd: "/bin/sh",
      argv: ["-c", "sleep 302 & sleep 302"],
    });
    assert.equal(await waitForCount(vm, "sleep 302", 2), 2);
    client.send({ type: "exec_signal", id: 7, signal: 15 });
    const response = await client.waitResponse(7);
    assert.equal(response.signal, 15);
    // the signal reached the command's process group
    assert.equal(await waitForCount(vm, "sleep 302", 0), 0);
  } finally {
    client.close();
  }
});

/** The Node CLI and, when built, the static one */
function clis(): Array<[string, string[]]> {
  const list: Array<[string, string[]]> = [
    ["node", [process.execPath, path.join(hostDir, "bin", "gondolin.ts")]],
  ];
  const native = resolveNativeCli();
  if (native) list.push(["native", [native]]);
  return list;
}

for (const [name, cli] of clis()) {
  test(`session socket (${name} cli): exec --sock --stdin streams stdin`, {
    skip,
    timeout,
  }, async () => {
    const { socketPath } = await sessionVm();
    const input = Buffer.alloc(3 * 1024 * 1024 + 17, "x");
    const child = spawn(
      cli[0]!,
      [
        ...cli.slice(1),
        "exec",
        "--sock",
        socketPath,
        "--stdin",
        "--",
        "/bin/sh",
        "-c",
        "wc -c",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d) => {
      stdout += d;
    });
    child.stderr.setEncoding("utf8").on("data", (d) => {
      stderr += d;
    });
    child.stdin.end(input);
    const status = await new Promise<number | null>((resolve) =>
      child.on("close", resolve),
    );
    assert.equal(status, 0, stderr);
    assert.equal(stdout.trim(), String(input.length), stderr);
  });

  test(`session socket (${name} cli): a killed exec --sock takes its command along`, {
    skip,
    timeout,
  }, async () => {
    const { vm, socketPath } = await sessionVm();
    const child = spawn(
      cli[0]!,
      [
        ...cli.slice(1),
        "exec",
        "--sock",
        socketPath,
        "--",
        "/bin/sh",
        "-c",
        "sleep 303 & sleep 303",
      ],
      { stdio: "ignore" },
    );
    const closed = new Promise((resolve) => child.on("close", resolve));
    assert.equal(await waitForCount(vm, "sleep 303", 2), 2);
    child.kill("SIGKILL");
    await closed;
    assert.equal(
      await waitForCount(vm, "sleep 303", 0),
      0,
      "the command outlived its client",
    );
  });
}
