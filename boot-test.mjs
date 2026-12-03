// The decisive Windows-boot validation for the ported 0.14 engine:
// stock image via the registry (pull → patched/JS extraction), WHPX accel
// (auto-selected), real boot, exec, stop.
import { VM } from "./host/dist/src/index.js";

const vm = await VM.create({ vmm: "qemu", imagePath: "alpine-base:latest" });
console.log("[boot-test] VM created");
{
  const probe = await import("./host/dist/src/sandbox/server-options.js");
  const resolved = await probe.resolveSandboxServerOptions({ vmm: "qemu", imagePath: "alpine-base:latest" });
  console.log("[boot-test] accel:", resolved.accel, "· qemuPath:", resolved.qemuPath);
}
await vm.start();
console.log("[boot-test] VM started");
const res = await vm.exec("echo hello-from-windows; uname -a");
console.log("[boot-test] exec →", JSON.stringify({ exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr }));
await vm.close();
console.log("[boot-test] closed ✓");
process.exit(0);
